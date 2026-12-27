/**
 * Once for each installation, on the identity provider in use, after Witness's
 * own database was enrolled (docs/operations/IDENTITY_PROVIDER_RECOVERY.md).
 *
 *   node dist/operations/enrol-identity.js --in-use <last activity>
 *
 * With `--describe` instead it says what that is, as JSON, and changes nothing.
 */

import { describeProvider, enrolProvider } from '../identity-provider/settlement.js';
import { identitySettings, option, runOperation, withProvider } from './run-operation.js';

await runOperation(async (db, args) => {
  const config = identitySettings(db);
  const confirmed = option(args, '--in-use') ?? '';
  const found = await withProvider((provider) =>
    args.includes('--describe')
      ? describeProvider(provider, config.realm)
      : enrolProvider(db, provider, config, confirmed),
  );
  process.stdout.write(`${JSON.stringify(found)}\n`);
  return true;
});
