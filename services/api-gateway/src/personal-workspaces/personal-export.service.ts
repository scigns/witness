/**
 * A person's copy of their own data: their account, where they belong, how
 * they described themselves, and everything in their personal workspace.
 *
 * It holds nothing from an institution beyond the names of the workspaces and
 * organisations they belong or belonged to. What they contributed there
 * belongs to the institution. There is no caller-supplied owner: it is always
 * the signed-in account.
 */

import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Writable } from 'node:stream';

import {
  COLLECT_TIMEOUT_MS,
  ExportsService,
  MANIFEST_TERMS,
  WHAT_IT_FOLLOWS,
  type NamePerson,
  type WorkspaceArchive,
} from '../exports/exports.service.js';
import type { ExportTransaction } from '../exports/workspace-content.js';
import type { ZipDownload } from '../exports/zip-download.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';

const README = `Your Witness data
=================

account.json             Your account, how you sign in, the organisations and
                         workspaces you belong or belonged to, your roles, and
                         the profile you wrote for each workspace.
account-history.json     The audit trail of your account and profiles.
workspace/               Everything in your personal workspace, one file per
                         kind of item. Missing if you never created one.
workspace/files/         Files you uploaded there.
workspace/history.json   The audit trail of that workspace, including that of
                         items since deleted.
workspace/people.json    Who or what the ids ending in "ById" refer to. Empty
                         where that is another person.
manifest.json            Every file here with its size and SHA-256 checksum,
                         any upload that could not be read, and how many items
                         of each kind were left out as described below.

${WHAT_IT_FOLLOWS}
Not included
------------
Records, sessions and other content in an organisation's workspaces, including
what you contributed. It belongs to the organisation: ask them for it.

Other people's names in the audit trails, who a participant is if they are
restricted to facilitators, withdrew or did not agree to internal use, the
account of any participant not openly named, which participant gave evidence
that is not attributed to them, notes about participants, and the detail of
their consent decisions.

Items you have since deleted. Only their history is here.
`;

/** For software reading the archive: the same as the README says to a person. */
const NOT_INCLUDED = [
  'institutional_content',
  'other_people_in_history',
  'restricted_participant_details',
  'content_without_participant_consent',
  'deleted_items',
] as const;

interface Collected {
  readonly account: unknown;
  readonly accountHistory: unknown[];
  readonly workspace: WorkspaceArchive | null;
}

@Injectable()
export class PersonalExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly exports: ExportsService,
  ) {}

  /** `begin` is called once there is certainly something to send. */
  async write(
    owner: { readonly id: string; readonly displayName: string },
    begin: () => Writable,
  ): Promise<void> {
    await this.exports.deliver(
      `user:${owner.id}`,
      begin,
      () => this.collect(owner),
      (data, zip) => this.send(data, zip),
    );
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

    /** Anyone but the owner is only "another person". */
    const name: NamePerson = ({ subject, displayName }) =>
      subject === `user:${owner.id}`
        ? { displayName, known: true }
        : { displayName: 'Another person', known: false };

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
          accountHistory: await this.exports.history(
            tx,
            [
              { type: 'user', ids: [owner.id] },
              { type: 'workspace_profile', ids: profiles.map((profile) => profile.id) },
            ],
            name,
          ),
          workspace:
            container === null || workspaceId === undefined
              ? null
              : await this.exports.collect(
                  tx,
                  { organisationId: container.id, workspaceId },
                  name,
                  [{ type: 'organisation', ids: [container.id] }],
                ),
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
      select: {
        provider: true,
        email: true,
        personal: true,
        institutional: true,
        linkedAt: true,
        lastSignInAt: true,
      },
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

  private async send(data: Collected, zip: ZipDownload): Promise<void> {
    await zip.add('README.txt', Buffer.from(README, 'utf8'));
    await zip.json('account.json', data.account);
    await zip.json('account-history.json', data.accountHistory);

    const unreadable =
      data.workspace === null
        ? []
        : await this.exports.writeWorkspace(zip, 'workspace', data.workspace);

    await zip.json('manifest.json', {
      format: 'witness-personal-export',
      version: 1,
      createdAt: new Date(),
      files: [...zip.entries],
      unreadable,
      ...MANIFEST_TERMS,
      withheld: data.workspace?.content.withheld.counts ?? {},
      notIncluded: NOT_INCLUDED,
    });
  }
}
