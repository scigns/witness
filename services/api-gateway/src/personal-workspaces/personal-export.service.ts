/**
 * A person's copy of their own data: their account, where they belong, how
 * they described themselves, and everything in their personal workspace.
 *
 * It holds nothing from an institution beyond the names of the workspaces and
 * organisations they belong or belonged to. What they contributed there
 * belongs to the institution. There is no caller-supplied owner: it is always
 * the signed-in account.
 *
 * The archive is written straight to the response. No copy of it is kept in a
 * temporary file, in storage or in a cache, so there is none to clean up.
 */

import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Writable } from 'node:stream';

import { batches } from '../exports/batches.js';
import { ZipDownload } from '../exports/zip-download.js';
import {
  collectWorkspace,
  hideActors,
  isParticipantActor,
  referencedBy,
  type ExportFile,
  type ExportTransaction,
  type WorkspaceContent,
} from '../exports/workspace-content.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { visibleDetail } from '../infrastructure/audit-detail.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { StoragePort } from '../storage/storage.port.js';
import { resolveStoredContent } from '../storage/storage.service.js';

const COLLECT_TIMEOUT_MS = 60_000;

const README = `Your Witness data
=================

account.json             Your account, how you sign in, the organisations and
                         workspaces you belong or belonged to, your roles, and
                         the profile you wrote for each workspace.
account-history.json     The audit trail of your account and profiles.
workspace/               Everything in your personal workspace, one file per
                         kind of item. Missing if you never created one.
workspace/files/         Files you uploaded there.
workspace/history.json   The audit trail of that workspace.
workspace/people.json    Who or what the ids ending in "ById" refer to. Empty
                         where that is another person.
manifest.json            Every file here with its size and SHA-256 checksum,
                         any upload that could not be read, and how many items
                         of each kind were left out as described below.

What participants agreed to
---------------------------
This is a copy for your own records. It includes what a participant told you
only while they agree to participate and to internal use. A recording or an
upload, its transcript, AI summaries and knowledge drawn from it each also need
their agreement to that use. If they withdrew or did not agree, the item is
left out, and so is any report that lists it as a source. The same goes for
evidence that was itself withdrawn, and for evidence that came from a
participant but no longer records which one. Knowledge that a community
restricted, or that is marked restricted, is left out with the evidence it was
drawn from.

It is not permission to quote, report or publish anything. Those need their
own consent, which can change after this copy was made.

What people wrote in their own words, such as a decision, a report or a title,
is included as written, even if it repeats what a participant said. So is
evidence that never came from a participant, such as your own observations.

Checksums and audit hashes
--------------------------
The checksums in manifest.json are of the files in this archive. Use them to
check that your copy is intact.

"hash" and "previousHash" in the audit trails are of Witness's original
records, not of what is written here. An event marked "redacted" had details
removed, so its hash cannot be worked out again from this copy.

Not included
------------
Records, sessions and other content in an organisation's workspaces, including
what you contributed. It belongs to the organisation: ask them for it.

Other people's names in the audit trails, who a participant is if they are
restricted to facilitators, withdrew or did not agree to internal use, the
account of any participant not openly named, which participant gave evidence
that is not attributed to them, notes about participants, and the detail of
their consent decisions.

The history of items you have since deleted. Witness still holds it, but
cannot yet tell which workspace it came from. This copy is incomplete in that
respect.
`;

/** For software reading the archive: the same as the README says to a person. */
const NOT_INCLUDED = [
  'institutional_content',
  'other_people_in_history',
  'restricted_participant_details',
  'content_without_participant_consent',
  'history_of_deleted_items',
] as const;

interface Collected {
  readonly account: unknown;
  readonly accountHistory: unknown[];
  readonly workspace: {
    readonly organisationId: string;
    readonly content: WorkspaceContent;
    readonly history: unknown[];
    readonly people: unknown[];
  } | null;
}

@Injectable()
export class PersonalExportService {
  private readonly logger = new Logger(PersonalExportService.name);
  private readonly running = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(StoragePort) private readonly storage: StoragePort | null,
  ) {}

  /** `begin` is called once there is certainly something to send. */
  async write(
    owner: { readonly id: string; readonly displayName: string },
    begin: () => Writable,
  ): Promise<void> {
    if (this.running.has(owner.id)) {
      throw new ConflictException({
        error: {
          code: 'EXPORT_IN_PROGRESS',
          message: 'Your export is already being prepared. Wait for it to finish.',
        },
      });
    }
    this.running.add(owner.id);
    try {
      const data = await this.collect(owner);
      const out = begin();
      try {
        await this.send(data, new ZipDownload(out));
      } catch (error) {
        // Too late for an error response. Breaking the connection is what
        // stops a partial archive from looking like a complete one.
        this.logger.warn(`Personal export for user:${owner.id} did not finish.`);
        out.destroy(error instanceof Error ? error : undefined);
      }
    } finally {
      this.running.delete(owner.id);
    }
  }

  private async collect(owner: { id: string; displayName: string }): Promise<Collected> {
    const actor = await resolveActor(this.prisma, {
      subject: `user:${owner.id}`,
      displayName: owner.displayName,
      kind: 'human',
    });
    // Recorded first, so that the copy contains the record of its own making.
    await this.prisma.$transaction((tx) =>
      appendAuditEvent(
        tx,
        'user',
        owner.id,
        { action: 'user.data_exported', actor, metadata: {} },
        new Date(),
      ),
    );

    // One snapshot, so that items never refer to something the copy lacks.
    return this.prisma.$transaction(
      async (tx) => {
        const container = await tx.organisation.findUnique({
          where: { personalOwnerId: owner.id },
          select: { id: true, workspaces: { select: { id: true } } },
        });
        const workspaceId = container?.workspaces[0]?.id;
        const profiles = await tx.workspaceProfile.findMany({
          where: { userId: owner.id },
          include: { workspace: { select: { name: true } } },
        });

        return {
          account: await this.account(tx, owner.id, profiles),
          accountHistory: await history(tx, owner.id, {
            OR: [
              { subjectType: 'user', subjectId: owner.id },
              { subjectType: 'workspace_profile', subjectId: { in: profiles.map((p) => p.id) } },
            ],
          }),
          workspace:
            container === null || workspaceId === undefined
              ? null
              : await this.workspace(tx, owner.id, { organisationId: container.id, workspaceId }),
        };
      },
      { isolationLevel: 'RepeatableRead', timeout: COLLECT_TIMEOUT_MS },
    );
  }

  private async account(
    tx: ExportTransaction,
    userId: string,
    profiles: Prisma.WorkspaceProfileGetPayload<{
      include: { workspace: { select: { name: true } } };
    }>[],
  ): Promise<unknown> {
    const institutional = { personalOwnerId: null };
    const named = { select: { name: true } };
    const account = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    const signIn = await tx.identityLink.findMany({
      where: { userId },
      select: { provider: true, linkedAt: true, lastSignInAt: true },
    });
    const organisations = await tx.organisationMembership.findMany({
      where: { userId, organisation: institutional },
      include: { organisation: named },
    });
    const workspaces = await tx.workspaceMembership.findMany({
      where: { userId, workspace: { organisation: institutional } },
      include: { workspace: { select: { name: true, organisation: named } } },
    });
    const roles = await tx.roleAssignment.findMany({
      where: {
        userId,
        NOT: [
          { organisation: { personalOwnerId: userId } },
          { workspace: { organisation: { personalOwnerId: userId } } },
        ],
      },
      include: { organisation: named, workspace: named },
    });

    return {
      account,
      signInMethods: signIn,
      organisations: organisations.map((m) => ({
        organisation: m.organisation.name,
        state: m.state,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      })),
      workspaces: workspaces.map((m) => ({
        workspace: m.workspace.name,
        organisation: m.workspace.organisation.name,
        state: m.state,
        affiliationType: m.affiliationType,
        affiliationLabel: m.affiliationLabel,
        expiresAt: m.expiresAt,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      })),
      roles: roles.map((r) => ({
        scope: r.scopeType,
        in: r.workspace?.name ?? r.organisation?.name ?? null,
        role: r.role,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
      profiles: profiles.map(({ workspace, userId: _userId, ...profile }) => ({
        workspace: workspace.name,
        ...profile,
      })),
    };
  }

  private async workspace(
    tx: ExportTransaction,
    ownerId: string,
    scope: { organisationId: string; workspaceId: string },
  ): Promise<Collected['workspace']> {
    const content = await collectWorkspace(tx, scope);
    const { subjects, actorIds } = referencedBy(content.sections);
    const events: unknown[] = [];
    for (const { type, ids } of [
      ...subjects,
      { type: 'organisation', ids: [scope.organisationId] },
    ]) {
      for (const some of batches(ids)) {
        const about = { subjectType: type, subjectId: { in: some } };
        events.push(...(await history(tx, ownerId, about, content.withheld.ids)));
      }
    }

    const people: unknown[] = [];
    const hidden = new Set<string>();
    for (const some of batches(actorIds)) {
      for (const actor of await tx.actor.findMany({ where: { id: { in: some } } })) {
        if (isShown(actor, ownerId)) people.push(exportedActor(actor, ownerId));
        else hidden.add(actor.id);
      }
    }
    hideActors(content.sections, hidden);
    return { organisationId: scope.organisationId, content, history: events, people };
  }

  private async send(data: Collected, zip: ZipDownload): Promise<void> {
    await zip.add('README.txt', Buffer.from(README, 'utf8'));
    await zip.json('account.json', data.account);
    await zip.json('account-history.json', data.accountHistory);

    const unreadable: { path: string }[] = [];
    if (data.workspace !== null) {
      const { organisationId, content, history: events, people } = data.workspace;
      for (const [model, rows] of Object.entries(content.sections)) {
        if (rows.length > 0) await zip.json(`workspace/${kebab(model)}.json`, rows);
      }
      await zip.json('workspace/history.json', events);
      await zip.json('workspace/people.json', people);
      for (const file of content.files) {
        // The id keeps two uploads of the same name apart.
        const path = `workspace/files/${file.id}/${safeName(file.filename)}`;
        const bytes = await this.read(file, organisationId);
        if (bytes === null) unreadable.push({ path });
        else await zip.add(path, bytes);
      }
    }

    await zip.json('manifest.json', {
      format: 'witness-personal-export',
      version: 1,
      createdAt: new Date(),
      files: [...zip.entries],
      unreadable,
      checksumsCover: 'files_in_this_archive',
      auditHashesCover: 'original_records',
      permissionBasis: 'participation_and_internal_use',
      withheld: data.workspace?.content.withheld.counts ?? {},
      notIncluded: NOT_INCLUDED,
    });
    zip.end();
  }

  private async read(file: ExportFile, organisationId: string): Promise<Buffer | null> {
    const query = { where: { id: file.id }, select: { content: true, storageKey: true } };
    try {
      const row =
        file.kind === 'resource'
          ? await this.prisma.resource.findUnique(query)
          : await this.prisma.evidenceAttachment.findUnique(query);
      if (row === null) return null;
      return await resolveStoredContent(this.storage, row, {
        organisationId,
        kind: file.kind,
        id: file.id,
      });
    } catch {
      this.logger.warn(`Personal export could not read ${file.kind} ${file.id}.`);
      return null;
    }
  }
}

/**
 * `redacted` marks an event that differs from the one its hash was made from.
 * Its id is then left out: with it, and the few participants it could name,
 * the hash would confirm a guess at what was removed.
 */
async function history(
  tx: ExportTransaction,
  ownerId: string,
  where: Prisma.AuditEventWhereInput,
  withheldIds: ReadonlySet<string> = new Set(),
): Promise<unknown[]> {
  const events = await tx.auditEvent.findMany({
    where,
    include: { actor: true },
    orderBy: { sequence: 'asc' },
  });
  return events.map((event) => {
    const original = event.metadata as Record<string, string>;
    const metadata = mentions(original, withheldIds) ? {} : visibleDetail(event);
    const redacted =
      !isShown(event.actor, ownerId) ||
      Object.keys(metadata).length !== Object.keys(original).length;
    return {
      ...(redacted ? {} : { id: event.id }),
      subjectType: event.subjectType,
      subjectId: event.subjectId,
      action: event.action,
      actor: exportedActor(event.actor, ownerId),
      occurredAt: event.occurredAt,
      metadata,
      redacted,
      previousHash: event.previousHash,
      hash: event.hash,
    };
  });
}

/** Some events list several ids in one value. */
function mentions(metadata: Record<string, string>, ids: ReadonlySet<string>): boolean {
  return Object.values(metadata).some((value) =>
    value.split(/[^\w-]+/u).some((word) => ids.has(word)),
  );
}

type Actor = { id: string; kind: string; displayName: string; subject: string | null };

/** The owner and the machines are named. Nobody else is. */
function isShown(actor: Actor, ownerId: string): boolean {
  return actor.kind !== 'human' || actor.subject === `user:${ownerId}`;
}

function exportedActor(actor: Actor, ownerId: string): unknown {
  if (isShown(actor, ownerId)) {
    return { id: actor.id, kind: actor.kind, displayName: actor.displayName };
  }
  return {
    kind: actor.kind,
    displayName: isParticipantActor(actor.subject) ? 'A participant' : 'Another person',
  };
}

function kebab(model: string): string {
  return model.replace(/(?<=[a-z])(?=[A-Z])/gu, '-').toLowerCase();
}

/** A name that cannot climb out of the folder it is unpacked into. */
function safeName(filename: string): string {
  const cleaned = filename.replace(/[\p{Cc}/\\:*?"<>|]/gu, '_').replace(/^\.+/u, '_');
  return cleaned === '' ? 'file' : cleaned;
}
