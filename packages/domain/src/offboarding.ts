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
  /** Suspended from the organisation, the workspace or Witness, which can be undone. */
  readonly suspended: boolean;
  /** Holds, right now, a role in the workspace concerned that may run its sessions. */
  readonly canRunSessions: boolean;
}

/**
 * Whether this person's membership of the organisation has ended or been
 * suspended. Never having had one is different, and so is an invitation not yet
 * taken up: that person's authority came from somewhere else, and is not this
 * rule's to withdraw.
 */
export function hasLeftOrganisation(state: MembershipState | null): boolean {
  return state === 'suspended' || state === 'revoked';
}

/**
 * Whether this person can answer for a session on the institution's behalf.
 * Belonging is not enough: they need authority in the session's workspace.
 */
export function isAccountableInstitutionalOwner(person: InstitutionalStanding): boolean {
  return (
    person.organisationState !== null &&
    isInGoodStanding(person.organisationState) &&
    person.accountActive &&
    !person.suspended &&
    person.canRunSessions
  );
}

/** A closed session takes no more participants; a draft or scheduled one still may. */
export function isSessionOver(status: SessionStatus): boolean {
  return status === 'closed' || status === 'archived';
}

/**
 * - `usable` - somebody answers for the link.
 * - `paused` - nobody does at present, but a suspension may be lifted. Refused, not revoked.
 * - a withdrawal reason - it is over, and is revoked for good.
 */
export type JoinLinkStanding = 'usable' | 'paused' | WithdrawalReason;

/**
 * Whether a join link keeps working. An issuer who could still issue it today
 * is enough. Otherwise the session's primary facilitator must be
 * accountable for it: "somebody at the organisation" is not a person who can
 * be asked.
 */
export function joinLinkStanding(link: {
  readonly sessionStatus: SessionStatus;
  readonly issuer: {
    readonly organisationState: MembershipState | null;
    /** Has a usable account and a current role here that may issue such a link. */
    readonly mayIssue: boolean;
  };
  readonly facilitator: InstitutionalStanding;
}): JoinLinkStanding {
  if (isSessionOver(link.sessionStatus)) return 'session_ended';
  const { issuer, facilitator } = link;
  if (!hasLeftOrganisation(issuer.organisationState) && issuer.mayIssue) return 'usable';
  if (isAccountableInstitutionalOwner(facilitator)) return 'usable';
  return issuer.organisationState === 'revoked' && !facilitator.suspended
    ? 'issuer_left_organisation'
    : 'paused';
}
