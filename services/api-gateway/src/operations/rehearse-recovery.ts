/**
 * For `scripts/pilot/deploy.sh`, on the copy it makes of a backup.
 *
 *   node dist/operations/rehearse-recovery.js
 */

import { rehearseRecovery } from './rehearsal.js';
import { quarantineDays, runOperation } from './run-operation.js';

await runOperation(async (db) => {
  process.stdout.write(`${JSON.stringify(await rehearseRecovery(db, quarantineDays()))}\n`);
  return true;
});
