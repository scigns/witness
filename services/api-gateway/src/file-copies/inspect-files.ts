/**
 * What somebody outside production finds when they look at the copies of stored
 * files: that each one the host relies on is there and whole, that nobody can
 * remove it before its time, and that it lasts longer than every database backup
 * that could still need it.
 *
 * And not only for the backup of today. Each backup of the database that is still
 * kept, for whatever period, opens the copies that the host relied on when it was
 * taken. So those are looked for as well, for each such backup.
 */

import { BACKUP_PERIODS } from '@witness/config';

import { GRACE_DAYS } from '../backups/inspection.js';
import type { BackupStore } from '../backups/backup-store.js';
import type { CopyList, FileCopyStore, StoredList } from './file-copy-store.js';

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
  /** Backups of the database whose files were all looked for. */
  readonly backups: number;
  /** Those from before the host first said what it relies on. They have no copies to look for. */
  readonly backupsBefore: number;
  readonly problems: readonly string[];
}

export async function inspectFiles(
  store: Pick<
    FileCopyStore,
    'copies' | 'lists' | 'readList' | 'read' | 'lockedUntil' | 'shortcomings' | 'expiry'
  >,
  databases: Pick<BackupStore, 'list'>,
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

  // First, so that everything on them was there before the copies are listed.
  const lists = await store.lists();
  const newest = lists.at(-1) ?? null;
  const readOnce = new Map<string, CopyList | null>();
  const read = async (list: StoredList | null): Promise<CopyList | null> => {
    if (list === null) return null;
    if (!readOnce.has(list.name)) {
      const content = await store.readList(list).catch(() => null);
      if (content === null) say(`The list ${list.name} cannot be read.`);
      readOnce.set(list.name, content);
    }
    return readOnce.get(list.name) ?? null;
  };
  const list = await read(newest);
  // Every copy that something still kept needs, with the last day on which it may.
  const needed = new Set(list?.copies);
  let [backups, backupsBefore] = [0, 0];
  const each: { name: string; until: number; copies: readonly string[] }[] = [];
  for (const period of BACKUP_PERIODS) {
    for (const backup of await databases.list(period)) {
      if (backup.system !== 'witness') continue;
      const from = lists.findLast(
        ({ storedAt }) => storedAt.getTime() <= backup.takenAt.getTime() + MARGIN_MS,
      );
      if (from === undefined) {
        backupsBefore += 1;
        continue;
      }
      const relied = (await read(from))?.copies;
      if (relied === undefined) continue;
      backups += 1;
      relied.forEach((sha256) => needed.add(sha256));
      const until = backup.storedAt.getTime() + backupDays * DAY_MS;
      each.push({ name: `${period}/${backup.name}`, until, copies: relied });
    }
  }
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

  const endOf = (copy: { readonly storedAt: Date }) => copy.storedAt.getTime() + days * DAY_MS;
  for (const { name, until, copies: relied } of each) {
    const gone = relied.filter((sha256) => (copies.get(sha256)?.deletedAt ?? null) !== null);
    const missing = relied.filter((sha256) => !copies.has(sha256));
    const short = relied.filter((sha256) => {
      const copy = copies.get(sha256);
      return copy !== undefined && endOf(copy) < until;
    });
    if (missing.length + gone.length > 0) {
      say(`${name} needs ${missing.length + gone.length} copies of files that are not there.`);
    }
    if (short.length > 0) say(`${name} needs ${short.length} copies of files that end before it.`);
  }

  let verified = 0;
  const current = new Set(list?.copies);
  const today = Math.floor(now.getTime() / DAY_MS) % READ_AGAIN_DAYS;
  for (const sha256 of needed) {
    const copy = copies.get(sha256);
    if (copy === undefined) {
      if (current.has(sha256)) say(`${sha256} is relied on, and is not there.`);
      continue;
    }
    const ends = endOf(copy);
    // A database backup taken today may be the one that is recovered on its last day.
    if (current.has(sha256) && ends < now.getTime() + (backupDays + GRACE_DAYS) * DAY_MS) {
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
    ...{ relied: list?.copies.length ?? 0, verified, backups, backupsBefore },
    problems,
  };
}
