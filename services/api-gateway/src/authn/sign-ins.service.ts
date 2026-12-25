/**
 * The sign-ins on a person's own account.
 *
 * A second one is what keeps an account, and the personal workspace in it,
 * when the first is lost: with a forgotten address, or with a job whose
 * mailbox the employer keeps and could reset the password through. Only the
 * person can add or remove one. Nobody else has a route to it, whatever
 * their role (ADR-0036).
 */

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import type { SignInsView } from '@witness/contracts';
import {
  linkIdentity,
  normaliseEmail,
  removeIdentityLink,
  toIdentityLinkId,
  toUserId,
  type Actor,
} from '@witness/domain';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import type { VerifiedIdentity } from './identity-provider.port.js';

/** How long after proving who they are a person may change their sign-ins. */
const CONFIRMED_FOR_MS = 10 * 60_000;
/** The provider's clock may be a little behind this one, and counts whole seconds. */
const CLOCK_TOLERANCE_MS = 60_000;

/** What the profile page is told. A closed set, never an error's own message. */
export type AddSignInResult =
  'added' | 'already_yours' | 'taken' | 'unverified' | 'not_confirmed' | 'signed_out';

@Injectable()
export class SignInsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, sessionToken: string): Promise<SignInsView> {
    const links = await this.prisma.identityLink.findMany({
      where: { userId },
      orderBy: [{ linkedAt: 'asc' }, { id: 'asc' }],
    });
    const session = await findSession(this.prisma, userId, sessionToken);
    return {
      confirmed: isConfirmed(session),
      signIns: links.map((link) => ({
        id: link.id,
        email: link.email,
        addedAt: link.linkedAt.toISOString(),
        lastUsedAt: link.lastSignInAt?.toISOString() ?? null,
        current: link.id === session?.identityLinkId,
      })),
    };
  }

  /** A session left open, or stolen, must not be enough to take an account over. */
  async assertConfirmed(userId: string, sessionToken: string): Promise<void> {
    if (!isConfirmed(await findSession(this.prisma, userId, sessionToken))) throw notConfirmed();
  }

  /**
   * Removing one ends every other session too, whichever sign-in it came from.
   * The one kept has to be the one in use: that proves that it works.
   */
  async remove(userId: string, sessionToken: string, linkId: string): Promise<SignInsView> {
    await this.prisma.$transaction(async (tx) => {
      const user = await lockAccount(tx, userId);
      const session = await findSession(tx, userId, sessionToken);
      if (user === null || session === null || !isConfirmed(session)) throw notConfirmed();

      const link = await tx.identityLink.findFirst({ where: { id: linkId, userId } });
      if (link === null) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'That sign-in is not on your account.' },
        });
      }
      if (session.identityLinkId === null || session.identityLinkId === link.id) {
        throw new ConflictException({
          error: {
            code: 'SIGN_IN_IN_USE',
            message: 'Sign in with the one you are keeping first, then remove this one.',
          },
        });
      }

      const now = new Date();
      const event = removeIdentityLink(
        { ...link, id: toIdentityLinkId(link.id), userId: toUserId(link.userId) },
        await actorFor(tx, user),
      );
      await tx.authSession.deleteMany({ where: { userId, id: { not: session.id } } });
      await tx.identityLink.delete({ where: { id: link.id } });
      await appendAuditEvent(tx, 'user', userId, event, now);
    });
    return this.list(userId, sessionToken);
  }
}

/**
 * The end of the round trip that `POST /me/sign-ins` began. The browser has to
 * hold a live session of the account that began it, or a link sent to somebody
 * else would put their sign-in on the sender's account.
 */
export async function addSignIn(
  prisma: PrismaService,
  input: {
    readonly userId: string;
    readonly sessionToken: string | null;
    readonly provider: string;
    readonly verified: VerifiedIdentity;
    readonly startedAt: Date;
  },
): Promise<AddSignInResult> {
  const { userId, sessionToken, provider, verified, startedAt } = input;
  if (sessionToken === null) return 'signed_out';
  // Otherwise whoever last used this browser could be added without being there.
  if (
    verified.authenticatedAt === null ||
    verified.authenticatedAt.getTime() < startedAt.getTime() - CLOCK_TOLERANCE_MS
  ) {
    return 'not_confirmed';
  }
  if (verified.email === null || !verified.emailVerified) return 'unverified';
  const email = normaliseEmail(verified.email);

  try {
    return await prisma.$transaction(async (tx) => {
      const user = await lockAccount(tx, userId);
      const session = await findSession(tx, userId, sessionToken);
      if (user === null || session === null) return 'signed_out';

      const linked = await tx.identityLink.findUnique({
        where: {
          provider_providerSubject: { provider, providerSubject: verified.subject },
        },
      });
      if (linked !== null) return linked.userId === userId ? 'already_yours' : 'taken';
      // Another account's address, often an invitation not taken up yet.
      const holder = await tx.user.findUnique({ where: { email }, select: { id: true } });
      if (holder !== null && holder.id !== userId) return 'taken';

      const now = new Date();
      const { link, event } = linkIdentity({
        id: toIdentityLinkId(randomUUID()),
        userId: toUserId(userId),
        provider,
        providerSubject: verified.subject,
        linkedBy: await actorFor(tx, user),
        at: now,
      });
      await tx.identityLink.create({ data: { ...link, email } });
      // On the account, so that its history still has it once the link is gone.
      await appendAuditEvent(tx, 'user', userId, event, now);
      return 'added';
    });
  } catch (error) {
    // Added to another account at the same moment.
    if ((error as { code?: unknown } | null)?.code === 'P2002') return 'taken';
    throw error;
  }
}

/** Serialises changes to one account's sign-ins. `null` unless it is active. */
async function lockAccount(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<{ id: string; displayName: string } | null> {
  await tx.$queryRaw`SELECT 1 FROM "witness_user" WHERE "id" = ${userId}::uuid FOR UPDATE`;
  return tx.user.findFirst({
    where: { id: userId, accountState: 'active' },
    select: { id: true, displayName: true },
  });
}

async function findSession(
  tx: Prisma.TransactionClient,
  userId: string,
  sessionToken: string,
): Promise<{ id: string; identityLinkId: string | null; authenticatedAt: Date | null } | null> {
  return tx.authSession.findFirst({
    where: { tokenHash: sha256(sessionToken), userId, expiresAt: { gt: new Date() } },
    select: { id: true, identityLinkId: true, authenticatedAt: true },
  });
}

function isConfirmed(session: { authenticatedAt: Date | null } | null): boolean {
  const at = session?.authenticatedAt ?? null;
  return at !== null && at.getTime() > Date.now() - CONFIRMED_FOR_MS;
}

function notConfirmed(): ForbiddenException {
  return new ForbiddenException({
    error: { code: 'CONFIRM_IT_IS_YOU', message: 'Confirm it is you, then try again.' },
  });
}

async function actorFor(
  tx: Prisma.TransactionClient,
  user: { id: string; displayName: string },
): Promise<Actor> {
  return resolveActor(tx, {
    subject: `user:${user.id}`,
    displayName: user.displayName,
    kind: 'human',
    roles: [],
  });
}
