/**
 * What somebody outside production finds when they look at the backups: that
 * the newest ones arrived whole and encrypted, that nobody can remove one before
 * its time, and that each one ends. The production host cannot say any of this,
 * because it cannot read what it sent, and it can say nothing once it is gone.
 */

import { BACKUP_PERIODS, type BackupPeriod } from '@witness/config';

import { BACKUP_SYSTEMS } from './backup-name.js';
import type { BackupStore, StoredBackup } from './backup-store.js';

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
  /** Read to their end just now, and found to be what their names say. */
  readonly verified: readonly string[];
}

export interface BackupInspection {
  readonly periods: Readonly<Record<BackupPeriod, PeriodFound>>;
  readonly problems: readonly string[];
}

export async function inspectBackups(
  store: Pick<BackupStore, 'list' | 'read' | 'lockedUntil' | 'shortcomings' | 'expiry'>,
  retentionDays: Readonly<Record<BackupPeriod, number>>,
  now = new Date(),
): Promise<BackupInspection> {
  const problems: string[] = [];
  const periods = {} as Record<BackupPeriod, PeriodFound>;
  for (const period of BACKUP_PERIODS) {
    const days = retentionDays[period];
    const say = (problem: string) => problems.push(`${period}: ${problem}`);
    for (const shortcoming of await store.shortcomings(period, days)) say(shortcoming);
    const expiry = await store.expiry(period);
    if (expiry.days === null) say('Nothing ends what is in it.');
    else if (expiry.days < days || expiry.days > days + GRACE_DAYS) {
      say(`What is in it ends after ${expiry.days} days, and should after ${days}.`);
    }

    const backups = await store.list(period);
    for (const backup of backups) {
      const age = now.getTime() - backup.storedAt.getTime();
      if (backup.versions > 1) say(`${backup.name} was written over.`);
      if (backup.deletedAt !== null) {
        const early =
          backup.deletedAt.getTime() - backup.storedAt.getTime() < days * DAY_MS - DAY_MS;
        if (early) say(`${backup.name} was marked as deleted before its time.`);
      }
      if (age > (days + GRACE_DAYS) * DAY_MS) say(`${backup.name} should have ended.`);
      if (age < days * DAY_MS) {
        const until = await store.lockedUntil(period, backup);
        const least = backup.storedAt.getTime() + days * DAY_MS - MARGIN_MS;
        if (until === null || until.getTime() < least) {
          say(`${backup.name} is not locked for ${days} days.`);
        }
      }
    }

    const newest: Record<string, string | null> = {};
    const verified: string[] = [];
    for (const system of BACKUP_SYSTEMS) {
      const last = backups.filter((backup) => backup.system === system).at(-1) ?? null;
      newest[system] = last?.takenAt.toISOString() ?? null;
      const hours = LONGEST_GAP_HOURS[period];
      if (last === null || now.getTime() - last.takenAt.getTime() > hours * HOUR_MS) {
        say(`There is no backup of ${system} from the last ${hours} hours.`);
      }
      // Each is read once, on the day it arrives.
      if (last === null || now.getTime() - last.storedAt.getTime() > 26 * HOUR_MS) continue;
      const damage = await damageOf(store, period, last);
      if (damage === null) verified.push(last.name);
      else say(damage);
    }
    periods[period] = { count: backups.length, newest, verified };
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
