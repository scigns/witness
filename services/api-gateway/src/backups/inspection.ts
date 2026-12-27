/**
 * What somebody outside production finds when they look at the backups: that
 * each arrived whole and encrypted, that nobody can remove one before its time,
 * and that each one ends. The production host cannot say any of this, because it
 * cannot read what it sent, and it can say nothing once it is gone.
 *
 * Every backup that has no receipt yet is read to its end, and gets one if all
 * of that is so (`receipt.ts`). Production believes nothing else.
 */

import { BACKUP_PERIODS, type BackupPeriod } from '@witness/config';

import { BACKUP_SYSTEMS } from './backup-name.js';
import type { BackupStore, StoredBackup } from './backup-store.js';
import { openReceipt, signReceipt } from './receipt.js';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Stores keep whole seconds, and some end a retention by the day. */
const MARGIN_MS = 10_000;
/** From when one's time is over until it is really gone: stores do that once a day or so. */
export const GRACE_DAYS = 7;
/** How old the newest of each may be. The first of each week and month is kept longer. */
const LONGEST_GAP_HOURS: Readonly<Record<BackupPeriod, number>> = {
  daily: 26,
  weekly: 9 * 24,
  monthly: 33 * 24,
};

export interface PeriodFound {
  readonly count: number;
  readonly newest: Readonly<Record<string, string | null>>;
  /** Read to their end just now, found to be what their names say, and signed for. */
  readonly verified: readonly string[];
  /** Those with a receipt that is believed, the ones from just now included. */
  readonly receipts: number;
}

export interface BackupInspection {
  readonly periods: Readonly<Record<BackupPeriod, PeriodFound>>;
  readonly problems: readonly string[];
}

type Store = Pick<
  BackupStore,
  'list' | 'read' | 'lockedUntil' | 'shortcomings' | 'expiry' | 'receipt' | 'addReceipt'
>;

export interface Verifier {
  readonly environment: string;
  /** Nobody in production has it. */
  readonly signingKey: string;
  /** Its own, and those it replaced. */
  readonly keys: readonly string[];
}

export async function inspectBackups(
  store: Store,
  retentionDays: Readonly<Record<BackupPeriod, number>>,
  verifier: Verifier,
  now = new Date(),
): Promise<BackupInspection> {
  const problems: string[] = [];
  const periods = {} as Record<BackupPeriod, PeriodFound>;
  for (const period of BACKUP_PERIODS) {
    const days = retentionDays[period];
    const say = (problem: string) => problems.push(`${period}: ${problem}`);
    const shortcomings = await store.shortcomings(period, days);
    shortcomings.forEach(say);
    const expiry = await store.expiry(period);
    if (expiry.days === null) say('Nothing ends what is in it.');
    else if (expiry.days < days || expiry.days > days + GRACE_DAYS) {
      say(`What is in it ends after ${expiry.days} days, and should after ${days}.`);
    }

    const backups = await store.list(period);
    const verified: string[] = [];
    let receipts = 0;
    for (const backup of backups) {
      const wrong: string[] = [];
      const age = now.getTime() - backup.storedAt.getTime();
      if (backup.versions > 1) wrong.push(`${backup.name} was written over.`);
      if (backup.deletedAt !== null) {
        const early =
          backup.deletedAt.getTime() - backup.storedAt.getTime() < days * DAY_MS - DAY_MS;
        if (early) wrong.push(`${backup.name} was marked as deleted before its time.`);
      }
      if (age > (days + GRACE_DAYS) * DAY_MS) wrong.push(`${backup.name} should have ended.`);
      const until = await store.lockedUntil(period, backup);
      const least = backup.storedAt.getTime() + days * DAY_MS - MARGIN_MS;
      if (age < days * DAY_MS && (until === null || until.getTime() < least)) {
        wrong.push(`${backup.name} is not locked for ${days} days.`);
      }

      const { environment, keys, signingKey } = verifier;
      const { name, sha256, bytes, versionId = null } = backup;
      const about = { environment, period, name, sha256 };
      const before = await store.receipt(period, name);
      const receipt = before === null ? null : openReceipt(before, about, keys);
      if (receipt !== null && receipt.versionId === versionId) receipts += 1;
      else if (before !== null) wrong.push(`${name} has a receipt that is not about it.`);
      else if (wrong.length === 0 && shortcomings.length === 0 && until !== null) {
        const damage = await damageOf(store, period, backup);
        if (damage !== null) wrong.push(damage);
        else {
          const lockedUntil = until.toISOString();
          const content = { version: 1, ...about, bytes, versionId, lockedUntil } as const;
          const made = signReceipt({ ...content, verifiedAt: now.toISOString() }, signingKey);
          if ((await store.addReceipt(period, name, made)) === 'exists') {
            wrong.push(`${name} has a receipt that could not be read.`);
          } else {
            verified.push(name);
            receipts += 1;
          }
        }
      }
      wrong.forEach(say);
    }

    const newest: Record<string, string | null> = {};
    for (const system of BACKUP_SYSTEMS) {
      const last = backups.filter((backup) => backup.system === system).at(-1) ?? null;
      newest[system] = last?.takenAt.toISOString() ?? null;
      const hours = LONGEST_GAP_HOURS[period];
      if (last === null || now.getTime() - last.takenAt.getTime() > hours * HOUR_MS) {
        say(`There is no backup of ${system} from the last ${hours} hours.`);
      }
    }
    periods[period] = { count: backups.length, newest, verified, receipts };
  }
  return { periods, problems };
}

async function damageOf(
  store: Pick<BackupStore, 'read'>,
  period: BackupPeriod,
  backup: StoredBackup,
): Promise<string | null> {
  try {
    for await (const chunk of store.read(period, backup)) void chunk;
    return null;
  } catch {
    return `${backup.name} cannot be read to its end, or is not what was sent.`;
  }
}
