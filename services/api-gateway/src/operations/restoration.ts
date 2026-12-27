/**
 * Making a restored database safe to serve (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 * A backup, or a server's files put back from a snapshot, is from before some
 * people removed a sign-in, left an organisation, withdrew their consent or had
 * something deleted. The security archive knows. This takes its word for all of
 * it, or refuses: it applies what happened since, ends everything that would
 * open the database without a fresh sign-in, takes the next number in the
 * archive, so that any older copy still running is shut out, and only then
 * seals it.
 *
 * It only ever takes away. It never adds a sign-in or moves one to another
 * account, so someone whose only sign-ins were added after the backup is left
 * without any, and is counted in the result.
 */

import type { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import type { SecurityArchiveConfig } from '@witness/config';
import type { Actor } from '@witness/domain';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import {
  DatabaseNotUsableError,
  migrationProblems,
  sealDatabase,
} from '../infrastructure/database-checks.js';
import type { ArchiveReader, ArchiveWriter } from '../security-journal/archive.port.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { lockJournal, shipAll, type JournalState } from '../security-journal/ship.js';
import { requireCheckpoint } from './checkpoint.js';
import { changeIn, follows, readEvidence, type Evidence } from './evidence.js';
import {
  Changes,
  importBackups,
  importErasedFiles,
  importProvider,
  importRemovals,
  REASON,
  reclassifySignIns,
  reduceAccess,
  removeSignIns,
  repeatErasures,
  restoreDestinations,
  restrictAgain,
  withPersonalSignIn,
} from './reapply.js';

type Tx = Prisma.TransactionClient;

/** Restoring is slow work on a database nobody else is using. */
const TRANSACTION = { timeout: 60 * 60_000, maxWait: 60_000 } as const;

export interface Recovery {
  readonly reader: ArchiveReader;
  readonly writer: ArchiveWriter;
  readonly config: Pick<
    SecurityArchiveConfig,
    'environment' | 'signingKey' | 'trustedKeys' | 'checkpointKeys' | 'maxLagMinutes'
  >;
  readonly quarantineDays: number;
}

export interface Settlement {
  readonly changesApplied: number;
  readonly signInsRemoved: number;
  /** Back to being an organisation's, the owner's own, or without a vouched address. */
  readonly signInsReclassified: number;
  readonly invitationsRevoked: number;
  readonly accessReduced: number;
  readonly restrictionsApplied: number;
  readonly erasuresRepeated: number;
  /** Of erasures since the backup, to be removed from the file store if they are still there. */
  readonly erasedFiles: number;
  /** For an administrator to decide: neither role was the lesser one. */
  readonly rolesWithheld: number;
  /** For a review there is no procedure for yet: what is private to them stays closed. */
  readonly personalSignInsLost: number;
  /** Nothing is sent to them until they say again where to. */
  readonly notificationsWithheld: number;
  readonly accountsWithoutSignIn: number;
}

export async function recoverDatabase(db: PrismaClient, recovery: Recovery): Promise<Settlement> {
  const { config, reader, writer } = recovery;
  const problems = await migrationProblems(db);
  if (problems.length > 0) throw new DatabaseNotUsableError(problems);

  const state = await db.securityJournalState.findUniqueOrThrow({ where: { id: 1 } });
  if (state.environment === null) {
    throw new EvidenceRefusedError(
      'This backup is from before the database was enrolled, so nothing can tell what is missing ' +
        'from it. Use one from after.',
    );
  }
  if (state.environment !== config.environment) {
    throw new EvidenceRefusedError(
      `This database is from the environment '${state.environment}', not '${config.environment}'.`,
    );
  }
  const evidence = await readEvidence(reader, config, {
    number: Number(state.segment),
    hash: state.segmentHash,
  });
  const checkpoint = await requireCheckpoint(reader, config, evidence);

  const settlement = await db.$transaction(
    async (tx) => settle(tx, recovery, evidence, checkpoint),
    TRANSACTION,
  );
  // Whatever still runs on another copy finds the next number taken, and closes.
  if ((await shipAll(db, writer, config)) === 'superseded') {
    throw new EvidenceRefusedError(
      'Something else has added to the archive meanwhile. Stop whatever still uses another copy of ' +
        'this database, restore the backup again, and recover it.',
    );
  }
  await db.$transaction((tx) => sealDatabase(tx));
  return settlement;
}

async function settle(
  tx: Tx,
  recovery: Recovery,
  evidence: Evidence,
  checkpoint: { readonly name: string; readonly storedAt: Date },
): Promise<Settlement> {
  const { environment } = recovery.config;
  const state = await lockJournal(tx);
  const changes = await importJournal(tx, state, evidence, environment);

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
  // By the numbers of another journal.
  await tx.unconfirmedRequest.deleteMany();
  await revokeSessionLinks(tx, actor, now);

  const what = new Changes(changes);
  await importBackups(tx, what);
  const removed = await importRemovals(tx, what);
  await importProvider(tx, what, evidence.last.number);
  const hadPersonal = await withPersonalSignIn(tx);
  const signInsRemoved = await removeSignIns(tx, removed, actor, now, recovery.quarantineDays);
  const signIns = await reclassifySignIns(tx, what, hadPersonal, actor, now);
  const notificationsWithheld = await restoreDestinations(tx, what, actor, now);
  const access = await reduceAccess(tx, what, actor, now);
  const settlement = {
    changesApplied: changes.length,
    signInsRemoved,
    signInsReclassified: signIns.changed,
    personalSignInsLost: signIns.personalLost,
    notificationsWithheld,
    accessReduced: access.reduced,
    rolesWithheld: access.rolesWithheld,
    invitationsRevoked: await revokeInvitations(tx, actor, now),
    // First, so that nothing is spent on what goes anyway.
    erasuresRepeated: await repeatErasures(tx, what, actor, now),
    erasedFiles: await importErasedFiles(tx, what),
    restrictionsApplied: await restrictAgain(tx, what, actor, now),
    accountsWithoutSignIn: await tx.user.count({
      where: { accountState: 'active', identityLinks: { none: {} } },
    }),
  };
  // Until recover-files.js has read every file, nobody knows whether they fit.
  const unknown = { recoveredAt: now, comparedAt: null, completedAt: null };
  await tx.fileRecovery.upsert({ where: { id: 1 }, create: unknown, update: unknown });
  const metadata = {
    ...Object.fromEntries(Object.entries(settlement).map(([key, n]) => [key, String(n)])),
    segment: String(evidence.last.number),
    // Later changes, if there were any, were confirmed to nobody.
    archivedAt: evidence.last.at,
    checkpoint: checkpoint.name,
    checkpointStoredAt: checkpoint.storedAt.toISOString(),
  };
  const event = { action: 'database.restored', actor, metadata } as const;
  await appendAuditEvent(tx, 'database', randomUUID(), event, now);
  return settlement;
}

/**
 * Continues this database's own journal with the archive's, and returns what
 * was new. The changes made here follow after it, once this commits.
 */
async function importJournal(
  tx: Tx,
  state: JournalState,
  { entries, last, lastHash }: Evidence,
  environment: string,
): Promise<ReturnType<typeof changeIn>[]> {
  const own = await tx.securityJournalEntry.findMany({
    where: { sequence: { in: entries.map(({ sequence }) => BigInt(sequence)) } },
    select: { sequence: true, hash: true },
  });
  const known = new Map(own.map(({ sequence, hash }) => [Number(sequence), hash]));
  let head = { sequence: Number(state.sequence), hash: state.hash };
  const fresh: (typeof entries)[number][] = [];
  for (const entry of entries) {
    if (entry.sequence <= head.sequence) {
      if (fresh.length === 0 && known.get(entry.sequence) === entry.hash) continue;
      throw new EvidenceRefusedError(
        `Entry ${entry.sequence} of the journal is not the same here: this database went its own ` +
          'way. Restore the backup again, or another one, and recover that.',
      );
    }
    if (!follows(entry, head)) {
      throw new EvidenceRefusedError(
        `Entry ${head.sequence + 1} of the journal is missing or was altered.`,
      );
    }
    fresh.push(entry);
    head = entry;
  }
  if (head.sequence < last.head.sequence) {
    throw new EvidenceRefusedError(
      `The journal had ${last.head.sequence} entries, and only ${head.sequence} arrived.`,
    );
  }
  const changes = fresh.map((entry) => changeIn(entry, environment));
  let previousHash = state.hash;
  for (let from = 0; from < fresh.length; from += 1000) {
    await tx.securityJournalEntry.createMany({
      data: fresh.slice(from, from + 1000).map(({ sequence, hash, body }) => {
        const row = { sequence, previousHash, hash, body };
        previousHash = hash;
        return row;
      }),
    });
  }
  await tx.$executeRaw`DELETE FROM "database_seal"`;
  await tx.securityJournalState.update({
    where: { id: 1 },
    data: {
      incarnation: randomUUID(),
      sequence: head.sequence,
      hash: head.hash,
      segment: last.number,
      segmentHash: lastHash,
      // What only this database has is sent next.
      archivedSequence: Math.max(entries.at(-1)?.sequence ?? 0, Number(state.archivedSequence)),
      confirmedAt: null,
      unconfirmedSince: null,
      pending: null,
      supersededAt: null,
      graphStaleSince: new Date(),
    },
  });
  return changes;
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
    const metadata = { from: state, to: 'revoked', reason: REASON };
    const event = { action: 'organisation_membership.state_changed', actor, metadata } as const;
    await appendAuditEvent(tx, 'organisation_membership', id, event, now);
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
