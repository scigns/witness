/** What the commands about backups have in common. None of them needs a database. */

import { S3ServiceException } from '@aws-sdk/client-s3';

import {
  BACKUP_PERIODS,
  readBackupStore,
  readReceiptKeys,
  readReceiptSigning,
  type BackupPeriod,
  type BackupStoreConfig,
  type BackupStoreUse,
} from '@witness/config';

import { describeFailure } from '../observability/safe-error.js';
import { BackupRefusedError } from './backup-store.js';

export async function runBackupCommand(
  command: (args: readonly string[]) => Promise<boolean>,
): Promise<void> {
  try {
    if (!(await command(process.argv.slice(2)))) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${said(error)}\n`);
    process.exitCode = 1;
  }
}

export function backupStoreSettings(use: BackupStoreUse): BackupStoreConfig {
  const profile = process.env['WITNESS_DEPLOYMENT_PROFILE'] ?? 'sovereign';
  const { config, problems } = readBackupStore(process.env, profile, use);
  if (config === null) throw new BackupRefusedError(problems.join('\n'));
  return config;
}

/** The public keys of whoever verifies. */
export function receiptKeys(): readonly string[] {
  const { keys, problems } = readReceiptKeys(process.env);
  if (problems.length > 0) throw new BackupRefusedError(problems.join('\n'));
  return keys;
}

export function receiptSigning(): {
  readonly signingKey: string;
  readonly keys: readonly string[];
} {
  const { config, problems } = readReceiptSigning(process.env);
  if (config === null) throw new BackupRefusedError(problems.join('\n'));
  return config;
}

export function periodOf(text: string | undefined): BackupPeriod {
  const found = BACKUP_PERIODS.find((period) => period === text);
  if (found === undefined) {
    throw new BackupRefusedError(`Say for how long: ${BACKUP_PERIODS.join(', ')}.`);
  }
  return found;
}

function said(error: unknown): string {
  if (error instanceof BackupRefusedError) return error.message;
  if (!(error instanceof S3ServiceException)) return describeFailure(error);
  // Its name is one of S3's own words, such as AccessDenied. Its message may hold anything.
  const name = /^[A-Za-z]{1,64}$/u.test(error.name) ? error.name : 'an error';
  return `The backup store answered ${error.$metadata.httpStatusCode ?? 'nothing'}: ${name}.`;
}
