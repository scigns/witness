/**
 * For a recovery or a drill, with the reader's credentials, which the
 * production host never has. For `scripts/ops/fetch-backup.sh`.
 *
 *   node dist/operations/fetch-backup.js --list
 *   node dist/operations/fetch-backup.js <daily|weekly|monthly> <name> > file
 *
 * What it writes is worth nothing unless it ends without an error.
 */

import { once } from 'node:events';

import { BACKUP_PERIODS } from '@witness/config';

import { BackupRefusedError, BackupStore } from '../backups/backup-store.js';
import { backupStoreSettings, periodOf, runBackupCommand } from '../backups/command.js';

await runBackupCommand(async ([first, name]) => {
  const store = new BackupStore(backupStoreSettings('reader'));
  if (first === '--list') {
    for (const period of BACKUP_PERIODS) {
      for (const backup of await store.list(period)) {
        const { takenAt, bytes } = backup;
        process.stdout.write(`${period} ${backup.name} ${takenAt.toISOString()} ${bytes}\n`);
      }
    }
    return true;
  }
  const period = periodOf(first);
  const backup = (await store.list(period)).find((one) => one.name === name);
  if (backup === undefined) throw new BackupRefusedError('There is no such backup.');
  for await (const chunk of store.read(period, backup)) {
    if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
  }
  return true;
});
