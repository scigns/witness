/**
 * Sends encrypted copies of the stored files off this host, every night, before
 * the database is backed up, which then has what opens them. For
 * `scripts/ops/copy-files.sh`, with the certificate as its standard input and
 * credentials for the copies that can only add.
 *
 *   node dist/operations/copy-files.js < certificate.pem
 */

import { text } from 'node:stream/consumers';

import { fileRecopyDays } from '@witness/config';

import { BackupRefusedError } from '../backups/bucket.js';
import { copyFiles } from '../file-copies/copy-files.js';
import { fileCopyStore, fileStore, runFileOperation } from '../file-copies/command.js';
import { readCertificate } from '../file-copies/sealed-file.js';

const SAID = {
  missing: 'it is not in the file store any more.',
  altered: 'it is not what was stored, so it was not copied. Its earlier copies are kept.',
  misnamed: 'its record names a file that is not its own.',
  failed: 'it could not be looked at or copied this time.',
} as const;

await runFileOperation(async (db) => {
  const originals = fileStore();
  if (originals === null) {
    const where = { storageKey: { not: null } };
    const elsewhere =
      (await db.evidenceAttachment.count({ where })) + (await db.resource.count({ where }));
    if (elsewhere > 0) {
      throw new BackupRefusedError(
        `${elsewhere} files are in a file store, and none is configured here.`,
      );
    }
    process.stdout.write('Every file is in the database, and is backed up with it.\n');
    return true;
  }
  const days = fileRecopyDays(process.env);
  if (days === null) {
    throw new BackupRefusedError('WITNESS_FILE_RECOPY_DAYS must be from 30 to 3650.');
  }
  const certificate = readCertificate(await text(process.stdin));
  const result = await copyFiles(db, originals, fileCopyStore('writer'), certificate, days);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  for (const { file, problem } of result.problems) {
    process.stderr.write(`${file}: ${SAID[problem]}\n`);
  }
  return result.problems.length === 0;
});
