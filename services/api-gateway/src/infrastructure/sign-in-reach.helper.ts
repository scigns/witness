/**
 * What the sign-in behind a session may reach of its account (ADR-0036).
 *
 * An account can be opened by several sign-ins, and an employer may control
 * one of them. So the session decides, not only the account:
 *
 * - What is private to the account, its personal workspace above all, is
 *   reached only from a sign-in its owner has marked personal.
 * - Once there is a personal one, any other reaches only the memberships that
 *   were given to it, and nothing the account holds elsewhere.
 *
 * Read afresh for every decision, so marking or removing one takes effect at
 * once for sessions already open. Without a live session nothing is reached.
 */

import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type Tx = Pick<Prisma.TransactionClient, 'authSession' | 'identityLink'>;

export interface SignInReach {
  readonly signInId: string | null;
  /** This sign-in is personal. */
  readonly personal: boolean;
  /** Another one is, so this reaches only what was given to it. */
  readonly limited: boolean;
}

/**
 * For judging what an account may do when nobody is acting through it now,
 * such as whether whoever sent an invitation still could. Never for a request.
 */
export const WHOLE_ACCOUNT: SignInReach = { signInId: null, personal: true, limited: false };

/** `null` when the session has ended, is somebody else's, or was not named. */
export async function signInReach(
  tx: Tx,
  userId: string,
  sessionId: string | undefined,
): Promise<SignInReach | null> {
  if (sessionId === undefined) return null;
  const session = await tx.authSession.findFirst({
    where: { id: sessionId, userId, expiresAt: { gt: new Date() } },
    select: { identityLink: { select: { id: true, personal: true } } },
  });
  if (session === null) return null;
  const personal = session.identityLink?.personal ?? false;
  return {
    signInId: session.identityLink?.id ?? null,
    personal,
    limited: !personal && (await tx.identityLink.count({ where: { userId, personal: true } })) > 0,
  };
}

/** Whether a membership of an organisation, or of a workspace from outside it, is in reach. */
export function reachesMembership(
  reach: SignInReach,
  membership: { readonly identityLinkId: string | null },
): boolean {
  return (
    !reach.limited || (reach.signInId !== null && membership.identityLinkId === reach.signInId)
  );
}

/**
 * Whether a person's own membership of a workspace is in reach. A colleague's
 * rests on their membership of the organisation, and goes where that goes.
 */
export function reachesWorkspaceMembership(
  reach: SignInReach,
  direct: { readonly identityLinkId: string | null; readonly affiliationType: string | null },
  inOrganisation: { readonly identityLinkId: string | null } | null,
): boolean {
  if (direct.affiliationType !== null) return reachesMembership(reach, direct);
  return inOrganisation === null
    ? !reach.limited
    : reachesMembership(reach, { identityLinkId: inOrganisation.identityLinkId });
}

/** The same, for a route that is authorised by something other than a role. */
export async function reachesWorkspace(
  tx: Prisma.TransactionClient,
  sessionId: string,
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const reach = await signInReach(tx, userId, sessionId);
  const direct = await tx.workspaceMembership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: {
      identityLinkId: true,
      affiliationType: true,
      workspace: {
        select: {
          organisation: {
            select: { memberships: { where: { userId }, select: { identityLinkId: true } } },
          },
        },
      },
    },
  });
  if (reach === null || direct === null) return false;
  const [inOrganisation] = direct.workspace.organisation.memberships;
  return reachesWorkspaceMembership(reach, direct, inOrganisation ?? null);
}

/** Refuses what concerns the account as a whole to a sign-in that reaches part of it. */
export async function requireWholeAccount(
  tx: Tx,
  userId: string,
  sessionId: string | undefined,
): Promise<void> {
  const reach = await signInReach(tx, userId, sessionId);
  if (reach === null) throw sessionEnded();
  if (reach.limited) throw notPersonal(reach);
}

export function sessionEnded(): UnauthorizedException {
  return new UnauthorizedException({
    error: { code: 'UNAUTHENTICATED', message: 'Your session has ended. Sign in again.' },
  });
}

export function notPersonal({ limited }: { readonly limited: boolean }): ForbiddenException {
  return new ForbiddenException({
    error: limited
      ? {
          code: 'USE_PERSONAL_SIGN_IN',
          message: 'Sign in with your personal sign-in to do this.',
        }
      : {
          code: 'PERSONAL_SIGN_IN_NEEDED',
          message:
            'First set up a personal sign-in under My profile: one that you control yourself, ' +
            'whoever you work for. Anything already in your personal workspace is kept.',
        },
  });
}
