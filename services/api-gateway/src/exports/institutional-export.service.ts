/**
 * An institution's copy of its own data: one workspace, or an organisation and
 * the workspaces in it.
 *
 * Only an administrator may ask, and an organisation's export is decided again
 * for every workspace in it: one its administrator has been barred from is
 * left out, and counted. Personal workspaces are not an institution's and
 * cannot be reached from here.
 */

import { Injectable, NotFoundException } from '@nestjs/common';
import type { AuditSubjectType } from '@witness/domain';
import type { Writable } from 'node:stream';

import type { Principal } from '../authz/authorization.port.js';
import { PolicyEnforcementService } from '../authz/policy-enforcement.service.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { accountsEverLinked } from '../participants/linked-accounts.js';
import {
  COLLECT_TIMEOUT_MS,
  ExportsService,
  MANIFEST_TERMS,
  WHAT_IT_FOLLOWS,
  type NamePerson,
  type WorkspaceArchive,
} from './exports.service.js';
import { deletedFrom } from './deleted-items.js';
import type { AuditSubjects, ExportTransaction } from './workspace-content.js';
import type { ZipDownload } from './zip-download.js';

const WORKSPACE_FILES = `*.json                 Everything in the workspace, one file per kind of item.
files/                 Files uploaded there.
members.json           Who belongs or belonged to it, and their roles.
history.json           Its audit trail, including that of items since deleted.
people.json            Who or what the ids ending in "ById" refer to. Empty
                       where that may be a participant. The others are user
                       ids: members.json names the members.`;

const NOT_INCLUDED_TEXT = `${WHAT_IT_FOLLOWS}
An administrator's role gives them this copy, not a way around the above.
Knowledge marked confidential is left out in the same way as restricted.

Not included
------------
What participants or a community have not agreed to, as described above.
manifest.json counts it by kind.

Who a participant is if they are restricted to facilitators, withdrew or did not
agree to internal use, the account of any participant not openly named, which
participant gave evidence that is not attributed to them, notes about
participants, the detail of consent decisions, and the reasons given for
withdrawing.

Personal workspaces, which belong to their owners. Profiles, which belong to the
people who wrote them. Invitations, join links and other credentials. Billing.

Items since deleted. Only their history is here.
What was erased at the end of its retention period keeps who did what and when,
without what it said.
`;

const WORKSPACE_README = `A Witness workspace
===================

workspace/
${indent(WORKSPACE_FILES)}
manifest.json          Every file here with its size and SHA-256 checksum, and
                       any upload that could not be read.

${NOT_INCLUDED_TEXT}`;

const ORGANISATION_README = `A Witness organisation
======================

organisation.json      The organisation.
members.json           Who belongs or belonged to it, and their roles.
consent-templates.json Consent templates shared by its workspaces.
history.json           The audit trail of the organisation and its members.
manifest.json          Every file here with its size and SHA-256 checksum, and
                       any upload that could not be read.
workspaces/<id>/       One folder for each workspace:
${indent(WORKSPACE_FILES)}

Each workspace is as it was at one moment, but not all at the same moment.

Workspaces the person who made this copy may not administer are left out.
manifest.json says how many.

${NOT_INCLUDED_TEXT}`;

/** For software reading the archive: the same as the README says to a person. */
const NOT_INCLUDED = [
  'content_without_current_consent',
  'community_restricted_knowledge',
  'confidential_or_restricted_knowledge',
  'restricted_participant_details',
  'personal_workspaces',
  'member_profiles',
  'invitations_and_credentials',
  'billing',
  'deleted_items',
] as const;

interface CollectedWorkspace {
  readonly archive: WorkspaceArchive;
  readonly members: Member[];
}

@Injectable()
export class InstitutionalExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly exports: ExportsService,
    private readonly policy: PolicyEnforcementService,
  ) {}

  /** The caller has been authorised for `workspaceId`. */
  async writeWorkspace(
    workspaceId: string,
    principal: Principal,
    begin: () => Writable,
  ): Promise<void> {
    await this.exports.deliver(
      principal.subject,
      begin,
      () => this.collectWorkspace(workspaceId, principal),
      async ({ archive, members }, zip) => {
        await zip.add('README.txt', Buffer.from(WORKSPACE_README, 'utf8'));
        await zip.json('workspace/members.json', members);
        const unreadable = await this.exports.writeWorkspace(zip, 'workspace', archive);
        await this.manifest(zip, 'witness-workspace-export', {
          unreadable,
          withheld: { [workspaceId]: archive.content.withheld.counts },
        });
      },
    );
  }

  /** The caller has been authorised for `organisationId`, but not yet for its workspaces. */
  async writeOrganisation(
    organisationId: string,
    principal: Principal,
    begin: () => Writable,
  ): Promise<void> {
    await this.exports.deliver(
      principal.subject,
      begin,
      () => this.collectOrganisation(organisationId, principal),
      async (data, zip) => {
        await zip.add('README.txt', Buffer.from(ORGANISATION_README, 'utf8'));
        await zip.json('organisation.json', data.organisation);
        await zip.json('members.json', data.members);
        await zip.json('consent-templates.json', data.consentTemplates);
        await zip.json('history.json', data.history);

        // One at a time, so that only one is ever in memory.
        const unreadable: { path: string }[] = [];
        const withheld: Record<string, unknown> = {};
        let workspacesNotIncluded = 0;
        for (const workspaceId of data.workspaceIds) {
          const decision = await this.policy.decide(principal, 'workspace:export', {
            type: 'workspace',
            workspaceId,
            withinOrganisationId: organisationId,
          });
          if (!decision.allowed) {
            workspacesNotIncluded += 1;
            continue;
          }
          const { archive, members } = await this.collectWorkspace(workspaceId, principal);
          const folder = `workspaces/${workspaceId}`;
          await zip.json(`${folder}/members.json`, members);
          unreadable.push(...(await this.exports.writeWorkspace(zip, folder, archive)));
          withheld[workspaceId] = archive.content.withheld.counts;
        }
        await this.manifest(zip, 'witness-organisation-export', {
          unreadable,
          withheld,
          workspacesNotIncluded,
        });
      },
    );
  }

  private async manifest(
    zip: ZipDownload,
    format: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    await zip.json('manifest.json', {
      format,
      version: 1,
      createdAt: new Date(),
      files: [...zip.entries],
      ...MANIFEST_TERMS,
      ...details,
      notIncluded: NOT_INCLUDED,
    });
  }

  private async collectWorkspace(
    workspaceId: string,
    principal: Principal,
  ): Promise<CollectedWorkspace> {
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: workspaceId, organisation: { personalOwnerId: null } },
      select: { organisationId: true },
    });
    if (workspace === null) throw notFound('WORKSPACE_NOT_FOUND', 'workspace');
    await this.record('workspace', workspaceId, principal);

    return this.snapshot(async (tx) => {
      const members = await membersOf(tx, { workspaceId });
      const archive = await this.exports.collect(
        tx,
        { organisationId: workspace.organisationId, workspaceId, institutional: true },
        await nameColleagues(tx, workspaceId),
        membershipSubjects('workspace_membership', members),
      );
      return { archive, members };
    });
  }

  private async collectOrganisation(organisationId: string, principal: Principal) {
    const known = await this.prisma.organisation.findFirst({
      where: { id: organisationId, personalOwnerId: null },
      select: { id: true },
    });
    if (known === null) throw notFound('ORGANISATION_NOT_FOUND', 'organisation');
    await this.record('organisation', organisationId, principal);

    return this.snapshot(async (tx) => {
      const members = await membersOf(tx, { organisationId });
      const consentTemplates = await tx.consentTemplate.findMany({
        where: { organisationId, workspaceId: null },
      });
      const { workspaces, ...organisation } = await tx.organisation.findUniqueOrThrow({
        where: { id: organisationId },
        select: {
          id: true,
          name: true,
          profile: true,
          createdAt: true,
          workspaces: { select: { id: true }, orderBy: { createdAt: 'asc' } },
        },
      });
      return {
        organisation,
        members,
        consentTemplates,
        history: await this.exports.history(
          tx,
          [
            { type: 'organisation', ids: [organisationId] },
            { type: 'consent_template', ids: consentTemplates.map(({ id }) => id) },
            ...membershipSubjects('organisation_membership', members),
            ...(await deletedFrom(tx, { organisationId: [organisationId] })),
          ],
          nameStaff,
        ),
        workspaceIds: workspaces.map(({ id }) => id),
      };
    });
  }

  /** Recorded before anything is sent, so that no copy leaves without a trace. */
  private async record(
    subject: 'workspace' | 'organisation',
    id: string,
    principal: Principal,
  ): Promise<void> {
    const actor = await resolveActor(this.prisma, principal);
    await this.prisma.$transaction((tx) =>
      appendAuditEvent(
        tx,
        subject,
        id,
        { action: `${subject}.data_exported`, actor, metadata: {} },
        new Date(),
      ),
    );
  }

  /** One moment, so that items never refer to something the copy lacks. */
  private snapshot<T>(collect: (tx: ExportTransaction) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(collect, {
      isolationLevel: 'RepeatableRead',
      timeout: COLLECT_TIMEOUT_MS,
    });
  }
}

interface Member {
  readonly id: string;
  readonly roles: readonly { readonly id: string }[];
}

function membershipSubjects(
  type: 'workspace_membership' | 'organisation_membership',
  members: readonly Member[],
): AuditSubjects[] {
  return [
    { type, ids: members.map(({ id }) => id) },
    { type: 'role_assignment', ids: members.flatMap(({ roles }) => roles.map(({ id }) => id)) },
  ];
}

/** What an administrator already sees of a member on the People page. */
async function membersOf(
  tx: ExportTransaction,
  where: { workspaceId: string } | { organisationId: string },
): Promise<Member[]> {
  const include = { user: { select: { displayName: true, email: true } } };
  const memberships =
    'workspaceId' in where
      ? await tx.workspaceMembership.findMany({ where, include })
      : await tx.organisationMembership.findMany({ where, include });
  const roles = await tx.roleAssignment.findMany({
    where,
    select: { id: true, userId: true, role: true, createdAt: true },
  });
  // Which sign-in it was given to is between the person and Witness.
  return memberships.map(({ user, identityLinkId: _identityLinkId, ...membership }) => ({
    ...membership,
    ...user,
    roles: roles
      .filter(({ userId }) => userId === membership.userId)
      .map(({ userId: _userId, ...role }) => role),
  }));
}

/** The institution's own people are named: it is their work. */
const nameStaff: NamePerson = ({ subject, displayName }) =>
  // Written before Witness could tell people apart. It may be a participant.
  subject === null ? { displayName: 'Not verified', known: false } : { displayName, known: true };

/** What a colleague's own account did here would say what they said as a participant. */
const ABOUT_PARTICIPANTS: ReadonlySet<string | undefined> = new Set<AuditSubjectType>([
  'session_participant',
  'participant_consent_record',
  'evidence',
  'evidence_attachment',
  'transcript',
  // Its answer can be the participant's own, about what they said.
  'clarification',
]);

async function nameColleagues(tx: ExportTransaction, workspaceId: string): Promise<NamePerson> {
  const tookPart = await tx.sessionParticipant.findMany({
    where: { workspaceId },
    select: { id: true, linkedUserId: true },
  });
  const subjects = await accountsEverLinked(tx, tookPart);
  // Once a session is erased, nothing says whose accounts its participants had.
  return (actor, subjectType, erased = false) =>
    ABOUT_PARTICIPANTS.has(subjectType) && (erased || subjects.has(actor.subject ?? ''))
      ? { displayName: 'A participant or colleague', known: false }
      : nameStaff(actor);
}

function notFound(code: string, what: string): NotFoundException {
  return new NotFoundException({ error: { code, message: `No such ${what}.` } });
}

function indent(text: string): string {
  return text.replace(/^(?=.)/gmu, '  ');
}
