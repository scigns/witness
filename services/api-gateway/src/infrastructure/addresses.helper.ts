/**
 * Which email addresses belong to an account, and where Witness may write.
 *
 * An address is on an account while one of its sign-ins has it, as verified by
 * the identity provider. Once its owner takes it off, whoever reads that
 * mailbox is somebody else, often a former employer. So Witness sends nothing
 * to it, tells nobody it is theirs, and matches nothing against it (ADR-0036).
 */

import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import type { Actor } from '@witness/domain';

import { appendAuditEvent } from './audit.helper.js';
import { sha256 } from './hashing.js';
import { lockOrganisationMembership } from './membership-lock.helper.js';

type Tx = Prisma.TransactionClient;

const DAY_MS = 24 * 60 * 60_000;

/**
 * The addresses the account's owner has proved they can read, as far as the
 * provider still says. Only to these is anything sent, and only against these
 * is an invitation matched.
 */
export async function verifiedAddresses(tx: Tx, userId: string): Promise<string[]> {
  return addressesOf(tx, { userId, emailConfirmed: true });
}

async function addressesOf(tx: Tx, where: Prisma.IdentityLinkWhereInput): Promise<string[]> {
  const links = await tx.identityLink.findMany({ where, select: { email: true } });
  return [...new Set(links.flatMap(({ email }) => (email === null ? [] : [email])))];
}

/**
 * What the security journal has of where an account is written to. The database
 * makes the same one (`journal_change`), so that no address has to be kept.
 */
export const destinationHash = (userId: string, address: string): string =>
  sha256(`${userId} ${address.toLowerCase()}`);

/**
 * Where to write to this person, or `null` for nowhere. Read it when sending,
 * never when queueing. An address the account no longer holds is never given,
 * whatever is recorded as chosen, and nor is another in place of the one
 * chosen: that could be a work address in place of a personal one.
 */
export async function notificationAddress(tx: Tx, userId: string): Promise<string | null> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      notificationEmail: true,
      accountState: true,
      personalSignInLostAt: true,
      notificationWithheldAt: true,
    },
  });
  if (user === null) return null;
  // They had chosen another, and it was lost with the database.
  if (user.notificationWithheldAt != null) return null;
  // Invited and never signed in: an administrator gave this address for them.
  if (user.accountState === 'invited') return user.email;
  const current = await verifiedAddresses(tx, userId);
  if (user.notificationEmail === null) {
    // It went with a personal sign-in's address, and work is not to stand in.
    if (user.personalSignInLostAt != null) return null;
    const lapsed = { userId, personal: true, email: null };
    if ((await tx.identityLink.count({ where: lapsed })) > 0) return null;
  }
  const chosen = user.notificationEmail ?? user.email;
  return chosen !== null && current.includes(chosen) ? chosen : null;
}

/**
 * Holds addresses still for the rest of the transaction, so that inviting one
 * and taking it off an account happen one after the other. Feature-detected
 * for the in-memory test doubles, as in `audit.helper.ts`.
 */
export async function lockAddresses(tx: Tx, addresses: readonly string[]): Promise<void> {
  if (typeof tx.$executeRaw !== 'function') return;
  for (const address of [...new Set(addresses.map((one) => one.trim().toLowerCase()))].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('address'), hashtext(${address}))`;
  }
}

/** The one account an address belongs to, however it came by it. */
export async function ownerOf(tx: Tx, address: string): Promise<string | null> {
  const row = await tx.accountAddress.findUnique({ where: { address: address.toLowerCase() } });
  return row?.userId ?? null;
}

/**
 * The sign-in a membership is given to: the one with the address the giver
 * knows the account by, or the only one there is. With neither, `null`, and
 * then only a personal sign-in reaches it.
 */
export async function signInGivenTo(tx: Tx, userId: string): Promise<string | null> {
  const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
  const links = await tx.identityLink.findMany({
    where: { userId },
    orderBy: [{ linkedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, email: true },
  });
  const known = links.find(({ email }) => email !== null && email === user?.email);
  return known?.id ?? (links.length === 1 ? links[0]!.id : null);
}

/**
 * Makes the account agree with the sign-ins it has now. The caller holds the
 * account's lock and has locked `removed`. An address that is no longer on it
 * stops being where Witness writes and what organisations see, and invitations
 * still waiting there end. Nobody is shown another in its place: a former
 * employer would learn the private one.
 *
 * For `quarantineDays` the address is then invited by nobody. After that it
 * may be given to a new person's account, which starts empty: whatever was
 * addressed to the last holder ended here, and does not come back.
 */
export async function settleAddresses(
  tx: Tx,
  userId: string,
  change: {
    readonly removed: string | null;
    readonly fallback: string | null;
    readonly quarantineDays: number;
  },
  actor: Actor,
  now: Date,
): Promise<void> {
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true, notificationEmail: true },
  });
  const current = new Set(await addressesOf(tx, { userId }));
  const gone = new Set(
    [change.removed, user.email, user.notificationEmail].filter(
      (address): address is string => address !== null && !current.has(address),
    ),
  );
  const writesTo = user.notificationEmail ?? user.email;
  await tx.user.update({
    where: { id: userId },
    data: {
      ...(user.email !== null && gone.has(user.email) ? { email: null } : {}),
      ...(writesTo === null || gone.has(writesTo) ? { notificationEmail: change.fallback } : {}),
    },
  });
  const quarantinedUntil = new Date(now.getTime() + change.quarantineDays * DAY_MS);
  for (const address of gone) {
    const addressHash = sha256(address);
    await tx.removedAddress.upsert({
      where: { addressHash },
      create: { addressHash, removedAt: now, quarantinedUntil },
      update: { removedAt: now, quarantinedUntil },
    });
    await endInvitationsTo(tx, userId, address, actor, now);
  }
  await tx.removedAddress.deleteMany({
    where: { addressHash: { in: [...current].map((address) => sha256(address)) } },
  });
}

/** They were for whoever had the address then, and not for whoever has it next. */
async function endInvitationsTo(
  tx: Tx,
  userId: string,
  address: string,
  actor: Actor,
  at: Date,
): Promise<void> {
  const reason = 'address_removed';
  const invitations = await tx.$queryRaw<{ id: string; workspaceId: string }[]>`
    UPDATE "workspace_invitation"
    SET "status" = 'revoked', "revoked_at" = ${at}, "updated_at" = ${at}
    WHERE lower("invited_email") = ${address} AND "status" = 'pending'
    RETURNING "id", "workspace_id" AS "workspaceId"`;
  for (const { id, workspaceId } of invitations) {
    const metadata = { workspaceId, reason };
    const event = { action: 'workspace_invitation.revoked', actor, metadata } as const;
    await appendAuditEvent(tx, 'workspace_invitation', id, event, at);
  }

  const waiting = await tx.invitationNotification.findMany({
    where: { userId, recipientEmail: { equals: address, mode: 'insensitive' } },
    select: { membershipId: true },
  });
  for (const { membershipId } of waiting) {
    await lockOrganisationMembership(tx, membershipId);
    const { count } = await tx.organisationMembership.updateMany({
      where: { id: membershipId, state: 'on_hold' },
      data: { state: 'revoked', updatedAt: at },
    });
    if (count === 0) continue;
    const metadata = { from: 'on_hold', to: 'revoked', reason };
    const event = { action: 'organisation_membership.state_changed', actor, metadata } as const;
    await appendAuditEvent(tx, 'organisation_membership', membershipId, event, at);
  }
}

export async function wasRemoved(tx: Tx, email: string): Promise<boolean> {
  const addressHash = sha256(email.trim().toLowerCase());
  const where = { addressHash, quarantinedUntil: { gt: new Date() } };
  return (await tx.removedAddress.count({ where })) > 0;
}

/** Before inviting an address: a removed one would reach whoever has it now. */
export async function assertMayBeWrittenTo(tx: Tx, email: string): Promise<void> {
  if (await wasRemoved(tx, email)) {
    throw new ConflictException({
      error: {
        code: 'ADDRESS_REMOVED',
        message:
          'Whoever used this address with Witness has removed it, so nothing is sent to it. ' +
          'Ask them for the address they use now.',
      },
    });
  }
}

/**
 * Before inviting an address to a workspace. A new person is written to because
 * whoever invites them gave the address. Once it is an account's, only the
 * provider's word that the owner can still read it will do: one that is
 * withheld, or never was confirmed, may be in somebody else's hands.
 */
export async function assertMayBeInvited(tx: Tx, email: string): Promise<void> {
  const address = email.trim().toLowerCase();
  await assertMayBeWrittenTo(tx, address);
  const owner = await ownerOf(tx, address);
  if (owner === null) return;
  const { accountState } = await tx.user.findUniqueOrThrow({
    where: { id: owner },
    select: { accountState: true },
  });
  // Invited elsewhere and never signed in, so still a new person.
  if (accountState === 'invited') return;
  if ((await verifiedAddresses(tx, owner)).includes(address)) return;
  throw new ConflictException({
    error: {
      code: 'ADDRESS_NOT_CONFIRMED',
      message:
        'Witness cannot confirm who reads this address at present, so nothing is sent to it. ' +
        'Ask them to sign in to Witness again, or for another address.',
    },
  });
}

/** Before opening an account for an address that no account is known by. */
export async function assertMayOpenAccount(tx: Tx, email: string): Promise<void> {
  await assertMayBeWrittenTo(tx, email);
  if ((await ownerOf(tx, email)) !== null) {
    throw new ConflictException({
      error: {
        code: 'DUPLICATE_EMAIL',
        message: `Someone already signs in to a Witness account with '${email}'.`,
      },
    });
  }
}
