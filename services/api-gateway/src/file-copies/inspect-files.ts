/**
 * What somebody outside production finds when they look at the copies of stored
 * files: that each one the host relies on is there and whole, that nobody can
 * remove it before its time, and that it lasts longer than every database backup
 * that could still need it.
 */

import { GRACE_DAYS } from '../backups/inspection.js';
import type { FileCopyStore } from './file-copy-store.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const LONGEST_GAP_HOURS = 26;
/** Stores keep whole seconds, and some end a retention by the day. */
const MARGIN_MS = 10_000;
/** Each is read to its end when it arrives, and again about once in this many days. */
const READ_AGAIN_DAYS = 30;

export interface FileInspection {
  readonly copies: number;
  /** When the host last said which ones it relies on. */
  readonly listedAt: string | null;
  readonly relied: number;
  /** Read to their end just now, and found to be what was sent. */
  readonly verified: number;
  readonly problems: readonly string[];
}

export async function inspectFiles(
  store: Pick<
    FileCopyStore,
    'copies' | 'newestList' | 'readList' | 'read' | 'lockedUntil' | 'shortcomings' | 'expiry'
  >,
  agreed: {
    /** How long a copy is kept. */
    readonly days: number;
    /** How long the longest-lived database backup is. */
    readonly backupDays: number;
  },
  now = new Date(),
): Promise<FileInspection> {
  const { days, backupDays } = agreed;
  const problems: string[] = [];
  const say = (problem: string) => problems.push(problem);
  for (const shortcoming of await store.shortcomings(days)) say(shortcoming);
  const expiry = await store.expiry();
  if (expiry.days === null) say('Nothing ends what is in it.');
  else if (expiry.days < days || expiry.days > days + GRACE_DAYS) {
    say(`What is in it ends after ${expiry.days} days, and should after ${days}.`);
  }

  // First, so that everything on it was there before the copies are listed.
  const newest = await store.newestList();
  const list = newest === null ? null : await store.readList(newest);
  const copies = await store.copies();
  if (newest === null || now.getTime() - newest.storedAt.getTime() > LONGEST_GAP_HOURS * HOUR_MS) {
    say(`The host has not listed its files in the last ${LONGEST_GAP_HOURS} hours.`);
  }
  if (list !== null && list.problems > 0) {
    say(`${list.problems} stored files were gone, altered or could not be copied.`);
  }

  for (const [sha256, copy] of copies) {
    if (copy.versions > 1) say(`${sha256} was written over.`);
    if (
      copy.deletedAt !== null &&
      copy.deletedAt.getTime() - copy.storedAt.getTime() < days * DAY_MS - DAY_MS
    ) {
      say(`${sha256} was marked as deleted before its time.`);
    }
    if (now.getTime() - copy.storedAt.getTime() > (days + GRACE_DAYS) * DAY_MS) {
      say(`${sha256} should have ended.`);
    }
  }

  let verified = 0;
  const today = Math.floor(now.getTime() / DAY_MS) % READ_AGAIN_DAYS;
  for (const sha256 of list?.copies ?? []) {
    const copy = copies.get(sha256);
    if (copy === undefined) {
      say(`${sha256} is relied on, and is not there.`);
      continue;
    }
    // A database backup taken today may be the one that is recovered on its last day.
    const ends = copy.storedAt.getTime() + days * DAY_MS;
    if (ends < now.getTime() + (backupDays + GRACE_DAYS) * DAY_MS) {
      say(`${sha256} ends before the database backups that need it. It has to be copied again.`);
    }
    const isNew = now.getTime() - copy.storedAt.getTime() < LONGEST_GAP_HOURS * HOUR_MS;
    if (!isNew && Number.parseInt(sha256.slice(0, 8), 16) % READ_AGAIN_DAYS !== today) continue;
    const until = await store.lockedUntil(sha256, copy);
    if (until === null || until.getTime() < ends - MARGIN_MS) {
      say(`${sha256} is not locked for ${days} days.`);
    }
    if ((await store.read(sha256)) === null) {
      say(`${sha256} cannot be read, or is not what was sent.`);
    } else {
      verified += 1;
    }
  }
  return {
    ...{ copies: copies.size, listedAt: newest?.storedAt.toISOString() ?? null },
    ...{ relied: list?.copies.length ?? 0, verified, problems },
  };
}
