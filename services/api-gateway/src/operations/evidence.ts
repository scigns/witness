/**
 * What the archive says happened since a backup, or a refusal.
 *
 * It is all or nothing: a segment that is missing, damaged, unsigned, foreign,
 * written over or not the next one refuses the whole of it, and so does a
 * journal that is known to have gone on after the last one that arrived. There
 * is no way to go ahead without, because nobody could then say what was lost.
 */

import { z } from 'zod';

import type { SecurityArchiveConfig } from '@witness/config';

import type { ArchiveReader } from '../security-journal/archive.port.js';
import {
  EvidenceRefusedError,
  folderOf,
  hashOfEntry,
  hashOfSegment,
  nameOf,
  openSegment,
  type JournalEntry,
  type Segment,
} from '../security-journal/segment.js';

const AT_ONCE = 20;

const changeSchema = z.object({
  environment: z.string().nullable(),
  at: z.string().datetime(),
  kind: z.string(),
  subject: z.string().nullable(),
  removed: z.boolean(),
  detail: z.record(z.unknown()),
});
export type SecurityChange = z.infer<typeof changeSchema>;

export interface Evidence {
  readonly segments: number;
  readonly last: Segment;
  readonly lastHash: string;
  /** When the store received the last one, by its own clock. */
  readonly lastStoredAt: Date;
  /** The number of the newest there is, whether or not it was read. */
  readonly newest: number;
  /** Of each that was read. Null if somebody could remove or replace it. */
  readonly locks: readonly {
    readonly number: number;
    /** The last entry that had been sent by then. Null while there is none. */
    readonly through: number | null;
    readonly storedAt: Date;
    readonly lockedUntil: Date | null;
  }[];
  /** Every entry of the segments that were read, in order and without a gap. */
  readonly entries: readonly JournalEntry[];
}

/**
 * From the segment after `after` on. That one too, to see that it is the one that
 * is known. Up to `until`, or else to the last one there is.
 */
export async function readEvidence(
  archive: ArchiveReader,
  { environment, trustedKeys }: Pick<SecurityArchiveConfig, 'environment' | 'trustedKeys'>,
  after: { readonly number: number; readonly hash: string } | null,
  until?: number,
): Promise<Evidence> {
  const items = await archive.list(folderOf(environment));
  if (items.length === 0) {
    throw new EvidenceRefusedError('The archive has nothing about this environment.');
  }
  const numbers = items.map(({ name, versions }) => {
    const number = Number(/\/(\d{12})\.json$/u.exec(name)?.[1] ?? 'none');
    if (!Number.isInteger(number) || nameOf(environment, number) !== name) {
      throw new EvidenceRefusedError('The archive holds something that is not a segment.');
    }
    if (versions !== 1) {
      throw new EvidenceRefusedError(
        `Segment ${number} of the archive was written over, or marked as deleted.`,
      );
    }
    return number;
  });
  const first = after === null || after.number === 0 ? numbers[0]! : after.number;
  const newest = numbers.at(-1)!;
  const count = (until ?? newest) - first + 1;
  const wanted = Array.from({ length: Math.max(count, 0) }, (_, index) => first + index);
  const here = new Set(numbers);
  const missing = count < 1 ? first : wanted.find((number) => !here.has(number));
  if (missing !== undefined || (after?.number === 0 && first !== 1)) {
    throw new EvidenceRefusedError(`Segment ${missing ?? 1} of the archive is missing.`);
  }

  const entries: JournalEntry[] = [];
  const locks: Evidence['locks'][number][] = [];
  const storedAt = new Map(numbers.map((number, index) => [number, items[index]!.storedAt]));
  let last: { readonly segment: Segment; readonly hash: string } | null = null;
  for (let from = 0; from < wanted.length; from += AT_ONCE) {
    const some = wanted.slice(from, from + AT_ONCE);
    const texts = await Promise.all(some.map((n) => archive.readLocked(nameOf(environment, n))));
    for (const [index, found] of texts.entries()) {
      const number = some[index]!;
      if (found === null) {
        throw new EvidenceRefusedError(`Segment ${number} of the archive is missing.`);
      }
      const { content: text, lockedUntil } = found;
      const segment = openSegment(text, { environment, number }, trustedKeys);
      if (last !== null && segment.previous !== last.hash) {
        throw new EvidenceRefusedError(`Segment ${number} does not follow the one before it.`);
      }
      last = { segment, hash: hashOfSegment(text) };
      if (number === after?.number && last.hash !== after.hash) {
        throw new EvidenceRefusedError(
          `Segment ${number} is not the one this database sent: they have different histories.`,
        );
      }
      for (const entry of segment.entries) {
        const before = entries.at(-1);
        if (before !== undefined && !follows(entry, before)) {
          throw new EvidenceRefusedError(
            `Entry ${before.sequence + 1} of the journal is missing or was altered.`,
          );
        }
        entries.push(entry);
      }
      const through = entries.at(-1)?.sequence ?? null;
      locks.push({ number, through, storedAt: storedAt.get(number)!, lockedUntil });
    }
  }
  if (last === null) throw new EvidenceRefusedError('The archive has nothing to go by.');
  return {
    ...{ segments: wanted.length, last: last.segment, lastHash: last.hash, entries, locks },
    ...{ newest, lastStoredAt: storedAt.get(last.segment.number)! },
  };
}

export function follows(
  entry: JournalEntry,
  before: { readonly sequence: number; readonly hash: string },
): boolean {
  return (
    entry.sequence === before.sequence + 1 &&
    entry.hash === hashOfEntry(entry.sequence, before.hash, entry.body)
  );
}

/** Every entry there was when the last segment was sent, or a refusal. */
export function requireComplete({ entries, last }: Evidence): void {
  const arrived = entries.at(-1)?.sequence;
  if (arrived === undefined || arrived >= last.head.sequence) return;
  throw new EvidenceRefusedError(
    `The journal had ${last.head.sequence} entries, and only ${arrived} arrived.`,
  );
}

export function changeIn({ sequence, body }: JournalEntry, environment: string): SecurityChange {
  let change: SecurityChange;
  try {
    change = changeSchema.parse(JSON.parse(body));
  } catch {
    throw new EvidenceRefusedError(`Entry ${sequence} of the journal cannot be read.`);
  }
  // Null is from before enrolment.
  if (change.environment !== null && change.environment !== environment) {
    throw new EvidenceRefusedError(`Entry ${sequence} of the journal is from elsewhere.`);
  }
  return change;
}
