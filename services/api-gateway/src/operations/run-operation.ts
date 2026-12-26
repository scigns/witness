/** One connection, one exit code, and no content in what is printed. */

import { PrismaClient } from '@prisma/client';

import { DatabaseNotUsableError } from '../infrastructure/database-checks.js';
import { describeFailure } from '../observability/safe-error.js';
import { EvidenceRefusedError } from './restoration.js';

export async function runOperation(
  operation: (db: PrismaClient, args: readonly string[]) => Promise<boolean>,
): Promise<void> {
  const db = new PrismaClient();
  try {
    if (!(await operation(db, process.argv.slice(2)))) process.exitCode = 1;
  } catch (error) {
    const ours = error instanceof DatabaseNotUsableError || error instanceof EvidenceRefusedError;
    process.stderr.write(`${ours ? error.message : describeFailure(error)}\n`);
    process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}
