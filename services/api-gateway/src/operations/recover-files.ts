/**
 * Compares the stored files to the database, and brings back those that are
 * gone. After recover-database.js, or when only the file store was lost
 * (docs/operations/STORED_FILE_RECOVERY.md).
 *
 *   node dist/operations/recover-files.js --check
 *   node dist/operations/recover-files.js [--replace-altered] < private-key.pem
 *
 * The first changes no file, and needs no key. The second needs the reader's
 * credentials too, and removes what a confirmed erasure was to. Both write down
 * what is wrong with which file, and what is of no record. Both fail until
 * nothing is left to do. For `scripts/ops/recover-files.sh`.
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
  const { lost, altered, unverified, erasedButRecorded, quarantined, complete } = found;
  const say = (files: readonly unknown[], what: string) => {
    if (files.length > 0) process.stderr.write(`${files.length} ${what}\n`);
  };
  say(lost, 'files are gone, with no copy that could be read.');
  say(altered, 'files are not what was stored. They are not served.');
  say(
    unverified,
    'files have no checksum to be compared to. Let copy-files.js run, and look again.',
  );
  say(erasedButRecorded, 'files were erased, and this database still has a record of them.');
  if (args.includes('--check')) say(found.erased, 'files were to be erased, and are still there.');
  say(quarantined, 'files are of no record here. They are in quarantine, and were not changed.');
  if (!complete) process.stderr.write('THE RECOVERY OF THE STORED FILES IS NOT COMPLETE.\n');
  return complete;
});
