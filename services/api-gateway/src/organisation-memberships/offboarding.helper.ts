/**
 * What a departing member leaves behind (ADR-0035).
 *
 * `findIssuedAuthority` is one query set used twice, so that what an
 * administrator is shown before ending a membership is what ending it does.
 * Evidence, decisions, knowledge and audit history are never read or written.
 */

import type { OffboardingReview } from '@witness/contracts';
import {
  isPendingOrganisationInvitation,
  revokeWorkspaceInvitation,
  toOrganisationId,
  toOrganisationMembershipId,
  toUserId,
  transitionOrganisationMembership,
  type Actor,
  type MembershipState,
  type WitnessRole,
  type JoinLinkStanding,
} from '@witness/domain';

import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import {
  currentJoinLinkStanding,
  withdrawJoinLinks,
} from '../infrastructure/institutional-authority.helper.js';
import type { PrismaService } from '../infrastructure/prisma.service.js';
import { toDomainLink } from '../session-join/session-join.service.js';
import { toDomainInvitation } from '../workspace-invitations/workspace-invitations.service.js';

type PrismaTransaction = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

interface Leaver {
  readonly organisationId: string;
  readonly userId: string;
}

const IN_WORKSPACE = { select: { name: true } } as const;

/** Whose responsibility a pending workspace invitation is: whoever took it over, else its inviter. */
function answeredForBy(userId: string) {
  return {
    OR: [{ accountableUserId: userId }, { accountableUserId: null, inviterId: userId }],
  };
}

async function findIssuedAuthority(tx: PrismaTransaction, { organisationId, userId }: Leaver) {
  const workspaceInvitations = await tx.workspaceInvitation.findMany({
    where: { organisationId, status: 'pending', ...answeredForBy(userId) },
    include: { workspace: IN_WORKSPACE },
    orderBy: { id: 'asc' },
  });
  const organisationInvitations = await tx.invitationNotification.findMany({
    where: { organisationId, accountableUserId: userId },
    orderBy: { id: 'asc' },
  });
  // Judged on the invitation, not only the account: someone who has signed in
  // through another institution may still be waiting on this one.
  const invitedMemberships = (
    await tx.organisationMembership.findMany({
      where: {
        id: { in: organisationInvitations.map((invitation) => invitation.membershipId) },
        OR: [{ state: 'on_hold' }, { user: { accountState: 'invited' } }],
      },
      include: { user: { select: { accountState: true } } },
      orderBy: { id: 'asc' },
    })
  ).filter((row) =>
    isPendingOrganisationInvitation(
      row.state as MembershipState,
      row.user.accountState !== 'invited',
    ),
  );
  // Facilitated as well as issued: this person may be the last one answering
  // for a link whose issuer left earlier.
  const links = await tx.sessionJoinLink.findMany({
    where: {
      organisationId,
      status: 'active',
      OR: [{ createdByUserId: userId }, { session: { primaryFacilitatorId: userId } }],
    },
    include: {
      workspace: IN_WORKSPACE,
      session: { select: { title: true, status: true, primaryFacilitatorId: true } },
    },
    orderBy: { id: 'asc' },
  });
  const joinLinks: { row: (typeof links)[number]; standing: JoinLinkStanding }[] = [];
  for (const row of links)
    joinLinks.push({ row, standing: await currentJoinLinkStanding(tx, row, userId) });

  // A place in a workspace held on an invitation of its own is not derived
  // from this organisation, and keeps its capture links.
  const independent = await tx.workspaceMembership.findMany({
    where: { userId, workspace: { organisationId }, affiliationType: { not: null } },
    select: { workspaceId: true },
  });
  const captureTokens = await tx.participantCaptureToken.findMany({
    where: {
      revokedAt: null,
      expiresAt: { gt: new Date() },
      participant: {
        organisationId,
        linkedUserId: userId,
        workspaceId: { notIn: independent.map((membership) => membership.workspaceId) },
      },
    },
    select: { id: true, participantId: true },
    orderBy: { id: 'asc' },
  });

  return {
    workspaceInvitations,
    organisationInvitations,
    invitedMemberships,
    joinLinks,
    captureTokens,
  };
}

/**
 * Withdraw everything that rested on the ended membership, in the transaction
 * that ends it and after it is marked ended. The caller holds that membership
 * row for update, so nothing new can be issued on it meanwhile.
 */
export async function withdrawDerivedAuthority(
  tx: PrismaTransaction,
  leaver: Leaver,
  actor: Actor,
  at: Date,
): Promise<void> {
  const { organisationId, userId } = leaver;

  // Wait for anything in flight on these rows (an acceptance, a take-over, a
  // first sign-in, a join) and only then read them.
  if (typeof tx.$executeRaw === 'function') {
    await tx.$executeRaw`SELECT 1 FROM "workspace_invitation"
      WHERE "organisation_id" = ${organisationId}::uuid AND "status" = 'pending'
        AND COALESCE("accountable_user_id", "inviter_id") = ${userId}::uuid
      ORDER BY "id" FOR UPDATE`;
    await tx.$executeRaw`SELECT 1 FROM "invitation_notification" n
      JOIN "witness_user" u ON u."id" = n."user_id"
      JOIN "organisation_membership" m ON m."id" = n."membership_id"
      WHERE n."organisation_id" = ${organisationId}::uuid
        AND n."accountable_user_id" = ${userId}::uuid AND (u."account_state" = 'invited' OR m."state" = 'on_hold')
      ORDER BY n."id" FOR UPDATE`;
    // Sessions before links, the order closing one takes them in: a handover
    // or closure under way is finished, and seen, before links are judged.
    await tx.$executeRaw`SELECT 1 FROM "co_design_session" s
      WHERE s."organisation_id" = ${organisationId}::uuid
        AND (s."primary_facilitator_id" = ${userId}::uuid OR EXISTS (
          SELECT 1 FROM "session_join_link" l WHERE l."session_id" = s."id"
            AND l."status" = 'active' AND l."created_by_user_id" = ${userId}::uuid))
      ORDER BY s."id" FOR SHARE`;
    await tx.$executeRaw`SELECT 1 FROM "session_join_link" l
      JOIN "co_design_session" s ON s."id" = l."session_id"
      WHERE l."organisation_id" = ${organisationId}::uuid AND l."status" = 'active'
        AND (l."created_by_user_id" = ${userId}::uuid OR s."primary_facilitator_id" = ${userId}::uuid)
      ORDER BY l."id" FOR UPDATE OF l`;
  }

  const issued = await findIssuedAuthority(tx, leaver);
  const reason = 'issuer_left_organisation' as const;

  for (const row of issued.workspaceInvitations) {
    const { invitation, event } = revokeWorkspaceInvitation(
      toDomainInvitation(row),
      actor,
      at,
      reason,
    );
    await tx.workspaceInvitation.update({
      where: { id: row.id },
      data: { status: invitation.status, revokedAt: invitation.revokedAt, updatedAt: at },
    });
    await appendAuditEvent(tx, 'workspace_invitation', row.id, event, at);
  }

  for (const row of issued.invitedMemberships) {
    const { membership, event } = transitionOrganisationMembership(
      {
        ...row,
        id: toOrganisationMembershipId(row.id),
        organisationId: toOrganisationId(row.organisationId),
        userId: toUserId(row.userId),
        state: row.state as MembershipState,
      },
      'revoked',
      actor,
      at,
      reason,
    );
    await tx.organisationMembership.update({
      where: { id: row.id },
      data: { state: membership.state, updatedAt: at },
    });
    await appendAuditEvent(tx, 'organisation_membership', row.id, event, at);
  }

  await withdrawJoinLinks(
    tx,
    issued.joinLinks.flatMap(({ row, standing }) =>
      standing === 'usable' || standing === 'paused'
        ? []
        : [{ link: toDomainLink(row), reason: standing }],
    ),
    actor,
    at,
  );

  await tx.participantCaptureToken.updateMany({
    where: { id: { in: issued.captureTokens.map((token) => token.id) } },
    data: { revokedAt: at },
  });
  for (const participantId of new Set(issued.captureTokens.map((token) => token.participantId))) {
    await appendAuditEvent(
      tx,
      'session_participant',
      participantId,
      {
        action: 'session_participant.capture_access_revoked',
        actor,
        metadata: { reason: 'holder_left_organisation' },
      },
      at,
    );
  }
}

/** What ending this membership would withdraw, and which sessions need someone new. */
export async function reviewOffboarding(
  prisma: PrismaService,
  membership: Leaver & { readonly id: string; readonly state: string },
): Promise<OffboardingReview> {
  const { organisationId, userId } = membership;
  const [issued, sessions] = await Promise.all([
    findIssuedAuthority(prisma, membership),
    prisma.coDesignSession.findMany({
      where: {
        organisationId,
        primaryFacilitatorId: userId,
        status: { in: ['draft', 'scheduled', 'open'] },
      },
      select: {
        id: true,
        title: true,
        status: true,
        startAt: true,
        version: true,
        workspaceId: true,
        workspace: IN_WORKSPACE,
      },
      orderBy: [{ startAt: 'asc' }, { createdAt: 'asc' }],
    }),
  ]);
  const roles = await prisma.roleAssignment.findMany({
    where: { organisationId, userId: { in: issued.invitedMemberships.map((row) => row.userId) } },
    select: { userId: true, role: true },
  });
  const roleByUser = new Map(roles.map((row) => [row.userId, row.role]));
  const emailByUser = new Map(
    issued.organisationInvitations.map((row) => [row.userId, row.recipientEmail]),
  );

  return {
    membershipId: membership.id,
    state: membership.state as OffboardingReview['state'],
    pendingInvitations: [
      ...issued.workspaceInvitations.map((row) => ({
        kind: 'workspace' as const,
        id: row.id,
        invitedEmail: row.invitedEmail,
        role: row.role as WitnessRole,
        workspaceId: row.workspaceId,
        workspaceName: row.workspace.name,
      })),
      ...issued.invitedMemberships.map((row) => ({
        kind: 'organisation' as const,
        // Organisation invitations are addressed by the invited account.
        id: row.userId,
        invitedEmail: emailByUser.get(row.userId) ?? '',
        role: (roleByUser.get(row.userId) ?? 'reader') as WitnessRole,
        workspaceId: null,
        workspaceName: null,
      })),
    ],
    joinLinks: issued.joinLinks.map(({ row, standing }) => ({
      id: row.id,
      sessionId: row.sessionId,
      sessionTitle: row.session.title,
      workspaceId: row.workspaceId,
      workspaceName: row.workspace.name,
      outcome: standing === 'usable' || standing === 'paused' ? standing : ('withdrawn' as const),
    })),
    sessionsNeedingFacilitator: sessions.map((session) => ({
      id: session.id,
      title: session.title,
      status: session.status as 'draft' | 'scheduled' | 'open',
      startAt: session.startAt?.toISOString() ?? null,
      version: session.version,
      workspaceId: session.workspaceId,
      workspaceName: session.workspace.name,
    })),
    captureLinks: issued.captureTokens.length,
  };
}
