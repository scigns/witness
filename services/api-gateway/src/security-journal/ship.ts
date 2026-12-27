/**
 * Sends the journal to the archive, one numbered segment at a time.
 *
 * The next segment is written down here before it is sent, and sent again as it
 * is until the archive has it. The archive never lets a number be used twice.
 * So a database that was put back to an earlier state finds its next number
 * taken by something else, whatever way it was put back, and is closed: nobody
 * has to notice that it happened.
 */

import type { Prisma, PrismaClient } from '@prisma/client';

import type { SecurityArchiveConfig } from '@witness/config';

import type { ArchiveWriter } from './archive.port.js';
import { hashOfSegment, nameOf, signSegment, type Segment } from './segment.js';

type Tx = Prisma.TransactionClient;

const AT_ONCE = 1000;

export type ShipConfig = Pick<
  SecurityArchiveConfig,
  'environment' | 'signingKey' | 'maxLagMinutes'
>;

export interface JournalState {
  readonly environment: string | null;
  readonly incarnation: string | null;
  readonly sequence: bigint;
  readonly hash: string;
  readonly segment: bigint;
  readonly segmentHash: string;
  readonly archivedSequence: bigint;
  readonly confirmedAt: Date | null;
  readonly pending: string | null;
  readonly supersededAt: Date | null;
}

export async function lockJournal(tx: Tx): Promise<JournalState> {
  await tx.$queryRaw`SELECT 1 FROM "security_journal_state" WHERE "id" = 1 FOR UPDATE`;
  return tx.securityJournalState.findUniqueOrThrow({ where: { id: 1 } });
}

export type Shipped =
  /** The archive had everything, a moment ago. */
  | 'confirmed'
  /** It has this part, and there is more. */
  | 'more'
  /** Nothing new, and heard from lately enough. */
  | 'nothing_due'
  /** The archive holds another history. */
  | 'superseded';

/**
 * One segment. Throws when the archive cannot be reached. `heartbeatMs` is how
 * long nothing may be sent while nothing happens; 0 always sends.
 */
export async function shipSegment(
  db: PrismaClient,
  archive: ArchiveWriter,
  config: ShipConfig,
  heartbeatMs: number,
): Promise<Shipped> {
  const prepared = await db.$transaction(async (tx) => {
    const state = await lockJournal(tx);
    if (state.supersededAt !== null) return 'superseded' as const;
    if (state.environment !== config.environment || state.incarnation === null) {
      throw new Error('The database belongs to another environment.');
    }
    const number = Number(state.segment) + 1;
    if (state.pending !== null) return { number, text: state.pending };
    if (state.sequence === state.archivedSequence && !(await isDue(tx, heartbeatMs))) {
      return 'nothing_due' as const;
    }
    const [{ now }] = await tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS "now"`;
    const entries = await tx.securityJournalEntry.findMany({
      where: { sequence: { gt: state.archivedSequence } },
      orderBy: { sequence: 'asc' },
      take: AT_ONCE,
    });
    const segment: Segment = {
      version: 1,
      environment: state.environment,
      incarnation: state.incarnation,
      number,
      previous: state.segmentHash,
      at: now.toISOString(),
      maxLagMinutes: config.maxLagMinutes,
      head: { sequence: Number(state.sequence), hash: state.hash },
      entries: entries.map(({ sequence, hash, body }) => ({
        sequence: Number(sequence),
        hash,
        body,
      })),
    };
    const text = signSegment(segment, config.signingKey);
    await tx.securityJournalState.update({ where: { id: 1 }, data: { pending: text } });
    return { number, text };
  });
  if (typeof prepared === 'string') return prepared;

  const { number, text } = prepared;
  const name = nameOf(config.environment, number);
  if ((await archive.create(name, text)) === 'exists' && (await archive.read(name)) !== text) {
    await db.securityJournalState.updateMany({
      where: { id: 1, pending: text },
      data: { supersededAt: new Date() },
    });
    return 'superseded';
  }

  const { entries, head, at } = JSON.parse(
    (JSON.parse(text) as { payload: string }).payload,
  ) as Segment;
  const last = entries.at(-1)?.sequence;
  const complete = last === undefined || last === head.sequence;
  await db.securityJournalState.updateMany({
    // Another process may have sent the same one, and gone on.
    where: { id: 1, pending: text },
    data: {
      pending: null,
      segment: number,
      segmentHash: hashOfSegment(text),
      ...(last === undefined ? {} : { archivedSequence: last }),
      ...(complete ? { confirmedAt: new Date(at) } : {}),
    },
  });
  if (complete) await forgetConfirmed(db);
  return complete ? 'confirmed' : 'more';
}

/** What the archive has now is nothing to wait for any more. */
async function forgetConfirmed(db: PrismaClient): Promise<void> {
  await db.$executeRaw`
    UPDATE "security_journal_state" SET "unconfirmed_since" = NULL
    WHERE "id" = 1 AND "sequence" = "archived_sequence" AND "unconfirmed_since" IS NOT NULL`;
  // One without an end that is as old as this was cut off, and all it did is there.
  await db.$executeRaw`
    DELETE FROM "unconfirmed_request" USING "security_journal_state" AS state
    WHERE state."id" = 1 AND ("to_sequence" <= state."archived_sequence"
      OR ("to_sequence" IS NULL AND "started_at" < clock_timestamp() - interval '10 minutes'
          AND state."sequence" = state."archived_sequence"))`;
}

/** Until the archive has everything there was when this was called. */
export async function shipAll(
  db: PrismaClient,
  archive: ArchiveWriter,
  config: ShipConfig,
): Promise<'confirmed' | 'superseded'> {
  // What is waiting may be from before, and so say less than there is now.
  let result = await shipSegment(db, archive, config, 0);
  if (result !== 'superseded') result = await shipSegment(db, archive, config, 0);
  while (result === 'more') result = await shipSegment(db, archive, config, 0);
  return result === 'superseded' ? 'superseded' : 'confirmed';
}

async function isDue(tx: Tx, heartbeatMs: number): Promise<boolean> {
  const [{ due }] = await tx.$queryRaw<[{ due: boolean }]>`
    SELECT "confirmed_at" IS NULL
        OR "confirmed_at" < greatest(pg_postmaster_start_time(),
                                     clock_timestamp() - ${heartbeatMs} * interval '1 millisecond')
      AS "due"
    FROM "security_journal_state" WHERE "id" = 1`;
  return due;
}
