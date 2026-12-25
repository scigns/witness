import type { ActorAttribution, ActorKind } from '@witness/contracts';

/**
 * What to say beside an actor's name so that nobody reads more certainty into
 * it than the record supports. Empty for a signed-in account.
 */
export function attributionNote(actor: { kind: ActorKind; attribution: ActorAttribution }): string {
  if (actor.kind === 'model') return ' (AI model)';
  if (actor.kind === 'system') return ' (automated)';
  if (actor.attribution === 'self_declared') return ' (name given by participant)';
  if (actor.attribution === 'unverified_history') {
    return ' (matched by name only, identity not verified)';
  }
  return '';
}
