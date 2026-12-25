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

import { sha256 } from './hashing.js';

type Tx = Prisma.TransactionClient;

/** The addresses the account's owner has proved they can read. */
export async function verifiedAddresses(tx: Tx, userId: string): Promise<string[]> {
  const [user, links] = await Promise.all([
    tx.user.findUnique({ where: { id: userId }, select: { email: true } }),
    tx.identityLink.findMany({ where: { userId }, select: { email: true } }),
  ]);
  const addresses = new Set(links.flatMap(({ email }) => (email === null ? [] : [email])));
  // A sign-in last used before addresses were kept came with the account's own.
  const olderSignIn = links.length === 0 || links.some(({ email }) => email === null);
  if (olderSignIn && user !== null && user.email !== null) addresses.add(user.email);
  return [...addresses];
}

/** Read this when sending, never when queueing: it may have changed since. */
export async function notificationAddress(tx: Tx, userId: string): Promise<string | null> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true, notificationEmail: true },
  });
  return user?.notificationEmail ?? user?.email ?? null;
}

/**
 * Makes the account agree with the sign-ins it has now. The caller holds the
 * account's lock. An address that is no longer on it stops being where Witness
 * writes and what organisations see. They are not shown another in its place:
 * a former employer would learn the private one.
 */
export async function settleAddresses(
  tx: Tx,
  userId: string,
  change: { readonly removed: string | null; readonly fallback: string },
  now: Date,
): Promise<void> {
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true, notificationEmail: true },
  });
  const current = new Set(await verifiedAddresses(tx, userId));
  const gone = [change.removed, user.email, user.notificationEmail].filter(
    (address): address is string => address !== null && !current.has(address),
  );
  const writesTo = user.notificationEmail ?? user.email;
  await tx.user.update({
    where: { id: userId },
    data: {
      ...(user.email !== null && gone.includes(user.email) ? { email: null } : {}),
      ...(writesTo === null || gone.includes(writesTo)
        ? { notificationEmail: change.fallback }
        : {}),
    },
  });
  for (const addressHash of new Set(gone.map((address) => sha256(address)))) {
    await tx.removedAddress.upsert({
      where: { addressHash },
      create: { addressHash, removedAt: now },
      update: { removedAt: now },
    });
  }
  await tx.removedAddress.deleteMany({
    where: { addressHash: { in: [...current].map((address) => sha256(address)) } },
  });
}

export async function wasRemoved(tx: Tx, email: string): Promise<boolean> {
  const addressHash = sha256(email.trim().toLowerCase());
  return (await tx.removedAddress.count({ where: { addressHash } })) > 0;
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

/** Before opening an account for an address that no account is known by. */
export async function assertMayOpenAccount(tx: Tx, email: string): Promise<void> {
  await assertMayBeWrittenTo(tx, email);
  if ((await tx.identityLink.count({ where: { email } })) > 0) {
    throw new ConflictException({
      error: {
        code: 'DUPLICATE_EMAIL',
        message: `Someone already signs in to a Witness account with '${email}'.`,
      },
    });
  }
}
