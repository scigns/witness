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
  joinLinkWithdrawalReason,
  revokeSessionJoinLink,
  type Actor,
  type InstitutionalStanding,
  type MembershipState,
  type SessionJoinLink,
  type SessionStatus,
  type WithdrawalReason,
} from '@witness/domain';

import type { Principal } from '../authz/authorization.port.js';
import { appendAuditEvent } from './audit.helper.js';
import type { PrismaService } from './prisma.service.js';
import { workspaceStanding } from './workspace-standing.helper.js';

type PrismaTransaction = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

const USER_SUBJECT = 'user:';

/** The account behind a principal, or `null` for one that is not an account. */
export function principalUserId(principal: Principal): string | null {
  return principal.subject.startsWith(USER_SUBJECT)
    ? principal.subject.slice(USER_SUBJECT.length)
    : null;
}

async function lockedOrganisationState(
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
    if (state !== null && isInGoodStanding(state)) {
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
      message: 'Only an administrator of this organisation can take over an invitation.',
    },
  });
}

/** How a session's facilitator stands with the institution that runs it. */
export async function institutionalStanding(
  prisma: Pick<PrismaService, 'organisationMembership' | 'user'>,
  scope: { readonly organisationId: string; readonly workspaceId: string },
  userId: string,
): Promise<InstitutionalStanding> {
  const [membership, user, workspace] = await Promise.all([
    prisma.organisationMembership.findUnique({
      where: { organisationId_userId: { organisationId: scope.organisationId, userId } },
      select: { state: true },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: { accountState: true } }),
    workspaceStanding(prisma as PrismaService, scope.workspaceId, userId),
  ]);
  return {
    organisationState: (membership?.state ?? null) as MembershipState | null,
    accountActive: user?.accountState === 'active',
    workspaceAccessEnded: workspace.ended,
  };
}

/**
 * Why a join link should no longer work, judged now. Pass `leaving` to judge
 * it as though that person had already left.
 */
export async function joinLinkReason(
  prisma: Pick<PrismaService, 'organisationMembership' | 'user'>,
  link: {
    readonly organisationId: string;
    readonly workspaceId: string;
    readonly createdByUserId: string;
    readonly session: { readonly status: string; readonly primaryFacilitatorId: string };
  },
  leaving?: string,
): Promise<WithdrawalReason | null> {
  const standingOf = async (userId: string): Promise<InstitutionalStanding> => {
    const standing = await institutionalStanding(prisma, link, userId);
    return userId === leaving ? { ...standing, organisationState: 'revoked' } : standing;
  };
  const [issuer, facilitator] = await Promise.all([
    standingOf(link.createdByUserId),
    standingOf(link.session.primaryFacilitatorId),
  ]);
  return joinLinkWithdrawalReason({
    sessionStatus: link.session.status as SessionStatus,
    issuerOrganisationState: issuer.organisationState,
    facilitator,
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
