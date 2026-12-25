/**
 * Actors — who did something.
 *
 * The distinction between a human and a machine actor is load-bearing, not
 * descriptive. Principle P4 states that AI extraction produces *candidates* and
 * that candidates require human confirmation before becoming institutional
 * record. That rule is only enforceable if the domain can tell the difference,
 * so `kind` is part of the type rather than a column somebody remembers to check.
 */

import { InvariantViolation } from './errors.js';
import type { ActorId } from './ids.js';

export const ACTOR_KINDS = ['human', 'model', 'system'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export interface Actor {
  readonly id: ActorId;
  /**
   * `human`  — a person, authenticated through the identity provider (ADR-0007)
   * `model`  — an inference run; `displayName` carries the model and version
   * `system` — automated platform action with no model involved (retention sweep)
   */
  readonly kind: ActorKind;
  /** Shown in provenance. For a model this MUST identify the version (P3). */
  readonly displayName: string;
}

/**
 * How far an actor's name can be relied on to say *who* acted.
 *
 * `verified_account`   — a signed-in Witness account, by its immutable id
 * `access_link`        — whoever held a participant or invitation link. The link
 *                        proves possession, not identity, so this is never
 *                        shown as an account even if the participant has one
 * `self_declared`      — the name is whatever the person typed
 * `anonymous`          — deliberately not distinguished from other participants
 * `automated`          — a model or a platform job, not a person
 * `unverified_history` — recorded when people were matched by display name, so
 *                        it may stand for anyone who had that name. This is
 *                        reported, never resolved by guessing.
 */
export const ACTOR_ATTRIBUTIONS = [
  'verified_account',
  'access_link',
  'self_declared',
  'anonymous',
  'automated',
  'unverified_history',
] as const;
export type ActorAttribution = (typeof ACTOR_ATTRIBUTIONS)[number];

export function actorAttribution(actor: {
  readonly kind: string;
  readonly subject: string | null;
}): ActorAttribution {
  if (actor.kind !== 'human') return 'automated';
  if (actor.subject === null) return 'unverified_history';
  if (actor.subject.startsWith('user:')) return 'verified_account';
  if (/^(participant_capture|invitation):/.test(actor.subject)) return 'access_link';
  if (actor.subject === 'session_join:anonymous') return 'anonymous';
  return 'self_declared';
}

export function isHuman(actor: Actor): boolean {
  return actor.kind === 'human';
}

export function createActor(input: { id: ActorId; kind: ActorKind; displayName: string }): Actor {
  const displayName = input.displayName.trim();

  if (displayName.length === 0) {
    throw new InvariantViolation(
      'An actor must have a display name — provenance that names nobody is not provenance.',
      'ACTOR_NAME_REQUIRED',
    );
  }

  // A model actor whose name does not carry a version makes every assertion it
  // produced unreproducible: "extracted by llama3.3" cannot be re-run, compared,
  // or corrected when a later version behaves differently. P3 requires the
  // named model *version*, so an unversioned model actor is rejected here rather
  // than discovered years later when someone tries to audit an extraction.
  if (input.kind === 'model' && !/[:@]|\bv?\d/.test(displayName)) {
    throw new InvariantViolation(
      `A model actor must carry its version, received '${displayName}'. ` +
        'Example: "ollama/llama3.3:70b-instruct".',
      'MODEL_VERSION_REQUIRED',
    );
  }

  return { id: input.id, kind: input.kind, displayName };
}
