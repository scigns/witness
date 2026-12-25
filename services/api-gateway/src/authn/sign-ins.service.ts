/**
 * The sign-ins on a person's own account.
 *
 * A second one is what keeps an account, and the personal workspace in it,
 * when the first is lost: with a forgotten address, or with a job whose
 * mailbox the employer keeps and could reset the password through. Only the
 * person can add or remove one. Nobody else has a route to it, whatever
 * their role (ADR-0036).
 *
 * With two there is always a `personal` one, that the person says will stay
 * theirs. From then on only a personal one can change the others, so holding
 * the old mailbox is not enough to push them out.
 */

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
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
import {
  notificationAddress,
  settleAddresses,
  verifiedAddresses,
} from '../infrastructure/addresses.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import { MailerService } from '../infrastructure/mailer.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { describeFailure } from '../observability/safe-error.js';
import type { VerifiedIdentity } from './identity-provider.port.js';

/** How long after proving who they are a person may change their sign-ins. */
const CONFIRMED_FOR_MS = 10 * 60_000;
/** The provider's clock may be a little behind this one, and counts whole seconds. */
const CLOCK_TOLERANCE_MS = 60_000;

/** What the profile page is told. A closed set, never an error's own message. */
export type AddSignInResult =
  'added' | 'already_yours' | 'taken' | 'unverified' | 'not_confirmed' | 'signed_out' | 'read_only';

@Injectable()
export class SignInsService {
  private readonly logger = new Logger(SignInsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly mailer?: MailerService,
  ) {}

  async list(userId: string, sessionToken: string): Promise<SignInsView> {
    const links = await this.prisma.identityLink.findMany({
      where: { userId },
      orderBy: [{ linkedAt: 'asc' }, { id: 'asc' }],
    });
    const session = await findSession(this.prisma, userId, sessionToken);
    const writesTo = await notificationAddress(this.prisma, userId);
    return {
      confirmed: isConfirmed(session),
      readOnly: isReadOnly(session, links),
      signIns: links.map((link) => ({
        id: link.id,
        email: link.email,
        addedAt: link.linkedAt.toISOString(),
        lastUsedAt: link.lastSignInAt?.toISOString() ?? null,
        current: link.id === session?.identityLinkId,
        personal: link.personal,
        notified: link.email !== null && link.email === writesTo,
      })),
    };
  }

  /** Before sending somebody to prove another one. `add` checks again when they are back. */
  async assertMayChange(userId: string, sessionToken: string): Promise<void> {
    await requireMayChange(this.prisma, userId, sessionToken);
  }

  /**
   * The end of the round trip that `POST /me/sign-ins` began. The browser has
   * to hold a live session of the account that began it, or a link sent to
   * somebody else would put their sign-in on the sender's account.
   */
  async add(input: {
    readonly userId: string;
    readonly sessionToken: string | null;
    readonly provider: string;
    readonly verified: VerifiedIdentity;
    /** Whether this one is personal, or else the one in use. */
    readonly personal: boolean;
    readonly startedAt: Date;
  }): Promise<AddSignInResult> {
    const { userId, sessionToken, provider, verified, personal, startedAt } = input;
    if (sessionToken === null) return 'signed_out';
    // Otherwise whoever last used this browser could be added without being there.
    if (
      verified.authenticatedAt === null ||
      verified.authenticatedAt.getTime() < startedAt.getTime() - CLOCK_TOLERANCE_MS
    ) {
      return 'not_confirmed';
    }
    const email = verified.emailVerified ? normalisedAddress(verified.email) : null;
    if (email === null) return 'unverified';

    let result: AddSignInResult;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        const user = await lockAccount(tx, userId);
        const session = await findSession(tx, userId, sessionToken);
        if (user === null || session === null) return 'signed_out';
        const links = await tx.identityLink.findMany({ where: { userId } });
        if (isReadOnly(session, links)) return 'read_only';

        const linked = await tx.identityLink.findUnique({
          where: {
            provider_providerSubject: { provider, providerSubject: verified.subject },
          },
        });
        if (linked !== null) return linked.userId === userId ? 'already_yours' : 'taken';
        // Another account's address, often an invitation not taken up yet. The
        // two are never joined because an address matches.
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
        if (!personal && session.identityLinkId === null) return 'not_confirmed';
        await tx.identityLink.create({ data: { ...link, email, personal } });
        if (!personal && session.identityLinkId !== null) {
          await tx.identityLink.update({
            where: { id: session.identityLinkId },
            data: { personal: true },
          });
        }
        await settleAddresses(tx, userId, { removed: null, fallback: email }, now);
        // On the account, so that its history still has it once the link is gone.
        const metadata = { ...event.metadata, personal: personal ? 'new' : 'current' };
        await appendAuditEvent(tx, 'user', userId, { ...event, metadata }, now);
        return 'added';
      });
    } catch (error) {
      // Added to another account at the same moment.
      if ((error as { code?: unknown } | null)?.code === 'P2002') return 'taken';
      throw error;
    }
    if (result === 'added') await this.notify(userId);
    return result;
  }

  /**
   * Removing one ends whatever it opened: every other session, sign-ins being
   * added, and recording links. Which of them came from it is not always
   * known, so all of them go. The one kept has to be the one in use: that
   * proves that it works, and that one is always left.
   */
  async remove(userId: string, sessionToken: string, linkId: string): Promise<SignInsView> {
    const removed = await this.prisma.$transaction(async (tx) => {
      const { user, session } = await lockAndRequireMayChange(tx, userId, sessionToken);
      const link = await requireLink(tx, userId, linkId);
      const kept =
        session.identityLinkId === null || session.identityLinkId === link.id
          ? null
          : await tx.identityLink.findUnique({ where: { id: session.identityLinkId } });
      if (kept === null) {
        throw new ConflictException({
          error: {
            code: 'SIGN_IN_IN_USE',
            message: 'Sign in with the one you are keeping first, then remove this one.',
          },
        });
      }
      if (kept.email === null) throw noAddress();

      const now = new Date();
      const actor = await actorFor(tx, user);
      const event = removeIdentityLink(
        { ...link, id: toIdentityLinkId(link.id), userId: toUserId(link.userId) },
        actor,
      );
      const [address] = await addressesOnlyOn(tx, userId, link.id);
      await tx.authSession.deleteMany({ where: { userId, id: { not: session.id } } });
      await tx.authLoginAttempt.deleteMany({ where: { linkingUserId: userId } });
      await revokeRecordingLinks(tx, userId, actor, now);
      await tx.identityLink.delete({ where: { id: link.id } });
      await settleAddresses(tx, userId, { removed: address ?? null, fallback: kept.email }, now);
      await appendAuditEvent(tx, 'user', userId, event, now);
      return address ?? null;
    });
    await this.notify(userId, removed);
    return this.list(userId, sessionToken);
  }

  /** Chooses which of the account's own verified addresses Witness writes to. */
  async setNotified(userId: string, sessionToken: string, linkId: string): Promise<SignInsView> {
    const previous = await this.prisma.$transaction(async (tx) => {
      const { user } = await lockAndRequireMayChange(tx, userId, sessionToken);
      const { email } = await requireLink(tx, userId, linkId);
      if (email === null) throw noAddress();
      const before = await notificationAddress(tx, userId);
      if (before === email) return null;
      await tx.user.update({ where: { id: userId }, data: { notificationEmail: email } });
      await appendAuditEvent(
        tx,
        'user',
        userId,
        {
          action: 'user.notification_address_changed',
          actor: await actorFor(tx, user),
          metadata: {},
        },
        new Date(),
      );
      return before;
    });
    if (previous !== null) await this.notify(userId, previous);
    return this.list(userId, sessionToken);
  }

  /**
   * The provider now verifies another address for a sign-in than it did
   * before. The old one is off the account from then on.
   */
  async recordAddress(userId: string, linkId: string, address: string): Promise<void> {
    const removed = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "witness_user" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      const link = await tx.identityLink.findFirst({ where: { id: linkId, userId } });
      if (link === null || link.email === address) return null;
      const before = await verifiedAddresses(tx, userId);
      await tx.identityLink.update({ where: { id: linkId }, data: { email: address } });
      const now = new Date();
      await settleAddresses(tx, userId, { removed: link.email, fallback: address }, now);
      const after = await verifiedAddresses(tx, userId);
      return before.find((one) => !after.includes(one)) ?? null;
    });
    if (removed !== null) await this.notify(userId, removed);
  }

  /**
   * Tells the owner, wherever they may see it. An address just removed is told
   * this once: it is how they would learn that somebody else did it. Not kept
   * for later if it cannot be sent, and never a reason to undo the change.
   */
  private async notify(userId: string, former: string | null = null): Promise<void> {
    const { mailer } = this;
    if (mailer === undefined) return;
    const own = [
      ...(await verifiedAddresses(this.prisma, userId)),
      await notificationAddress(this.prisma, userId),
      former,
    ];
    for (const to of new Set(own.filter((address) => address !== null))) {
      // Not waited for: a slow mail server must not hold up a security change.
      void mailer.sendSecurityNotice(to).catch((error: unknown) => {
        this.logger.warn(`A security notice was not sent: ${describeFailure(error)}`);
      });
    }
  }
}

/** The address as it is kept and compared, or `null` if there is none usable. */
export function normalisedAddress(email: string | null): string | null {
  if (email === null) return null;
  try {
    return normaliseEmail(email);
  } catch {
    return null;
  }
}

type Session = NonNullable<Awaited<ReturnType<typeof findSession>>>;

/** Only a personal sign-in changes anything, once there is one. */
function isReadOnly(
  session: { readonly identityLinkId: string | null } | null,
  links: readonly { readonly id: string; readonly personal: boolean }[],
): boolean {
  const personal = links.filter((link) => link.personal);
  return personal.length > 0 && !personal.some(({ id }) => id === session?.identityLinkId);
}

async function requireMayChange(
  tx: Prisma.TransactionClient,
  userId: string,
  sessionToken: string,
): Promise<Session> {
  const session = await findSession(tx, userId, sessionToken);
  if (session === null || !isConfirmed(session)) throw notConfirmed();
  if (isReadOnly(session, await tx.identityLink.findMany({ where: { userId } }))) {
    throw new ForbiddenException({
      error: {
        code: 'USE_PERSONAL_SIGN_IN',
        message: 'Sign in with your personal sign-in to change this.',
      },
    });
  }
  return session;
}

async function lockAndRequireMayChange(
  tx: Prisma.TransactionClient,
  userId: string,
  sessionToken: string,
): Promise<{ user: { id: string; displayName: string }; session: Session }> {
  const user = await lockAccount(tx, userId);
  if (user === null) throw notConfirmed();
  return { user, session: await requireMayChange(tx, userId, sessionToken) };
}

async function requireLink(tx: Prisma.TransactionClient, userId: string, linkId: string) {
  const link = await tx.identityLink.findFirst({ where: { id: linkId, userId } });
  if (link === null) {
    throw new NotFoundException({
      error: { code: 'NOT_FOUND', message: 'That sign-in is not on your account.' },
    });
  }
  return link;
}

/** What goes with this sign-in: nothing, if another has the same address. */
async function addressesOnlyOn(
  tx: Prisma.TransactionClient,
  userId: string,
  linkId: string,
): Promise<string[]> {
  const others = await tx.identityLink.findMany({
    where: { userId, id: { not: linkId } },
    select: { email: true },
  });
  const kept = new Set(others.map(({ email }) => email));
  return (await verifiedAddresses(tx, userId)).filter((address) => !kept.has(address));
}

/** They last a day without anybody signing in, so they would outlive the sign-in. */
async function revokeRecordingLinks(
  tx: Prisma.TransactionClient,
  userId: string,
  actor: Actor,
  at: Date,
): Promise<void> {
  const live = { revokedAt: null, expiresAt: { gt: at }, participant: { linkedUserId: userId } };
  const tokens = await tx.participantCaptureToken.findMany({
    where: live,
    select: { id: true, participantId: true },
  });
  await tx.participantCaptureToken.updateMany({
    where: { id: { in: tokens.map(({ id }) => id) } },
    data: { revokedAt: at },
  });
  for (const participantId of new Set(tokens.map((token) => token.participantId))) {
    await appendAuditEvent(
      tx,
      'session_participant',
      participantId,
      {
        action: 'session_participant.capture_access_revoked',
        actor,
        metadata: { reason: 'sign_in_removed' },
      },
      at,
    );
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

function noAddress(): ConflictException {
  return new ConflictException({
    error: {
      code: 'NO_VERIFIED_ADDRESS',
      message: 'That sign-in has no verified address. Sign in with it once, then try again.',
    },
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
