/**
 * After restoring a backup into DATABASE_URL and migrating it. The API does not
 * start on it before this has run (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 *   node dist/operations/settle-restored-database.js < revocations.json
 *   node dist/operations/settle-restored-database.js --unknown-since <time>
 *
 * The second is for when no record exists. Run it with `?` to be told the time.
 */

import { readFileSync } from 'node:fs';

import {
  EvidenceRefusedError,
  parseRevocationRecord,
  settleRestoredDatabase,
  type Evidence,
} from './restoration.js';
import { runOperation } from './run-operation.js';

await runOperation(async (db, args) => {
  const index = args.indexOf('--unknown-since');
  let evidence: Evidence;
  try {
    evidence =
      index === -1
        ? parseRevocationRecord(readFileSync(0, 'utf8'))
        : { unknownSince: args[index + 1] ?? '' };
  } catch {
    // Its own error could quote what it was given.
    throw new EvidenceRefusedError('Standard input is not a record of revocations.');
  }
  const days = Number(process.env['WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS'] ?? 90);
  if (!Number.isInteger(days) || days < 1) {
    throw new EvidenceRefusedError(
      'WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS is not a number of days.',
    );
  }
  process.stdout.write(`${JSON.stringify(await settleRestoredDatabase(db, evidence, days))}\n`);
  return true;
});
