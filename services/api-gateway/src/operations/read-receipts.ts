/**
 * Which of these backups somebody outside production has verified, for the
 * scripts in `scripts/ops`. On the production host, with credentials that can
 * add backups, and read receipts and nothing else.
 *
 *   node dist/operations/read-receipts.js [--signed] <daily|weekly|monthly>/<name>…
 *
 * Writes each that has a genuine receipt and is still locked, and when that was
 * signed. It says nothing of the others: that is no error, and no proof. With
 * `--signed` it writes the receipts themselves, one line of JSON each, for a
 * command that takes nobody's word for them.
 */

import { parseBackupName } from '../backups/backup-name.js';
import { BackupRefusedError, BackupStore } from '../backups/backup-store.js';
import {
  backupStoreSettings,
  periodOf,
  receiptKeys,
  runBackupCommand,
} from '../backups/command.js';
import { openReceipt } from '../backups/receipt.js';

await runBackupCommand(async (args) => {
  const wanted = args.filter((one) => one !== '--signed');
  const settings = backupStoreSettings('writer');
  const keys = receiptKeys();
  const store = new BackupStore(settings);
  for (const one of wanted) {
    const [first, name = ''] = one.split('/');
    const period = periodOf(first);
    const sha256 = parseBackupName(name)?.sha256;
    if (sha256 === undefined) throw new BackupRefusedError('That is not the name of a backup.');
    const text = await store.receipt(period, name);
    const about = { environment: settings.environment, period, name, sha256 };
    const receipt = text === null ? null : openReceipt(text, about, keys);
    // Whoever could remove it by now may have.
    if (receipt === null || new Date(receipt.lockedUntil) <= new Date()) continue;
    const said = args.includes('--signed')
      ? JSON.stringify({ period, name, receipt: text })
      : `${one} ${receipt.verifiedAt}`;
    process.stdout.write(`${said}\n`);
  }
  return true;
});
