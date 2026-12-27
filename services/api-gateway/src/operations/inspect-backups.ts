/**
 * For whoever looks after the backups, on a machine of their own, every day:
 *
 *   node dist/operations/inspect-backups.js --daily-days <n> --weekly-days <n> --monthly-days <n>
 *
 * The days are those that were agreed. It needs no key and cannot read what is
 * in a backup. It fails when something is wrong, and also when no new backup
 * has come, which a host that is gone can tell nobody. Whatever runs it has to
 * raise that.
 */

import { BACKUP_PERIODS, type BackupPeriod } from '@witness/config';

import { BackupRefusedError, BackupStore } from '../backups/backup-store.js';
import { backupStoreSettings, runBackupCommand } from '../backups/command.js';
import { inspectBackups } from '../backups/inspection.js';
import { option } from './run-operation.js';

await runBackupCommand(async (args) => {
  const days = {} as Record<BackupPeriod, number>;
  for (const period of BACKUP_PERIODS) {
    days[period] = Number(option(args, `--${period}-days`) ?? '');
    if (!Number.isInteger(days[period]) || days[period] < 1) {
      throw new BackupRefusedError(`--${period}-days <days> is needed.`);
    }
  }
  const found = await inspectBackups(new BackupStore(backupStoreSettings('reader')), days);
  process.stdout.write(`${JSON.stringify(found)}\n`);
  for (const problem of found.problems) process.stderr.write(`${problem}\n`);
  return found.problems.length === 0;
});
