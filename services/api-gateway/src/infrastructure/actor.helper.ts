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

import type { ActorKind, ActorView } from '@witness/contracts';
import { actorAttribution, createActor, toActorId, type Actor } from '@witness/domain';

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
    // aborting the caller's transaction. The update writes the value already
    // there because Prisma only issues an atomic ON CONFLICT for a non-empty
    // one; with `{}` it falls back to a racy read then insert.
    (await prisma.actor.upsert({
      where: { subject },
      create: { id: randomUUID(), subject, kind, displayName },
      update: { subject },
    }));

  // P4 rests on telling people from machines, so an identity can never change
  // from one to the other.
  if (row.kind !== kind) {
    throw new Error(`Actor '${subject}' is recorded as '${row.kind}', not '${kind}'.`);
  }

  return createActor({
    id: toActorId(row.id),
    kind: row.kind as Actor['kind'],
    displayName: row.displayName,
  });
}

/**
 * The principal for a model run, named exactly as the adapter reported it.
 *
 * That is a name or a configured tag, such as `ollama:qwen2.5:1.5b`, not a
 * digest of the weights: a tag can be re-pointed, so this says which model was
 * asked for and does not prove which artifact answered (TECH_DEBT.md, TD-004).
 */
export function modelPrincipal(model: string): Principal {
  return { subject: `model:${model}`, displayName: model, kind: 'model', roles: [] };
}

/** An actor for the wire, saying how far its name can be trusted. */
export function toActorView(row: {
  id: string;
  kind: string;
  displayName: string;
  subject: string | null;
}): ActorView {
  return {
    id: row.id,
    kind: row.kind as ActorKind,
    displayName: row.displayName,
    attribution: actorAttribution(row),
  };
}
