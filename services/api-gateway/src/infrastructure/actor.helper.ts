/**
 * Resolve the `Actor` row for a principal — find or create.
 *
 * An actor is identified by `Principal.subject`, an immutable internal
 * reference such as `user:<uuid>`, and never by display name: names are not
 * unique, and a session participant chooses their own, so matching on one let
 * two people share an audit identity, or a pseudonym borrow a real person's.
 *
 * Rows written before `subject` existed keep it NULL and are never matched or
 * filled in. Which person each one meant cannot be proved, and audit hashes
 * cover the actor id, so history stays exactly as it was written.
 */

import { randomUUID } from 'node:crypto';

import { createActor, toActorId, type Actor } from '@witness/domain';

import type { PrismaService } from './prisma.service.js';
import type { Principal } from '../authz/authorization.port.js';

export async function resolveActor(
  prisma: Pick<PrismaService, 'actor'>,
  principal: Omit<Principal, 'roles'> & Partial<Pick<Principal, 'roles'>>,
): Promise<Actor> {
  const { subject, displayName, kind } = principal;

  const row =
    (await prisma.actor.findUnique({ where: { subject } })) ??
    // An upsert on the unique column rather than a create: a concurrent first
    // action by the same person then lands on one row instead of failing, or
    // aborting the caller's transaction.
    (await prisma.actor.upsert({
      where: { subject },
      create: { id: randomUUID(), subject, kind, displayName },
      update: {},
    }));

  return createActor({
    id: toActorId(row.id),
    kind: row.kind as Actor['kind'],
    displayName: row.displayName,
  });
}
