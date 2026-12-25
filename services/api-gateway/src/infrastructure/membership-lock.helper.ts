/**
 * Lock one membership row for the rest of the caller's transaction.
 *
 * A membership change is read, decided by the domain, then written. Without
 * the lock, two concurrent changes both decide from the same row and the
 * later write wins, which let a stale change undo a revocation, the one
 * transition that must be terminal. Read the row *after* calling this: under
 * READ COMMITTED that read sees whatever the previous holder committed.
 *
 * Feature-detected for the same reason as the lock in `audit.helper.ts`: the
 * single-threaded in-memory doubles used by service tests have no raw SQL.
 */

import type { PrismaService } from './prisma.service.js';

type PrismaTransaction = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

export async function lockWorkspaceMembership(tx: PrismaTransaction, id: string): Promise<void> {
  if (typeof tx.$executeRaw !== 'function') return;
  await tx.$executeRaw`SELECT 1 FROM "workspace_membership" WHERE "id" = ${id}::uuid FOR UPDATE`;
}

export async function lockOrganisationMembership(tx: PrismaTransaction, id: string): Promise<void> {
  if (typeof tx.$executeRaw !== 'function') return;
  await tx.$executeRaw`SELECT 1 FROM "organisation_membership" WHERE "id" = ${id}::uuid FOR UPDATE`;
}
