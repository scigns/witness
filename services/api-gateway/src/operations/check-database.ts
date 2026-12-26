/**
 * Says whether this build may serve DATABASE_URL, without starting anything.
 * Exit code 0 if it may. It does not ask the archive: the API does, as it starts.
 *
 *   node dist/operations/check-database.js [--migrations]
 *
 * `--migrations` asks only whether the migrations are this build's.
 */

import { databaseProblems } from '../infrastructure/database-checks.js';
import { runOperation } from './run-operation.js';

await runOperation(async (db, args) => {
  const problems = await databaseProblems(db, {
    // What a deployed API asks, whatever the profile is here.
    profile: args.includes('--migrations') ? 'development' : 'deployed',
    environment: process.env['WITNESS_ENVIRONMENT_ID'] ?? null,
    maxLagMinutes: null,
  });
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length === 0) process.stdout.write('This API may serve this database.\n');
  return problems.length === 0;
});
