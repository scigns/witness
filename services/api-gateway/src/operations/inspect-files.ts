/**
 * For whoever looks after the backups, on a machine of their own, every day:
 *
 *   node dist/operations/inspect-files.js --days <n> --backup-days <n>
 *
 * How long a copy of a file is kept, and how long the longest-lived database
 * backup is, as they were agreed. With the credentials of whoever verifies the
 * database backups, all of which it lists too: each needs the copies that there
 * were when it was taken. It needs neither a key nor a database, and
 * cannot read what is in a file. It fails when something is wrong, and also when
 * the host has said nothing for a day. Whatever runs it has to raise that.
 */

import { BackupRefusedError } from '../backups/bucket.js';
import { BackupStore } from '../backups/backup-store.js';
import { backupStoreSettings, runBackupCommand } from '../backups/command.js';
import { fileCopyStore } from '../file-copies/command.js';
import { inspectFiles } from '../file-copies/inspect-files.js';
import { option } from './run-operation.js';

await runBackupCommand(async (args) => {
  const daysOf = (name: string) => {
    const days = Number(option(args, name) ?? '');
    if (!Number.isInteger(days) || days < 1)
      throw new BackupRefusedError(`${name} <days> is needed.`);
    return days;
  };
  const agreed = { days: daysOf('--days'), backupDays: daysOf('--backup-days') };
  const found = await inspectFiles(
    fileCopyStore('verifier'),
    new BackupStore(backupStoreSettings('verifier')),
    agreed,
  );
  process.stdout.write(`${JSON.stringify(found)}\n`);
  for (const problem of found.problems) process.stderr.write(`${problem}\n`);
  return found.problems.length === 0;
});
