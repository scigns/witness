/**
 * Keeps a workspace's knowledge still while something in it is erased.
 *
 * Knowledge names its evidence in an array, which no foreign key protects.
 * Whoever adds to it takes this lock shared and then checks again that the
 * evidence is there. An erasure takes it alone, so that what it decided to
 * erase is still all there is.
 */

import type { Prisma } from '@prisma/client';

export async function lockKnowledge(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  workspaceId: string,
  mode: 'shared' | 'alone',
): Promise<void> {
  // Absent from the in-memory doubles of unit tests, which have no concurrency.
  if (typeof tx.$executeRaw !== 'function') return;
  if (mode === 'alone') {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('knowledge'), hashtext(${workspaceId}))`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('knowledge'), hashtext(${workspaceId}))`;
  }
}
