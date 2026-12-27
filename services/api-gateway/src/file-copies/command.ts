/** What the commands about copies of files have in common: where things are, and what may be said. */

import { PrismaClient } from '@prisma/client';

import { readFileCopyStore, readFileStore, type BackupStoreUse } from '@witness/config';

import { BackupRefusedError } from '../backups/bucket.js';
import { runBackupCommand } from '../backups/command.js';
import { databaseProblems } from '../infrastructure/database-checks.js';
import { S3StorageAdapter } from '../storage/s3-storage.adapter.js';
import { FileCopyStore } from './file-copy-store.js';

const profile = () => process.env['WITNESS_DEPLOYMENT_PROFILE'] ?? 'sovereign';

/** The one the service uses. Null where files are in the database. */
export function fileStore(): S3StorageAdapter | null {
  const config = readFileStore(process.env, profile());
  return config === null ? null : new S3StorageAdapter(config);
}

export function fileCopyStore(use: BackupStoreUse): FileCopyStore {
  const { config, problems } = readFileCopyStore(process.env, profile(), use);
  if (config === null) throw new BackupRefusedError(problems.join('\n'));
  return new FileCopyStore(config);
}

/** Only on the database in use, or one that was recovered: an old copy knows of files that were erased. */
export async function runFileOperation(
  operation: (db: PrismaClient, args: readonly string[]) => Promise<boolean>,
): Promise<void> {
  await runBackupCommand(async (args) => {
    const db = new PrismaClient();
    try {
      const problems = await databaseProblems(db, {
        profile: 'deployed',
        environment: process.env['WITNESS_ENVIRONMENT_ID'] ?? null,
        maxLagMinutes: null,
      });
      if (problems.length > 0) throw new BackupRefusedError(problems.join('\n'));
      return await operation(db, args);
    } finally {
      await db.$disconnect();
    }
  });
}
