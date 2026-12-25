/**
 * What survives when someone's membership of an organisation ends.
 *
 * Authority and operational assets belong to the institution, not to the
 * person who happened to create them. Access derived from the ended membership
 * goes; a running session keeps its join link while somebody at the
 * institution still answers for it; evidence, decisions and audit history are
 * not touched at all (ADR-0035).
 */

import { isInGoodStanding, type MembershipState } from './membership.js';
import type { SessionStatus } from './co-design-session.js';

/** Recorded in the audit event of every link, invitation or token withdrawn. */
export const WITHDRAWAL_REASONS = [
  'issuer_left_organisation',
  'holder_left_organisation',
  'session_ended',
] as const;
export type WithdrawalReason = (typeof WITHDRAWAL_REASONS)[number];

export interface InstitutionalStanding {
  /** Membership of the organisation concerned, or `null` if there never was one. */
  readonly organisationState: MembershipState | null;
  /** The person has signed in, and the account is not suspended or closed. */
  readonly accountActive: boolean;
  /** Their own access to the workspace concerned was ended (ADR-0035). */
  readonly workspaceAccessEnded: boolean;
}

/**
 * Whether this person's membership of the organisation has ended or been
 * suspended. Never having had one is different: that person's authority came
 * from somewhere else, and is not this rule's to withdraw.
 */
export function hasLeftOrganisation(state: MembershipState | null): boolean {
  return state !== null && !isInGoodStanding(state);
}

/** Whether this person can answer for a session on the institution's behalf. */
export function isAccountableInstitutionalOwner(person: InstitutionalStanding): boolean {
  return (
    person.organisationState !== null &&
    isInGoodStanding(person.organisationState) &&
    person.accountActive &&
    !person.workspaceAccessEnded
  );
}

/** A closed session takes no more participants; a draft or scheduled one still may. */
export function isSessionOver(status: SessionStatus): boolean {
  return status === 'closed' || status === 'archived';
}

/**
 * Whether a join link keeps working, and if not, why.
 *
 * The person who issued it still belonging is enough. If they have left, the
 * session's primary facilitator must be accountable for it instead: "somebody
 * at the organisation" is not a person who can be asked.
 */
export function joinLinkWithdrawalReason(link: {
  readonly sessionStatus: SessionStatus;
  readonly issuerOrganisationState: MembershipState | null;
  readonly facilitator: InstitutionalStanding;
}): WithdrawalReason | null {
  if (isSessionOver(link.sessionStatus)) return 'session_ended';
  if (!hasLeftOrganisation(link.issuerOrganisationState)) return null;
  return isAccountableInstitutionalOwner(link.facilitator) ? null : 'issuer_left_organisation';
}
