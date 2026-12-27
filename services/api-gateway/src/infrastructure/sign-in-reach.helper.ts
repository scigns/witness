/**
 * What the sign-in behind a session may reach of its account (ADR-0036).
 *
 * An account can be opened by several sign-ins, and an employer may control
 * one of them. So the session decides, not only the account:
 *
 * - What is private to the account, its personal workspace above all, is
 *   reached only from a sign-in its owner has marked personal, and only while
 *   that has a verified address of its own, separate from any work one.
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
  /** This sign-in is personal, with an address that is verified and separate. */
  readonly personal: boolean;
  /** It was, but it has no such address now. */
  readonly lapsed: boolean;
  /** Another one is, so this reaches only what was given to it. */
  readonly limited: boolean;
  /** That other one was lost with the database, and no recovery can bring it back. */
  readonly lost: boolean;
}

/**
 * For judging what an account may do when nobody is acting through it now,
 * such as whether whoever sent an invitation still could. Never for a request.
 */
export const WHOLE_ACCOUNT: SignInReach = {
  signInId: null,
  personal: true,
  lapsed: false,
  limited: false,
  lost: false,
};

/** `null` when the session has ended, is somebody else's, or was not named. */
export async function signInReach(
  tx: Tx,
  userId: string,
  sessionId: string | undefined,
): Promise<SignInReach | null> {
  if (sessionId === undefined) return null;
  const session = await tx.authSession.findFirst({
    where: { id: sessionId, userId, expiresAt: { gt: new Date() } },
    select: {
      identityLink: { select: { id: true, personal: true, email: true } },
      user: { select: { personalSignInLostAt: true } },
    },
  });
  if (session === null) return null;
  const link = session.identityLink;
  const personal = link !== null && link.personal && link.email !== null;
  // Counting lapsed ones, or an employer would gain by making one lapse.
  const another =
    !personal && (await tx.identityLink.count({ where: { userId, personal: true } })) > 0;
  // And one that was lost, or an employer would gain by a restoration.
  const lost = !personal && !another && session.user.personalSignInLostAt !== null;
  return {
    signInId: link?.id ?? null,
    personal,
    lapsed: link !== null && link.personal && !personal,
    limited: another || lost,
    lost,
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

export function notPersonal({
  limited,
  lapsed,
  lost,
}: Pick<SignInReach, 'limited' | 'lapsed' | 'lost'>): ForbiddenException {
  if (lost) {
    return new ForbiddenException({
      error: {
        code: 'PERSONAL_SIGN_IN_LOST',
        message:
          'Your personal sign-in was lost when Witness was restored from a backup, so what is ' +
          'private to you is closed until that has been reviewed. Nothing has been deleted. ' +
          'Contact support@buildwithwitness.com',
      },
    });
  }
  if (lapsed) {
    return new ForbiddenException({
      error: {
        code: 'PERSONAL_ADDRESS_NEEDED',
        message:
          'Your personal sign-in has no verified address of its own now. Give it one that is ' +
          'separate from your work, verify it, and sign in again.',
      },
    });
  }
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
