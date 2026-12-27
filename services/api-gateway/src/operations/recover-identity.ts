/**
 * After either database was restored: Keycloak's, or Witness's own, which has to
 * be recovered first. Keycloak is stopped, and nobody signs in before this has
 * run (docs/operations/IDENTITY_PROVIDER_RECOVERY.md).
 *
 *   node dist/operations/recover-identity.js
 */

import { recoverProvider } from '../identity-provider/settlement.js';
import { identitySettings, runOperation, withProvider } from './run-operation.js';

await runOperation(async (db) => {
  const config = identitySettings(db);
  const settled = await withProvider((provider) => recoverProvider(db, provider, config));
  process.stdout.write(`${JSON.stringify(settled)}\n`);
  return true;
});
