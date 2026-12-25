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

import { ZipDownload } from '../exports/zip-download.js';
import {
  collectWorkspace,
  exportedMetadata,
  idsIn,
  isParticipantActor,
  type ExportFile,
  type ExportTransaction,
  type WorkspaceContent,
} from '../exports/workspace-content.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { StoragePort } from '../storage/storage.port.js';
import { resolveStoredContent } from '../storage/storage.service.js';

const COLLECT_TIMEOUT_MS = 60_000;
/** Well under PostgreSQL's limit on parameters in one statement. */
const IDS_PER_QUERY = 10_000;

const README = `Your Witness data
=================

account.json             Your account, how you sign in, the organisations and
                         workspaces you belong or belonged to, your roles, and
                         the profile you wrote for each workspace.
account-history.json     The audit trail of your account and profiles.
workspace/               Everything in your personal workspace, one file per
                         kind of item. Missing if you never created one.
workspace/files/         Files you uploaded there.
workspace/history.json   The audit trail of that workspace. "hash" and
                         "previousHash" are Witness's own integrity chain.
workspace/people.json    Who or what the ids ending in "ById" refer to.
manifest.json            Every file here with its size and SHA-256 checksum,
                         and any upload that could not be read.

Not included
------------
Records, sessions and other content in an organisation's workspaces, including
what you contributed. It belongs to the organisation: ask them for it.

Other people's names in the audit trails, the identity of participants
restricted to facilitators, which participant gave evidence that is not
attributed to them, notes about participants, and the detail of their consent
decisions.

The history of items you have since deleted. Witness still holds it, but
cannot yet tell which workspace it came from. This copy is incomplete in that
respect.
`;

/** For software reading the archive: the same as the README says to a person. */
const NOT_INCLUDED = [
  'institutional_content',
  'other_people_in_history',
  'restricted_participant_details',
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
    const subjects = [...idsIn(content.sections), scope.organisationId];
    const events: unknown[] = [];
    for (let at = 0; at < subjects.length; at += IDS_PER_QUERY) {
      const subjectId = { in: subjects.slice(at, at + IDS_PER_QUERY) };
      events.push(...(await history(tx, ownerId, { subjectId })));
    }

    const actorIds = [...actorIdsIn(content.sections)];
    const people: unknown[] = [];
    for (let at = 0; at < actorIds.length; at += IDS_PER_QUERY) {
      const id = { in: actorIds.slice(at, at + IDS_PER_QUERY) };
      const actors = await tx.actor.findMany({ where: { id } });
      people.push(...actors.map((actor) => exportedActor(actor, ownerId)));
    }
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

async function history(
  tx: ExportTransaction,
  ownerId: string,
  where: Prisma.AuditEventWhereInput,
): Promise<unknown[]> {
  const events = await tx.auditEvent.findMany({
    where,
    include: { actor: true },
    orderBy: { sequence: 'asc' },
  });
  return events.map((event) => ({
    subjectType: event.subjectType,
    subjectId: event.subjectId,
    action: event.action,
    actor: exportedActor(event.actor, ownerId),
    occurredAt: event.occurredAt,
    metadata: exportedMetadata(event),
    previousHash: event.previousHash,
    hash: event.hash,
  }));
}

/** The owner and the machines are named. Anyone else is only "another person". */
function exportedActor(
  actor: { id: string; kind: string; displayName: string; subject: string | null },
  ownerId: string,
): unknown {
  if (isParticipantActor(actor.subject)) return { kind: actor.kind, displayName: 'A participant' };
  const named = actor.kind !== 'human' || actor.subject === `user:${ownerId}`;
  return {
    id: actor.id,
    kind: actor.kind,
    displayName: named ? actor.displayName : 'Another person',
  };
}

function actorIdsIn(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) actorIdsIn(item, found);
  else if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
    for (const [key, child] of Object.entries(value)) {
      if (/(?:ById|ByActorId|reviewerActorId)$/u.test(key) && typeof child === 'string') {
        found.add(child);
      } else if (typeof child === 'object') actorIdsIn(child, found);
    }
  }
  return found;
}

function kebab(model: string): string {
  return model.replace(/(?<=[a-z])(?=[A-Z])/gu, '-').toLowerCase();
}

/** A name that cannot climb out of the folder it is unpacked into. */
function safeName(filename: string): string {
  const cleaned = filename.replace(/[\p{Cc}/\\:*?"<>|]/gu, '_').replace(/^\.+/u, '_');
  return cleaned === '' ? 'file' : cleaned;
}
