/**
 * Before the backup that precedes the first enrolment of an identity provider:
 * from here nothing changes there, until a backup from after it was verified
 * (docs/operations/IDENTITY_PROVIDER_RECOVERY.md, "The hold").
 *
 *   node dist/operations/hold-identity.js
 *
 * With `--abandon` it lets go again, where nothing came of the release. That is
 * refused once the enrolment has begun: see release-identity.ts.
 *
 * It runs before the migration, so it asks Witness's database for nothing that
 * an earlier release may not have.
 */

import { abandonHold, holdProvider } from '../identity-provider/hold.js';
import { identitySettings, runOperation, withProvider } from './run-operation.js';

await runOperation(async (db, args) => {
  const config = identitySettings(db);
  if (args.includes('--abandon')) {
    const was = await withProvider((provider) => abandonHold(db, provider));
    process.stdout.write(`${JSON.stringify({ abandoned: was })}\n`);
    return true;
  }
  const { id, since } = await withProvider((provider) => holdProvider(db, provider, config));
  process.stdout.write(`${JSON.stringify({ hold: id, since })}\n`);
  return true;
});
