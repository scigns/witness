/**
 * Whether a known account's access to a workspace has been ended, for routes
 * that authorise by something other than a role: a session join link, or a
 * participant capture token that outlives the request that minted it.
 *
 * A stranger has nothing to end and is not affected. Someone whose own
 * workspace access ended (ADR-0035), or whose membership of the workspace's
 * organisation ended while they held no membership of their own here, is.
 */

import {
  isInGoodStanding,
  isWorkspaceAccessRestricted,
  type MembershipState,
} from '@witness/domain';

import type { PrismaService } from './prisma.service.js';

export async function workspaceStanding(
  prisma: PrismaService,
  workspaceId: string,
  userId: string,
): Promise<{ ended: boolean; directState: MembershipState | null }> {
  const [direct, workspace] = await Promise.all([
    prisma.workspaceMembership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: { state: true, expiresAt: true, affiliationType: true },
    }),
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        organisation: { select: { memberships: { where: { userId }, select: { state: true } } } },
      },
    }),
  ]);
  const organisationState = (workspace?.organisation.memberships[0]?.state ??
    null) as MembershipState | null;

  if (direct === null) {
    return {
      ended: organisationState !== null && !isInGoodStanding(organisationState),
      directState: null,
    };
  }

  const directState = direct.state as MembershipState;
  return {
    ended: isWorkspaceAccessRestricted(
      { ...direct, state: directState, organisationState },
      new Date(),
    ),
    directState,
  };
}
