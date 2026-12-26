/**
 * Making a restored database safe to serve (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 * A backup is from before some people removed a sign-in, left an organisation
 * or had an invitation cancelled, so restoring it would quietly let them back
 * in. `recordRevocations` writes down what has been taken away, to be kept
 * apart from the database. `settleRestoredDatabase` applies that to a restored
 * one, ends everything that would open it without a fresh sign-in, and only
 * then seals it, which is what lets the API start.
 *
 * It only ever takes access away. It never adds a sign-in or moves one to
 * another account, so someone whose only sign-ins were added after the backup
 * is left without any, and is counted in the result.
 */

import type { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import {
  removeIdentityLink,
  toIdentityLinkId,
  toUserId,
  type Actor,
  type PendingAuditEvent,
  type AuditSubjectType,
} from '@witness/domain';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { settleAddresses } from '../infrastructure/addresses.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import {
  DatabaseNotUsableError,
  migrationProblems,
  sealDatabase,
} from '../infrastructure/database-checks.js';
import { sha256 } from '../infrastructure/hashing.js';

type Tx = Prisma.TransactionClient;

/** Restoring is slow work on a database nobody else is using. */
const TRANSACTION = { timeout: 60 * 60_000, maxWait: 60_000 } as const;
const REASON = 'database_restored';
const NOT_USABLE = ['suspended', 'revoked'];

const at = z.string().datetime();
const endedMembership = z.object({
  id: z.string().uuid(),
  state: z.enum(['suspended', 'revoked']),
});
const recordSchema = z
  .object({
    version: z.literal(1),
    recordedAt: at,
    retiredIdentities: z.array(
      z.object({ provider: z.string(), providerSubject: z.string(), retiredAt: at }),
    ),
    removedAddresses: z.array(
      z.object({ addressHash: z.string(), removedAt: at, quarantinedUntil: at }),
    ),
    formerWorkAddresses: z.array(
      z.object({
        userId: z.string().uuid(),
        mailboxHash: z.string(),
        domainHash: z.string().nullable(),
        recordedAt: at,
      }),
    ),
    organisationMemberships: z.array(endedMembership),
    workspaceMemberships: z.array(endedMembership),
    closedAccounts: z.array(
      z.object({ id: z.string().uuid(), accountState: z.enum(['suspended', 'deactivated']) }),
    ),
  })
  .strict();
/** Ids and hashes only: no name, no address, and nothing anybody wrote. */
export type RevocationRecord = z.infer<typeof recordSchema>;

export function parseRevocationRecord(text: string): RevocationRecord {
  return recordSchema.parse(JSON.parse(text));
}

export async function recordRevocations(db: PrismaClient): Promise<RevocationRecord> {
  // One moment for all of it, and never later than what it says.
  const found = await db.$transaction(
    async (tx) => {
      const ended = { where: { state: { in: NOT_USABLE } }, select: { id: true, state: true } };
      const [{ now }] = await tx.$queryRaw<[{ now: Date }]>`SELECT now()`;
      return {
        version: 1,
        recordedAt: now,
        retiredIdentities: await tx.retiredIdentity.findMany(),
        removedAddresses: await tx.removedAddress.findMany(),
        formerWorkAddresses: await tx.formerWorkAddress.findMany(),
        organisationMemberships: await tx.organisationMembership.findMany(ended),
        workspaceMemberships: await tx.workspaceMembership.findMany(ended),
        closedAccounts: await tx.user.findMany({
          where: { accountState: { in: ['suspended', 'deactivated'] } },
          select: { id: true, accountState: true },
        }),
      };
    },
    { ...TRANSACTION, isolationLevel: 'RepeatableRead' },
  );
  return parseRevocationRecord(JSON.stringify(found));
}

/**
 * Either what was recorded, or an operator's statement that there is nothing,
 * naming the moment from which revocations are unknown. That has to be the
 * last thing the backup knows of, so it cannot be given without looking.
 */
export type Evidence = RevocationRecord | { readonly unknownSince: string };

export interface Settlement {
  readonly signInsRemoved: number;
  readonly invitationsRevoked: number;
  readonly membershipsEnded: number;
  readonly accountsWithoutSignIn: number;
}

export class EvidenceRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvidenceRefusedError';
  }
}

export async function settleRestoredDatabase(
  db: PrismaClient,
  evidence: Evidence,
  quarantineDays: number,
): Promise<Settlement> {
  const problems = await migrationProblems(db);
  if (problems.length > 0) throw new DatabaseNotUsableError(problems);
  return db.$transaction(async (tx) => {
    const last = await tx.auditEvent.aggregate({ _max: { occurredAt: true } });
    const knownUntil = last._max.occurredAt;
    const from = 'unknownSince' in evidence ? null : evidence;
    if ('unknownSince' in evidence) {
      if (evidence.unknownSince !== (knownUntil?.toISOString() ?? 'empty')) {
        throw new EvidenceRefusedError(
          'Without a record of revocations, say from when they are unknown. The last thing this ' +
            `database knows of is ${knownUntil?.toISOString() ?? 'empty'}.`,
        );
      }
    } else if (knownUntil !== null && new Date(evidence.recordedAt) < knownUntil) {
      throw new EvidenceRefusedError(
        'That record is older than the backup itself, so it says nothing about the time since.',
      );
    }

    const now = new Date();
    const actor = await resolveActor(tx, {
      subject: 'system:restoration',
      displayName: 'Witness Restoration',
      kind: 'system',
      roles: [],
    });

    // Nobody is signed in, and no link opens anything, until it is made afresh.
    await tx.authLoginAttempt.deleteMany();
    await tx.authSession.deleteMany();
    await revokeSessionLinks(tx, actor, now);

    const removed = from === null ? new Set<string>() : await importRecord(tx, from);
    const signInsRemoved = await removeSignIns(tx, removed, actor, now, quarantineDays);
    let membershipsEnded = 0;
    if (from !== null) {
      for (const { id, accountState } of from.closedAccounts) {
        await tx.user.updateMany({ where: { id }, data: { accountState } });
      }
      membershipsEnded = await endMemberships(tx, from, actor, now);
    }
    const invitationsRevoked = await revokeInvitations(tx, actor, now);
    const accountsWithoutSignIn = await tx.user.count({
      where: { accountState: 'active', identityLinks: { none: {} } },
    });

    const settlement = {
      signInsRemoved,
      invitationsRevoked,
      membershipsEnded,
      accountsWithoutSignIn,
    };
    const metadata = {
      ...Object.fromEntries(Object.entries(settlement).map(([key, n]) => [key, String(n)])),
      ...('unknownSince' in evidence
        ? { revocationsUnknownSince: evidence.unknownSince }
        : { revocationsRecordedAt: evidence.recordedAt }),
    };
    const event = { action: 'database.restored', actor, metadata } as const;
    await appendAuditEvent(tx, 'database', randomUUID(), event, now);
    await sealDatabase(tx);
    return settlement;
  }, TRANSACTION);
}

/** Gives back the addresses that were removed after the backup, as hashes. */
async function importRecord(tx: Tx, from: RevocationRecord): Promise<Set<string>> {
  const skipDuplicates = true;
  const learned = new Set<string>();
  await tx.retiredIdentity.createMany({ data: from.retiredIdentities, skipDuplicates });
  // One the backup knows of may since have been given to somebody else.
  for (const { addressHash, ...removal } of from.removedAddresses) {
    const known = await tx.removedAddress.findUnique({ where: { addressHash } });
    if (known !== null && known.removedAt >= new Date(removal.removedAt)) continue;
    learned.add(addressHash);
    await tx.removedAddress.upsert({
      where: { addressHash },
      create: { addressHash, ...removal },
      update: removal,
    });
  }
  const accounts = await tx.user.findMany({
    where: { id: { in: from.formerWorkAddresses.map(({ userId }) => userId) } },
    select: { id: true },
  });
  const here = new Set(accounts.map(({ id }) => id));
  await tx.formerWorkAddress.createMany({
    data: from.formerWorkAddresses.filter(({ userId }) => here.has(userId)),
    skipDuplicates,
  });
  return learned;
}

/**
 * Takes retired identities off again, and removed addresses off whatever is
 * left. An address that a sign-in still has at the provider comes back when it
 * is next used, as it always does.
 */
async function removeSignIns(
  tx: Tx,
  removed: ReadonlySet<string>,
  actor: Actor,
  now: Date,
  quarantineDays: number,
): Promise<number> {
  const wasRemoved = (email: string | null) => email !== null && removed.has(sha256(email));
  const retired = new Set(
    (await tx.retiredIdentity.findMany()).map((one) => `${one.provider} ${one.providerSubject}`),
  );
  const affected = new Map<string, string | null>();
  let count = 0;
  for (const link of await tx.identityLink.findMany({ orderBy: { id: 'asc' } })) {
    if (retired.has(`${link.provider} ${link.providerSubject}`)) {
      await tx.identityLink.delete({ where: { id: link.id } });
      const event = removeIdentityLink(
        { ...link, id: toIdentityLinkId(link.id), userId: toUserId(link.userId) },
        actor,
      );
      const metadata = { ...event.metadata, reason: REASON };
      await appendAuditEvent(tx, 'user', link.userId, { ...event, metadata }, now);
      count += 1;
    } else if (wasRemoved(link.email)) {
      await tx.identityLink.update({ where: { id: link.id }, data: { email: null } });
    } else {
      continue;
    }
    affected.set(link.userId, link.email);
  }
  // Including accounts that nobody had signed in to when the backup was taken:
  // whoever is given the address next must not find one waiting.
  for (const { id, email, notificationEmail } of await tx.user.findMany({
    select: { id: true, email: true, notificationEmail: true },
  })) {
    if (affected.has(id)) continue;
    const gone = [email, notificationEmail].find(wasRemoved);
    if (gone !== undefined) affected.set(id, gone);
  }
  for (const [userId, address] of affected) {
    const others = await tx.identityLink.findMany({
      where: { userId, personal: true, email: { not: null } },
      orderBy: [{ linkedAt: 'asc' }, { id: 'asc' }],
    });
    const change = { removed: address, fallback: others[0]?.email ?? null, quarantineDays };
    await settleAddresses(tx, userId, change, actor, now);
  }
  return count;
}

async function endMemberships(
  tx: Tx,
  from: RevocationRecord,
  actor: Actor,
  now: Date,
): Promise<number> {
  let count = 0;
  for (const { id, state } of from.organisationMemberships) {
    const row = await tx.organisationMembership.findUnique({ where: { id } });
    if (row === null || NOT_USABLE.includes(row.state)) continue;
    await tx.organisationMembership.update({ where: { id }, data: { state, updatedAt: now } });
    await record(tx, 'organisation_membership', id, row.state, state, actor, now);
    count += 1;
  }
  for (const { id, state } of from.workspaceMemberships) {
    const row = await tx.workspaceMembership.findUnique({ where: { id } });
    if (row === null || NOT_USABLE.includes(row.state)) continue;
    await tx.workspaceMembership.update({ where: { id }, data: { state, updatedAt: now } });
    await record(tx, 'workspace_membership', id, row.state, state, actor, now);
    count += 1;
  }
  return count;
}

/** All that wait, whatever is known of them. Administrators send again what they still mean. */
async function revokeInvitations(tx: Tx, actor: Actor, now: Date): Promise<number> {
  const pending = await tx.workspaceInvitation.findMany({
    where: { status: 'pending' },
    select: { id: true, workspaceId: true },
  });
  for (const { id, workspaceId } of pending) {
    const data = { status: 'revoked', revokedAt: now, updatedAt: now };
    await tx.workspaceInvitation.update({ where: { id }, data });
    const metadata = { workspaceId, reason: REASON };
    const event = { action: 'workspace_invitation.revoked', actor, metadata } as const;
    await appendAuditEvent(tx, 'workspace_invitation', id, event, now);
  }
  const waiting = await tx.organisationMembership.findMany({
    where: {
      OR: [
        { state: { in: ['invited', 'on_hold'] } },
        // Given to an account that nobody has signed in to yet.
        { state: 'active', user: { accountState: 'invited' } },
      ],
    },
    select: { id: true, state: true },
  });
  for (const { id, state } of waiting) {
    const data = { state: 'revoked', updatedAt: now };
    await tx.organisationMembership.update({ where: { id }, data });
    await record(tx, 'organisation_membership', id, state, 'revoked', actor, now);
  }
  return pending.length + waiting.length;
}

/** Links for joining a session or recording to it work without signing in. */
async function revokeSessionLinks(tx: Tx, actor: Actor, now: Date): Promise<void> {
  const links = await tx.sessionJoinLink.findMany({
    where: { status: 'active' },
    select: { id: true, sessionId: true },
  });
  await tx.sessionJoinLink.updateMany({
    where: { id: { in: links.map(({ id }) => id) } },
    data: { status: 'revoked', revokedAt: now, updatedAt: now },
  });
  for (const { id, sessionId } of links) {
    const metadata = { sessionId, reason: REASON };
    const event = { action: 'session_join_link.revoked', actor, metadata } as const;
    await appendAuditEvent(tx, 'session_join_link', id, event, now);
  }
  const live = { revokedAt: null, expiresAt: { gt: now } };
  const tokens = await tx.participantCaptureToken.findMany({
    where: live,
    distinct: ['participantId'],
    select: { participantId: true },
  });
  await tx.participantCaptureToken.updateMany({ where: live, data: { revokedAt: now } });
  for (const { participantId } of tokens) {
    const metadata = { reason: REASON };
    const event = {
      action: 'session_participant.capture_access_revoked',
      actor,
      metadata,
    } as const;
    await appendAuditEvent(tx, 'session_participant', participantId, event, now);
  }
}

function record(
  tx: Tx,
  subject: AuditSubjectType & ('organisation_membership' | 'workspace_membership'),
  id: string,
  from: string,
  to: string,
  actor: Actor,
  now: Date,
): Promise<void> {
  const event: PendingAuditEvent = {
    action: `${subject}.state_changed`,
    actor,
    metadata: { from, to, reason: REASON },
  };
  return appendAuditEvent(tx, subject, id, event, now);
}
