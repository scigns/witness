/**
 * Lets the identity provider change again after its first enrolment, once
 * somebody outside production has verified a backup of both databases from
 * after it. For scripts/ops/release-identity.sh, which gives it their signed
 * receipts, one line of JSON each, on its standard input.
 *
 *   node dist/operations/release-identity.js <receipts
 */

import { z } from 'zod';

import { BACKUP_PERIODS } from '@witness/config';

import { receiptKeys } from '../backups/command.js';
import { releaseProvider } from '../identity-provider/settlement.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { identitySettings, runOperation, withProvider } from './run-operation.js';

const lineSchema = z.object({
  period: z.enum(BACKUP_PERIODS),
  name: z.string(),
  receipt: z.string(),
});

await runOperation(async (db) => {
  const config = identitySettings(db);
  const keys = receiptKeys();
  if (keys.length === 0) {
    throw new EvidenceRefusedError(
      'WITNESS_BACKUP_VERIFIER_KEYS must be set: without it nobody’s word can be checked.',
    );
  }
  let given = '';
  for await (const chunk of process.stdin) given += String(chunk);
  let receipts;
  try {
    receipts = given
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => lineSchema.parse(JSON.parse(line)));
  } catch {
    throw new EvidenceRefusedError('That is not what read-receipts.js --signed writes.');
  }
  const released = await withProvider((provider) =>
    releaseProvider(db, provider, config, receipts, keys),
  );
  process.stdout.write(`${JSON.stringify(released)}\n`);
  return true;
});
