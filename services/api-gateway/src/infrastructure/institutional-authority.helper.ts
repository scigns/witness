/**
 * Whether a person's authority in an organisation is current, read so that it
 * cannot change under the caller: the membership row is locked for share, and
 * ending a membership locks the same row for update. An invitation or link is
 * therefore issued wholly before someone leaves, and withdrawn with the rest,
 * or not issued at all.
 */

import { ForbiddenException } from '@nestjs/common';
import {
  hasLeftOrganisation,
  isInGoodStanding,
  joinLinkStanding,
  revokeSessionJoinLink,
  type Actor,
  type InstitutionalStanding,
  type JoinLinkStanding,
  type MembershipState,
  type SessionJoinLink,
  type SessionStatus,
  type WithdrawalReason,
} from '@witness/domain';

import type { Action, Principal } from '../authz/authorization.port.js';
import { ROLE_GRANTS } from '../authz/role-grants.js';
import { RoleResolutionService, type ResourceScope } from '../authz/role-resolution.service.js';
import { appendAuditEvent } from './audit.helper.js';
import type { PrismaService } from './prisma.service.js';
import { reachesMembership, signInReach, WHOLE_ACCOUNT } from './sign-in-reach.helper.js';
import { workspaceStanding } from './workspace-standing.helper.js';

type PrismaTransaction = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

const USER_SUBJECT = 'user:';

/** The account behind a principal, or `null` for one that is not an account. */
export function principalUserId(principal: Principal): string | null {
  return principal.subject.startsWith(USER_SUBJECT)
    ? principal.subject.slice(USER_SUBJECT.length)
    : null;
}

export async function lockedOrganisationState(
  tx: PrismaTransaction,
  organisationId: string,
  userId: string,
): Promise<MembershipState | null> {
  // Feature-detected for the in-memory test doubles, as in `audit.helper.ts`.
  if (typeof tx.$executeRaw === 'function') {
    await tx.$executeRaw`SELECT 1 FROM "organisation_membership"
      WHERE "organisation_id" = ${organisationId}::uuid AND "user_id" = ${userId}::uuid FOR SHARE`;
  }
  const row = await tx.organisationMembership.findUnique({
    where: { organisationId_userId: { organisationId, userId } },
    select: { state: true },
  });
  return (row?.state ?? null) as MembershipState | null;
}

/** Whether this person's membership of the organisation has ended, held still for the transaction. */
export async function hasLeft(
  tx: PrismaTransaction,
  organisationId: string,
  userId: string,
): Promise<boolean> {
  return hasLeftOrganisation(await lockedOrganisationState(tx, organisationId, userId));
}

/** Refuse to issue anything on the authority of someone who has left. */
export async function assertHasNotLeft(
  tx: PrismaTransaction,
  organisationId: string,
  userId: string,
): Promise<void> {
  if (await hasLeft(tx, organisationId, userId)) {
    throw new ForbiddenException({
      error: {
        code: 'ORGANISATION_ACCESS_ENDED',
        message: 'Your membership of this organisation has ended, so you cannot do this.',
      },
    });
  }
}

/** Whether the sign-in in use is one this person's membership was given to. */
export async function reachesOrganisation(
  tx: PrismaTransaction,
  organisationId: string,
  userId: string,
  sessionId: string | undefined,
): Promise<boolean> {
  const [reach, membership] = [
    await signInReach(tx, userId, sessionId),
    await tx.organisationMembership.findUnique({
      where: { organisationId_userId: { organisationId, userId } },
      select: { identityLinkId: true },
    }),
  ];
  return reach !== null && membership !== null && reachesMembership(reach, membership);
}

/**
 * The account of an administrator of this very organisation. A role in one
 * workspace, or at the platform, is not enough to answer for the institution.
 */
export async function requireInstitutionalAdministrator(
  tx: PrismaTransaction,
  organisationId: string,
  principal: Principal,
): Promise<string> {
  const userId = principalUserId(principal);
  if (userId !== null) {
    const state = await lockedOrganisationState(tx, organisationId, userId);
    if (
      state !== null &&
      isInGoodStanding(state) &&
      (await reachesOrganisation(tx, organisationId, userId, principal.sessionId))
    ) {
      const role = await tx.roleAssignment.findFirst({
        where: { organisationId, userId, scopeType: 'organisation', role: 'admin' },
        select: { id: true },
      });
      if (role !== null) return userId;
    }
  }
  throw new ForbiddenException({
    error: {
      code: 'INSTITUTIONAL_ADMINISTRATOR_REQUIRED',
      message:
        'Only an administrator of this organisation can take over what someone else answered for.',
    },
  });
}

/**
 * Whether someone holds, now, a role that permits this action here, from the
 * same resolution and grants the authorisation guard uses.
 */
async function holdsPermission(
  prisma: PrismaTransaction,
  scope: Exclude<ResourceScope, { type: 'global' }>,
  userId: string,
  action: Action,
): Promise<boolean> {
  const tiers = await new RoleResolutionService(prisma as PrismaService).scopedGrantTiers(
    userId,
    scope,
    WHOLE_ACCOUNT,
  );
  return tiers.some((tier) => ROLE_GRANTS[tier]?.includes(action));
}

async function accountState(prisma: PrismaTransaction, userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { accountState: true },
  });
  return user?.accountState ?? null;
}

/**
 * Whether the person answering for an invitation could still send it today:
 * their account works, and they hold a role here that allows it. Their
 * membership of the organisation is held still for the transaction.
 */
export async function canAnswerForInvitation(
  tx: PrismaTransaction,
  scope: { readonly organisationId: string; readonly workspaceId?: string },
  userId: string,
): Promise<boolean> {
  const { organisationId, workspaceId } = scope;
  if (await hasLeft(tx, organisationId, userId)) return false;
  if ((await accountState(tx, userId)) !== 'active') return false;
  return workspaceId === undefined
    ? holdsPermission(tx, { type: 'organisation', organisationId }, userId, 'user:create')
    : holdsPermission(tx, { type: 'workspace', workspaceId }, userId, 'role_assignment:write');
}

/** How someone stands with the institution that runs a session. */
export async function institutionalStanding(
  prisma: PrismaTransaction,
  scope: { readonly organisationId: string; readonly workspaceId: string },
  userId: string,
): Promise<InstitutionalStanding> {
  const [membership, account, workspace, canRunSessions] = await Promise.all([
    prisma.organisationMembership.findUnique({
      where: { organisationId_userId: { organisationId: scope.organisationId, userId } },
      select: { state: true },
    }),
    accountState(prisma, userId),
    workspaceStanding(prisma as PrismaService, scope.workspaceId, userId),
    holdsPermission(
      prisma,
      { type: 'workspace', workspaceId: scope.workspaceId },
      userId,
      'session:transition',
    ),
  ]);
  return {
    organisationState: (membership?.state ?? null) as MembershipState | null,
    accountActive: account === 'active',
    suspended:
      membership?.state === 'suspended' ||
      workspace.directState === 'suspended' ||
      account === 'suspended',
    canRunSessions,
  };
}

/**
 * Whether a join link still has someone answering for it, judged now. Pass
 * `leaving` to judge it as though that person had already left.
 */
export async function currentJoinLinkStanding(
  prisma: PrismaTransaction,
  link: {
    readonly organisationId: string;
    readonly workspaceId: string;
    readonly createdByUserId: string;
    readonly session: { readonly status: string; readonly primaryFacilitatorId: string };
  },
  leaving?: string,
): Promise<JoinLinkStanding> {
  const { createdByUserId, session } = link;
  const [issuer, issuerAccount, issuerPermitted, facilitator] = await Promise.all([
    prisma.organisationMembership.findUnique({
      where: {
        organisationId_userId: { organisationId: link.organisationId, userId: createdByUserId },
      },
      select: { state: true },
    }),
    accountState(prisma, createdByUserId),
    holdsPermission(
      prisma,
      { type: 'workspace', workspaceId: link.workspaceId },
      createdByUserId,
      'participant:create',
    ),
    institutionalStanding(prisma, link, session.primaryFacilitatorId),
  ]);
  return joinLinkStanding({
    sessionStatus: session.status as SessionStatus,
    issuer: {
      organisationState:
        createdByUserId === leaving
          ? 'revoked'
          : ((issuer?.state ?? null) as MembershipState | null),
      mayIssue: issuerAccount === 'active' && issuerPermitted,
    },
    facilitator:
      session.primaryFacilitatorId === leaving
        ? { ...facilitator, organisationState: 'revoked', suspended: false }
        : facilitator,
  });
}

/** Revoke join links a rule has withdrawn, skipping any no longer active. */
export async function withdrawJoinLinks(
  tx: PrismaTransaction,
  links: readonly { readonly link: SessionJoinLink; readonly reason: WithdrawalReason }[],
  actor: Actor,
  at: Date,
): Promise<void> {
  for (const { link, reason } of links) {
    const outcome = revokeSessionJoinLink(link, actor, at, reason);
    const { count } = await tx.sessionJoinLink.updateMany({
      where: { id: link.id, status: 'active' },
      data: { status: outcome.link.status, revokedAt: at, updatedAt: at },
    });
    if (count > 0) await appendAuditEvent(tx, 'session_join_link', link.id, outcome.event, at);
  }
}
