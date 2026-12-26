/**
 * Writes what has been revoked in DATABASE_URL to standard output, as ids and
 * hashes. Run it often, and keep the result away from the database: after a
 * loss it is the only thing that knows (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 *   node dist/operations/record-revocations.js > revocations.json
 */

import { recordRevocations } from './restoration.js';
import { runOperation } from './run-operation.js';

await runOperation(async (db) => {
  process.stdout.write(`${JSON.stringify(await recordRevocations(db))}\n`);
  return true;
});
