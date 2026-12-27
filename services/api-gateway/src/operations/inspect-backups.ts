/**
 * For whoever looks after the backups, on a machine of their own, every day:
 *
 *   node dist/operations/inspect-backups.js --daily-days <n> --weekly-days <n> --monthly-days <n>
 *
 * The days are those that were agreed. It reads each backup that has no receipt
 * yet to its end, and signs one if it is whole, encrypted and locked, with
 * credentials and a key that production does not have. It has no key that opens a
 * backup, so it cannot tell what is in one. It fails when something is wrong, and also when no new backup
 * has come, which a host that is gone can tell nobody. Whatever runs it has to
 * raise that.
 */

import { BACKUP_PERIODS, type BackupPeriod } from '@witness/config';

import { BackupRefusedError, BackupStore } from '../backups/backup-store.js';
import { backupStoreSettings, receiptSigning, runBackupCommand } from '../backups/command.js';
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
  const settings = backupStoreSettings('verifier');
  const verifier = { environment: settings.environment, ...receiptSigning() };
  const found = await inspectBackups(new BackupStore(settings), days, verifier);
  process.stdout.write(`${JSON.stringify(found)}\n`);
  for (const problem of found.problems) process.stderr.write(`${problem}\n`);
  return found.problems.length === 0;
});
