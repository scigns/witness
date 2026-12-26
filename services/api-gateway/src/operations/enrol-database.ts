/**
 * Once for each installation, on the database in use, before its first release
 * with a security archive (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 *   node dist/operations/enrol-database.js --in-use <last activity>
 *
 * With `--describe` instead it says what that is, as JSON, and changes nothing.
 */

import { archiveWriter } from '../security-journal/archive.js';
import { describeForEnrolment, enrolDatabase } from './enrolment.js';
import { archiveSettings, option, runOperation } from './run-operation.js';

await runOperation(async (db, args) => {
  if (args.includes('--describe')) {
    process.stdout.write(`${JSON.stringify(await describeForEnrolment(db))}\n`);
    return true;
  }
  const settings = archiveSettings();
  const confirmed = option(args, '--in-use') ?? '';
  const enrolment = await enrolDatabase(db, archiveWriter(settings), settings, confirmed);
  process.stdout.write(`${JSON.stringify(enrolment)}\n`);
  return true;
});
