/**
 * Compares the stored files to the database, and brings back those that are
 * gone. After recover-database.js, or when only the file store was lost
 * (docs/operations/STORED_FILE_RECOVERY.md).
 *
 *   node dist/operations/recover-files.js --check
 *   node dist/operations/recover-files.js [--replace-altered] < private-key.pem
 *
 * The first only looks, and needs no key. The second needs the reader's
 * credentials too. For `scripts/ops/recover-files.sh`.
 */

import { text } from 'node:stream/consumers';

import { fileCopyStore, fileStore, runFileOperation } from '../file-copies/command.js';
import { readPrivateKeys, recoverFiles } from '../file-copies/recover-files.js';

await runFileOperation(async (db, args) => {
  const copies = args.includes('--check')
    ? null
    : { store: fileCopyStore('reader'), privateKeys: readPrivateKeys(await text(process.stdin)) };
  const replaceAltered = args.includes('--replace-altered');
  const found = await recoverFiles(db, fileStore(), copies, { replaceAltered });
  process.stdout.write(`${JSON.stringify(found)}\n`);
  return found.lost.length === 0 && found.altered.length === 0;
});
