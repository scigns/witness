/**
 * Says whether this build may serve DATABASE_URL, as its start-up does, without
 * starting anything. Exit code 0 if it may.
 *
 *   node dist/operations/check-database.js [--deployed]
 *
 * `--deployed` asks what a deployed API asks, whatever the profile here is.
 */

import { databaseProblems } from '../infrastructure/database-checks.js';
import { runOperation } from './run-operation.js';

await runOperation(async (db, args) => {
  const profile = process.env['WITNESS_DEPLOYMENT_PROFILE'] ?? 'sovereign';
  const problems = await databaseProblems(db, args.includes('--deployed') ? 'deployed' : profile);
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length === 0) process.stdout.write('This API may serve this database.\n');
  return problems.length === 0;
});
