/**
 * The sign-ins on a person's own account.
 *
 * A second one is what keeps an account, and the personal workspace in it,
 * when the first is lost: with a forgotten address, or with a job whose
 * mailbox the employer keeps and could reset the password through. Only the
 * person can add or remove one. Nobody else has a route to it, whatever
 * their role (ADR-0036).
 *
 * One is marked `personal` when the person says that they alone control it,
 * whoever employs them. From then on only a personal one can change the
 * others, so holding the old mailbox is not enough to push them out. It is
 * also what reaches anything private: see `sign-in-reach.helper.ts`.
 */

import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import type { WitnessConfig } from '@witness/config';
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
  lockAddresses,
  notificationAddress,
  ownerOf,
  settleAddresses,
  verifiedAddresses,
} from '../infrastructure/addresses.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import { MailerService } from '../infrastructure/mailer.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import {
  areIndependent,
  isIndependent,
  isProvidedByAnOrganisation,
  rememberWorkAddress,
  wasInvitedByAnOrganisation,
} from '../infrastructure/sign-in-independence.helper.js';
import { notPersonal, sessionEnded } from '../infrastructure/sign-in-reach.helper.js';
import { describeFailure } from '../observability/safe-error.js';
import { WITNESS_CONFIG } from '../tokens.js';
import type { VerifiedIdentity } from './identity-provider.port.js';

/** How long after proving who they are a person may change their sign-ins. */
const CONFIRMED_FOR_MS = 10 * 60_000;
/** The provider's clock may be a little behind this one, and counts whole seconds. */
const CLOCK_TOLERANCE_MS = 60_000;

/** What the profile page is told. A closed set, never an error's own message. */
export type AddSignInResult =
  | 'added'
  | 'already_yours'
  | 'taken'
  | 'retired'
  | 'unverified'
  | 'not_separate'
  | 'work_sign_in'
  | 'not_confirmed'
  | 'signed_out'
  | 'read_only';

/** How long a removed address is invited by nobody, unless configured otherwise. */
const QUARANTINE_DAYS = 90;

@Injectable()
export class SignInsService {
  private readonly logger = new Logger(SignInsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly mailer?: MailerService,
    @Optional()
    @Inject(WITNESS_CONFIG)
    private readonly config?: Pick<WitnessConfig, 'removedAddressQuarantineDays'>,
  ) {}

  private get quarantineDays(): number {
    return this.config?.removedAddressQuarantineDays ?? QUARANTINE_DAYS;
  }

  async list(userId: string, sessionToken: string): Promise<SignInsView> {
    const links = await this.prisma.identityLink.findMany({
      where: { userId },
      orderBy: [{ linkedAt: 'asc' }, { id: 'asc' }],
    });
    const session = await findSession(this.prisma, userId, sessionToken);
    if (session === null) throw sessionEnded();
    const writesTo = await notificationAddress(this.prisma, userId);
    const lost = await hasLostPersonal(this.prisma, userId);
    const readOnly = isReadOnly(session, links, lost);
    // The others, and where Witness writes, are not for a work sign-in to know.
    const shown = links.filter((link) => !readOnly || link.id === session.identityLinkId);
    const inUse = links.find((link) => link.id === session.identityLinkId);
    const mayConfirmPersonal =
      !readOnly &&
      !links.some((link) => link.personal) &&
      inUse !== undefined &&
      hasAddress(inUse) &&
      !(await isProvidedByAnOrganisation(this.prisma, userId, inUse)) &&
      (await isIndependent(this.prisma, userId, {
        address: inUse.email,
        personal: true,
        linkId: inUse.id,
      }));
    return {
      confirmed: isConfirmed(session),
      readOnly,
      personalLost: lost && !links.some((link) => link.personal),
      mayConfirmPersonal,
      mayAddWork: mayConfirmPersonal || (inUse !== undefined && inUse.personal && !readOnly),
      signIns: shown.map((link) => ({
        id: link.id,
        email: link.email,
        emailConfirmed: hasAddress(link),
        addedAt: link.linkedAt.toISOString(),
        lastUsedAt: link.lastSignInAt?.toISOString() ?? null,
        current: link.id === session.identityLinkId,
        personal: link.personal,
        institutional: link.institutional,
        notified: !readOnly && link.email !== null && link.email === writesTo,
      })),
    };
  }

  /** Before sending somebody to prove another one. `add` checks again when they are back. */
  async assertMayChange(userId: string, sessionToken: string): Promise<{ sessionId: string }> {
    return { sessionId: (await requireMayChange(this.prisma, userId, sessionToken)).id };
  }

  /**
   * The owner says that the sign-in in use is theirs alone, for an account
   * that has no personal one yet. Nothing here can check that, so the page
   * asks in so many words. It is not enough for one that an organisation
   * provided, whether to a member or to a guest: that stays a work sign-in for
   * good, so its owner has to add another.
   */
  async confirmPersonal(userId: string, sessionToken: string): Promise<SignInsView> {
    const changed = await this.prisma.$transaction(async (tx) => {
      const { user, session } = await lockAndRequireMayChange(tx, userId, sessionToken);
      const id = session.identityLinkId;
      if (id === null) throw notConfirmed();
      const link = await requireLink(tx, userId, id);
      if (link.personal) return false;
      if (!hasAddress(link)) throw noAddress();
      if (
        (await isProvidedByAnOrganisation(tx, userId, link)) ||
        !(await isIndependent(tx, userId, { address: link.email, personal: true, linkId: id }))
      ) {
        throw new ConflictException({
          error: {
            code: 'SEPARATE_SIGN_IN_NEEDED',
            message:
              'This is a work sign-in, or uses the same mailbox or organisation as one, so add ' +
              'another that you control yourself.',
          },
        });
      }
      const now = new Date();
      const actor = await actorFor(tx, user);
      await tx.identityLink.update({ where: { id }, data: { personal: true } });
      const event = { action: 'identity_link.marked_personal', actor, metadata: {} } as const;
      await appendAuditEvent(tx, 'user', userId, event, now);
      return true;
    });
    if (changed) await this.notify(userId);
    return this.list(userId, sessionToken);
  }

  /**
   * The end of the round trip that `POST /me/sign-ins` began. The browser has
   * to hold the very session that began it, or a link sent to somebody else
   * would put their sign-in on the sender's account. Everything that allowed
   * it to begin is asked again here, with the account and session held still.
   */
  async add(input: {
    /** The session that began it. */
    readonly sessionId: string;
    /** What the browser holds now. */
    readonly sessionToken: string | null;
    readonly provider: string;
    readonly verified: VerifiedIdentity;
    /** Whether this one is personal, or else the one in use. */
    readonly personal: boolean;
    readonly startedAt: Date;
  }): Promise<AddSignInResult> {
    const { sessionId, sessionToken, provider, verified, personal, startedAt } = input;
    if (sessionToken === null) return 'signed_out';
    const began = await this.prisma.authSession.findUnique({
      where: { id: sessionId },
      select: { userId: true, tokenHash: true },
    });
    if (began === null || began.tokenHash !== sha256(sessionToken)) return 'signed_out';
    const { userId } = began;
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
        // Held, so that signing out waits for this, or this finds it done.
        await tx.$queryRaw`SELECT 1 FROM "auth_session" WHERE "id" = ${sessionId}::uuid FOR UPDATE`;
        const session = await findSession(tx, userId, sessionToken);
        if (user === null || session === null || session.identityLinkId === null) {
          return 'signed_out';
        }
        if (!isConfirmed(session)) return 'not_confirmed';
        const links = await tx.identityLink.findMany({ where: { userId } });
        if (isReadOnly(session, links, await hasLostPersonal(tx, userId))) return 'read_only';

        const linked = await tx.identityLink.findUnique({
          where: {
            provider_providerSubject: { provider, providerSubject: verified.subject },
          },
        });
        if (linked !== null) return linked.userId === userId ? 'already_yours' : 'taken';
        const identity = { provider, providerSubject: verified.subject };
        const retired = await tx.retiredIdentity.findUnique({
          where: { provider_providerSubject: identity },
        });
        if (retired !== null) return 'retired';
        // Another account's address, often an invitation not taken up yet. The
        // two are never joined because an address matches.
        await lockAddresses(tx, [email]);
        const holder = await ownerOf(tx, email);
        if (holder !== null && holder !== userId) return 'taken';

        const inUse = links.find(({ id }) => id === session.identityLinkId);
        if (inUse === undefined) return 'signed_out';
        if (personal) {
          // An organisation chose that address, so it is a work one already.
          if (await wasInvitedByAnOrganisation(tx, email)) return 'not_separate';
        } else if (!inUse.personal) {
          if (!hasAddress(inUse)) return 'unverified';
          if (await isProvidedByAnOrganisation(tx, userId, inUse)) return 'work_sign_in';
          // Beside every other one there is, and not only the new one.
          const its = { address: inUse.email, personal: true, linkId: inUse.id };
          if (!(await isIndependent(tx, userId, its))) return 'not_separate';
        }
        if (!personal && inUse.email !== null && !areIndependent(inUse.email, email)) {
          return 'not_separate';
        }
        if (!(await isIndependent(tx, userId, { address: email, personal, linkId: null }))) {
          return 'not_separate';
        }

        const now = new Date();
        const actor = await actorFor(tx, user);
        const { link, event } = linkIdentity({
          id: toIdentityLinkId(randomUUID()),
          userId: toUserId(userId),
          provider,
          providerSubject: verified.subject,
          linkedBy: actor,
          at: now,
        });
        const institutional = !personal && (await wasInvitedByAnOrganisation(tx, email));
        await tx.identityLink.create({ data: { ...link, email, personal, institutional } });
        if (!personal) {
          await tx.identityLink.update({
            where: { id: session.identityLinkId },
            data: { personal: true },
          });
        }
        // What the account's one sign-in opened, it may no longer reach.
        if (!links.some((one) => one.personal)) await revokeRecordingLinks(tx, userId, actor, now);
        const change = { removed: null, fallback: email, quarantineDays: this.quarantineDays };
        await settleAddresses(tx, userId, change, actor, now);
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
      if (!hasAddress(kept)) throw noAddress();

      const now = new Date();
      const actor = await actorFor(tx, user);
      const event = removeIdentityLink(
        { ...link, id: toIdentityLinkId(link.id), userId: toUserId(link.userId) },
        actor,
      );
      const address = await addressOnlyOn(tx, userId, link);
      if (address !== null) await lockAddresses(tx, [address]);
      await tx.authSession.deleteMany({ where: { userId, id: { not: session.id } } });
      await tx.authLoginAttempt.deleteMany({ where: { linkingSessionId: session.id } });
      await revokeRecordingLinks(tx, userId, actor, now);
      if (!link.personal && link.email !== null) {
        await rememberWorkAddress(tx, userId, link.email, now);
      }
      // The database keeps the identity itself, so that it never comes back.
      await tx.identityLink.delete({ where: { id: link.id } });
      const { quarantineDays } = this;
      const change = { removed: address, fallback: kept.email, quarantineDays };
      await settleAddresses(tx, userId, change, actor, now);
      await appendAuditEvent(tx, 'user', userId, event, now);
      return address;
    });
    await this.notify(userId, removed);
    return this.list(userId, sessionToken);
  }

  /** Chooses which of the account's own verified addresses Witness writes to. */
  async setNotified(userId: string, sessionToken: string, linkId: string): Promise<SignInsView> {
    const previous = await this.prisma.$transaction(async (tx) => {
      const { user } = await lockAndRequireMayChange(tx, userId, sessionToken);
      const link = await requireLink(tx, userId, linkId);
      if (!hasAddress(link)) throw noAddress();
      const { email } = link;
      const before = await notificationAddress(tx, userId);
      if (before === email) return null;
      await tx.user.update({
        where: { id: userId },
        data: { notificationEmail: email, notificationWithheldAt: null },
      });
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
   * What the provider says of a sign-in's address each time it is used: a
   * verified one, or `null` when it no longer vouches for any. The one it had
   * before is off the account from then on. An address of another account is
   * not taken from it, and this sign-in is left with none.
   *
   * It is also left with none if a personal one would no longer be separate
   * from work. For a personal sign-in that closes what is private, until it
   * has a separate address again. A work one costs its owner nothing: whoever
   * runs it could otherwise shut them out by choosing its address.
   */
  async recordAddress(userId: string, linkId: string, reported: string | null): Promise<void> {
    const removed = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "witness_user" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      const link = await tx.identityLink.findFirst({ where: { id: linkId, userId } });
      if (link === null) return null;
      const both = [reported, link.email].filter((one) => one !== null);
      await lockAddresses(tx, both);
      const holder = reported === null ? null : await ownerOf(tx, reported);
      const mine = holder === null || holder === userId;
      const separate =
        reported === null ||
        reported === link.email ||
        (await isIndependent(tx, userId, { address: reported, personal: link.personal, linkId }));
      const address = mine && separate ? reported : null;
      if (link.email === address) {
        if (address !== null && !link.emailConfirmed) {
          await tx.identityLink.update({ where: { id: linkId }, data: { emailConfirmed: true } });
        }
        return null;
      }

      const goes = await addressOnlyOn(tx, userId, link);
      const now = new Date();
      if (!link.personal && link.email !== null) {
        await rememberWorkAddress(tx, userId, link.email, now);
      }
      await tx.identityLink.update({
        where: { id: linkId },
        data: { email: address, emailConfirmed: true },
      });
      const actor = await resolveActor(tx, PROVIDER_PRINCIPAL);
      if (!separate) {
        const kind = link.personal ? 'personal' : 'work';
        const metadata = { identityLinkId: linkId, kind };
        const event = { action: 'identity_link.independence_lost', actor, metadata } as const;
        await appendAuditEvent(tx, 'user', userId, event, now);
      }
      // Never a work address in place of a personal one: better none at all.
      const others = await tx.identityLink.findMany({
        where: { userId, email: { not: null }, emailConfirmed: true },
        orderBy: [{ linkedAt: 'asc' }, { id: 'asc' }],
      });
      const hasPersonal =
        (await tx.identityLink.count({ where: { userId, personal: true } })) > 0 ||
        (await hasLostPersonal(tx, userId));
      const fallback = others.find((one) => one.personal || !hasPersonal)?.email ?? null;
      const { quarantineDays } = this;
      await settleAddresses(tx, userId, { removed: goes, fallback, quarantineDays }, actor, now);
      return goes;
    });
    if (removed !== null) await this.notify(userId, removed);
  }

  /**
   * The provider said nothing about an address. The one on record is kept for
   * this account, so nobody else gets it, but nothing is sent to it and no
   * invitation is matched against it until the provider vouches for it again.
   */
  async withholdAddress(userId: string, linkId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.identityLink.updateMany({
        where: { id: linkId, userId, email: { not: null }, emailConfirmed: true },
        data: { emailConfirmed: false },
      });
      if (count === 0) return;
      const actor = await resolveActor(tx, PROVIDER_PRINCIPAL);
      const metadata = { identityLinkId: linkId };
      const event = { action: 'identity_link.address_withheld', actor, metadata } as const;
      await appendAuditEvent(tx, 'user', userId, event, new Date());
    });
  }

  /**
   * Tells the owner, wherever they may see it. An address just removed is told
   * this once: it is how they would learn that somebody else did it. Not kept
   * for later if it cannot be sent, and never a reason to undo the change.
   *
   * After a restoration that lost where they wanted to be written to, only an
   * address of their own personal sign-in is told, and otherwise nobody.
   */
  private async notify(userId: string, former: string | null = null): Promise<void> {
    const { mailer } = this;
    if (mailer === undefined) return;
    const own = (await isWithheld(this.prisma, userId))
      ? await personalAddresses(this.prisma, userId)
      : [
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

const PROVIDER_PRINCIPAL = {
  subject: 'system:authentication',
  displayName: 'Witness Authentication',
  kind: 'system',
  roles: [],
} as const;

/** Whether the provider vouches for an address on it now. */
function hasAddress<T extends { email: string | null; emailConfirmed: boolean }>(
  link: T,
): link is T & { email: string } {
  return link.email !== null && link.emailConfirmed;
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

/**
 * Only a personal sign-in changes anything, once there is one, and only while
 * it has a verified address of its own, as in `sign-in-reach.helper.ts`. After
 * one was `lost` in a restoration none of the others may stand in for it.
 */
function isReadOnly(
  session: { readonly identityLinkId: string | null } | null,
  links: readonly {
    readonly id: string;
    readonly personal: boolean;
    readonly email: string | null;
  }[],
  lost: boolean,
): boolean {
  const personal = links.filter((link) => link.personal);
  return (
    (lost || personal.length > 0) &&
    !personal.some(({ id, email }) => id === session?.identityLinkId && email !== null)
  );
}

async function hasLostPersonal(
  tx: Pick<Prisma.TransactionClient, 'user'>,
  userId: string,
): Promise<boolean> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { personalSignInLostAt: true },
  });
  return user !== null && user.personalSignInLostAt !== null;
}

async function isWithheld(tx: Pick<Prisma.TransactionClient, 'user'>, userId: string) {
  const where = { id: userId };
  const user = await tx.user.findUnique({ where, select: { notificationWithheldAt: true } });
  return user !== null && user.notificationWithheldAt != null;
}

async function personalAddresses(
  tx: Pick<Prisma.TransactionClient, 'identityLink'>,
  userId: string,
): Promise<(string | null)[]> {
  const where = { userId, personal: true, emailConfirmed: true };
  const links = await tx.identityLink.findMany({ where, select: { email: true } });
  return links.map(({ email }) => email);
}

async function requireMayChange(
  tx: Prisma.TransactionClient,
  userId: string,
  sessionToken: string,
): Promise<Session> {
  const session = await findSession(tx, userId, sessionToken);
  if (session === null || !isConfirmed(session)) throw notConfirmed();
  const links = await tx.identityLink.findMany({ where: { userId } });
  const lost = await hasLostPersonal(tx, userId);
  if (isReadOnly(session, links, lost)) {
    const inUse = links.find(({ id }) => id === session.identityLinkId);
    const none = lost && !links.some((link) => link.personal);
    throw notPersonal({ limited: true, lapsed: inUse?.personal ?? false, lost: none });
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

/** The address that goes with this sign-in, or `null` if another one has it too. */
async function addressOnlyOn(
  tx: Prisma.TransactionClient,
  userId: string,
  link: { readonly id: string; readonly email: string | null },
): Promise<string | null> {
  if (link.email === null) return null;
  const others = await tx.identityLink.count({
    where: { userId, id: { not: link.id }, email: link.email },
  });
  return others > 0 ? null : link.email;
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
