/** One connection, one exit code, and no content in what is printed. */

import { PrismaClient } from '@prisma/client';

import {
  readArchiveInspection,
  readSecurityArchive,
  type ArchiveInspectionConfig,
  type SecurityArchiveConfig,
} from '@witness/config';

import { DatabaseNotUsableError } from '../infrastructure/database-checks.js';
import { describeFailure } from '../observability/safe-error.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';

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

/** The settings the service has, without what a profile of its own would let it leave out. */
export function archiveSettings(): SecurityArchiveConfig {
  const profile = process.env['WITNESS_DEPLOYMENT_PROFILE'] ?? 'sovereign';
  const { config, problems } = readSecurityArchive(process.env, profile);
  if (config === null) throw new EvidenceRefusedError(problems.join('\n'));
  return config;
}

/** Those of whoever looks after the archive. */
export function inspectionSettings(): ArchiveInspectionConfig {
  const profile = process.env['WITNESS_DEPLOYMENT_PROFILE'] ?? 'sovereign';
  const { config, problems } = readArchiveInspection(process.env, profile);
  if (config === null) throw new EvidenceRefusedError(problems.join('\n'));
  return config;
}

export function quarantineDays(): number {
  const days = Number(process.env['WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS'] ?? 90);
  if (!Number.isInteger(days) || days < 1) {
    throw new EvidenceRefusedError(
      'WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS is not a number of days.',
    );
  }
  return days;
}

export function option(args: readonly string[], name: string): string | null {
  const index = args.indexOf(name);
  return index === -1 ? null : (args[index + 1] ?? '');
}
