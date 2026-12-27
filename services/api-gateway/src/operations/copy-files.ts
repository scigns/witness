/**
 * Sends encrypted copies of the stored files off this host, every night, before
 * the database is backed up, which then has what opens them. It also reads some of
 * the files that have a copy to their end again, so that each is compared to what
 * was stored within WITNESS_FILE_VERIFY_DAYS. For
 * `scripts/ops/copy-files.sh`, with the certificate as its standard input and
 * credentials for the copies that can only add.
 *
 *   node dist/operations/copy-files.js < certificate.pem
 */

import { text } from 'node:stream/consumers';

import { fileRecopyDays, fileVerification } from '@witness/config';

import { BackupRefusedError } from '../backups/bucket.js';
import { checkFilesInDatabase, copyFiles } from '../file-copies/copy-files.js';
import { fileCopyStore, fileStore, runFileOperation } from '../file-copies/command.js';
import { readCertificate } from '../file-copies/sealed-file.js';

const SAID = {
  missing: 'it is not there any more.',
  altered: 'it is not what was stored, so it was not copied. Its earlier copies are kept.',
  misnamed: 'its record names a file that is not its own.',
  failed: 'it could not be looked at or copied this time.',
} as const;

await runFileOperation(async (db) => {
  const verification = fileVerification(process.env);
  if (verification === null) {
    throw new BackupRefusedError(
      'WITNESS_FILE_VERIFY_DAYS must be from 1 to 180, and WITNESS_FILE_VERIFY_LIMIT_MB a number of megabytes.',
    );
  }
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
    const problems = await checkFilesInDatabase(db, verification.days);
    for (const { file, problem } of problems) process.stderr.write(`${file}: ${SAID[problem]}\n`);
    if (problems.length > 0) return false;
    process.stdout.write('Every file is in the database, and is backed up with it.\n');
    return true;
  }
  const days = fileRecopyDays(process.env);
  if (days === null) {
    throw new BackupRefusedError('WITNESS_FILE_RECOPY_DAYS must be from 30 to 3650.');
  }
  const certificate = readCertificate(await text(process.stdin));
  const result = await copyFiles(db, originals, fileCopyStore('writer'), certificate, {
    ...{ recopyDays: days, verifyDays: verification.days, verifyBytes: verification.limitBytes },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  for (const { file, problem } of result.problems) {
    process.stderr.write(`${file}: ${SAID[problem]}\n`);
  }
  if (result.overdue > 0) {
    process.stderr.write(
      `${result.overdue} files were not compared to what was stored for more than a week after ` +
        'they were due. WITNESS_FILE_VERIFY_LIMIT_MB is too low for all that there is.\n',
    );
  }
  return result.problems.length === 0 && result.overdue === 0;
});
