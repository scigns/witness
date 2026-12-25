/**
 * Membership — shared state machine for "does this user belong here".
 *
 * Organisation membership and workspace membership are structurally identical:
 * both answer belonging, not permission (`BUILD_ROADMAP.md` Milestone 1.1 is
 * explicit that role assignment is a later, separate capability). Sharing one
 * state machine here means the two aggregates cannot drift into inconsistent
 * transition rules, the same reasoning that keeps `review.ts` a single module
 * shared by every record transition.
 */

import { InvariantViolation } from './errors.js';

/**
 * `on_hold` is an organisation invitation to an account that may already be in
 * use, or whose holder signed in through another institution while nobody could
 * answer for this one. It is not good standing: it gives nothing here until it
 * has been assessed at a sign-in, or activated by an administrator.
 */
export const MEMBERSHIP_STATES = ['invited', 'on_hold', 'active', 'suspended', 'revoked'] as const;

export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

/**
 * Permitted transitions.
 *
 * `revoked` is terminal — re-admitting someone is a new membership, not a
 * reopened one, so that the audit trail never has to explain "revoked, then
 * un-revoked" as a single ambiguous state.
 */
const TRANSITIONS: Readonly<Record<MembershipState, readonly MembershipState[]>> = Object.freeze({
  invited: ['active', 'revoked'],
  on_hold: ['active', 'revoked'],
  active: ['suspended', 'revoked'],
  suspended: ['active', 'revoked'],
  revoked: [],
});

export function canTransitionMembership(from: MembershipState, to: MembershipState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertMembershipTransition(from: MembershipState, to: MembershipState): void {
  if (!canTransitionMembership(from, to)) {
    throw new InvariantViolation(
      `Cannot move a membership from '${from}' to '${to}'.`,
      'INVALID_MEMBERSHIP_TRANSITION',
    );
  }
}

export function permittedMembershipTransitions(from: MembershipState): readonly MembershipState[] {
  return TRANSITIONS[from];
}

/**
 * Whether a membership currently counts as belonging — the bar a workspace
 * membership checks against its parent organisation membership. `suspended`
 * and `revoked` do not clear it: a suspended organisation member should not be
 * newly admitted to a workspace while their standing is in question.
 */
export function isInGoodStanding(state: MembershipState): boolean {
  return state === 'invited' || state === 'active';
}

/**
 * Whether a time-limited membership may be used *right now*: in good standing
 * and not past its end date. Expiry is evaluated on every read rather than
 * written back by a scheduled job, so access ends at the stated moment even if
 * no background process is running. The end date itself is exclusive.
 */
export function isMembershipUsable(
  membership: { readonly state: MembershipState; readonly expiresAt?: Date | null | undefined },
  now: Date,
): boolean {
  if (!isInGoodStanding(membership.state)) return false;
  const expiresAt = membership.expiresAt ?? null;
  return expiresAt === null || expiresAt.getTime() > now.getTime();
}

/**
 * What decides whether a direct workspace membership still gives access.
 * `organisationState` is the holder's membership of the workspace's own
 * organisation, or `null` if they have none.
 */
export interface WorkspaceStanding {
  readonly state: MembershipState;
  readonly expiresAt: Date | null;
  /** Set only for an external collaborator (ADR-0028). */
  readonly affiliationType: string | null;
  readonly organisationState: MembershipState | null;
}

/**
 * Whether an internal workspace membership has lost the organisation
 * membership it was granted on. An internal member is in the workspace
 * *because* they belong to its organisation, so that access ends with it. An
 * external collaborator was authorised on their own invitation and is judged
 * on their own membership alone.
 */
export function hasLostInstitutionalStanding(membership: WorkspaceStanding): boolean {
  return (
    membership.affiliationType === null &&
    (membership.organisationState === null || !isInGoodStanding(membership.organisationState))
  );
}

/** Whether a direct workspace membership gives access right now. */
export function isWorkspaceMembershipUsable(membership: WorkspaceStanding, now: Date): boolean {
  return isMembershipUsable(membership, now) && !hasLostInstitutionalStanding(membership);
}

/**
 * Whether a direct workspace membership *closes* the workspace to its holder.
 *
 * The one rule for combining direct and inherited authority (ADR-0035): a
 * workspace membership that is suspended, revoked, past its end date or left
 * without the organisation membership it depended on overrides every role inherited from the parent organisation. Having no
 * direct membership (`null`) is not a restriction, which is how an
 * organisation administrator reaches a workspace they were never added to.
 *
 * There is no override. Another administrator can reinstate a suspended or
 * expired membership; `revoked` stays terminal.
 */
export function isWorkspaceAccessRestricted(
  membership: WorkspaceStanding | null,
  now: Date,
): boolean {
  return membership !== null && !isWorkspaceMembershipUsable(membership, now);
}
