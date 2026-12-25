/**
 * What an audit event may show, given what the item it is about withholds.
 *
 * The stored event is never changed, and its hash covers all of it. This is
 * the projection for anyone reading or exporting it.
 */

import type { AuditAction } from '@witness/domain';

/** Withheld from everyone who may not manage the item's restricted details. */
const LINKS_AN_ACCOUNT: AuditAction = 'session_participant.linked_user_changed';
const WITHDRAWALS: ReadonlySet<string> = new Set<AuditAction>([
  'evidence.withdrawn',
  'session_participant.withdrawn',
  'participant_consent_record.withdrawn',
]);

export function visibleDetail(
  event: { readonly action: string; readonly metadata: unknown },
  mayManageRestricted = false,
): Record<string, string> {
  // Never shown: evidence says which participant gave it only while it is
  // attributed, and its history cannot tell whether it still is.
  const { sourceParticipantId: _participant, ...detail } = (event.metadata ?? {}) as Record<
    string,
    string
  >;
  if (mayManageRestricted) return detail;

  if (event.action === LINKS_AN_ACCOUNT) return {};
  delete detail['consentBasis'];
  if (WITHDRAWALS.has(event.action)) delete detail['reason'];
  return detail;
}
