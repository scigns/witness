/**
 * Sends one encrypted backup off this host, from standard input. For
 * `scripts/ops/send-backups.sh`, with credentials that can only add.
 *
 *   node dist/operations/store-backup.js <daily|weekly|monthly> <name> < file
 */

import { BackupStore } from '../backups/backup-store.js';
import { backupStoreSettings, periodOf, runBackupCommand } from '../backups/command.js';

await runBackupCommand(async ([period, name]) => {
  const store = new BackupStore(backupStoreSettings('writer'));
  const result = await store.store(periodOf(period), name ?? '', process.stdin);
  process.stdout.write(`${result}\n`);
  return true;
});
