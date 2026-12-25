/** Whose workspace a retention period or a deletion is for. */

import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/**
 * An institution's workspace by its id, or a person's own by its owner. An id
 * never reaches a personal workspace, so no administrator does (ADR-0036).
 */
export type Place = string | { readonly ownerId: string };

export interface FoundPlace {
  readonly id: string;
  readonly organisationId: string;
  readonly retentionMonths: number | null;
}

export async function findPlace(
  db: Pick<Prisma.TransactionClient, 'workspace'>,
  place: Place,
): Promise<FoundPlace> {
  const workspace = await db.workspace.findFirst({
    where:
      typeof place === 'string'
        ? { id: place, organisation: { personalOwnerId: null } }
        : { organisation: { personalOwnerId: place.ownerId } },
    select: { id: true, organisationId: true, retentionMonths: true },
  });
  if (workspace === null) {
    throw new NotFoundException({
      error: { code: 'WORKSPACE_NOT_FOUND', message: 'No such workspace.' },
    });
  }
  return workspace;
}
