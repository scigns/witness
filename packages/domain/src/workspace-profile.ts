/**
 * Workspace profile — how one person is represented in one workspace.
 *
 * It describes; it never identifies or authorises. The account and its audit
 * actor stay the same everywhere, roles come only from `RoleAssignment`, and
 * a contextual name is always shown with the account name beside it, so a
 * different name in each workspace cannot become impersonation.
 *
 * Nothing is copied between workspaces: an employer does not see what someone
 * wrote about themselves elsewhere.
 */

import type { Actor } from './actor.js';
import type { PendingAuditEvent } from './audit.js';
import { InvariantViolation } from './errors.js';

/** Every field is optional and self-described, with its longest permitted length. */
export const WORKSPACE_PROFILE_LIMITS = Object.freeze({
  displayName: 200,
  title: 200,
  department: 200,
  affiliation: 300,
  responsibility: 1000,
  qualifications: 1000,
  contact: 320,
});

export type WorkspaceProfileField = keyof typeof WORKSPACE_PROFILE_LIMITS;
export type WorkspaceProfileDetails = Readonly<Record<WorkspaceProfileField, string | null>>;

export const WORKSPACE_PROFILE_FIELDS = Object.freeze(
  Object.keys(WORKSPACE_PROFILE_LIMITS) as WorkspaceProfileField[],
);

export const EMPTY_WORKSPACE_PROFILE: WorkspaceProfileDetails = Object.freeze({
  displayName: null,
  title: null,
  department: null,
  affiliation: null,
  responsibility: null,
  qualifications: null,
  contact: null,
});

/**
 * Apply a person's change to their own profile. Omitted fields are left alone
 * and blank ones cleared. The event names which fields changed and not what
 * they said: the audit trail is permanent, and this is personal information
 * its owner may later remove.
 */
export function updateWorkspaceProfile(
  current: WorkspaceProfileDetails,
  change: Partial<Record<WorkspaceProfileField, string | null | undefined>>,
  scope: { readonly workspaceId: string; readonly userId: string },
  actor: Actor,
): { readonly profile: WorkspaceProfileDetails; readonly event: PendingAuditEvent | null } {
  const next: Record<WorkspaceProfileField, string | null> = { ...current };

  for (const field of WORKSPACE_PROFILE_FIELDS) {
    const value = change[field];
    if (value === undefined) continue;
    const trimmed = value?.trim() ?? '';
    if (trimmed.length > WORKSPACE_PROFILE_LIMITS[field]) {
      throw new InvariantViolation(
        `'${field}' must be ${WORKSPACE_PROFILE_LIMITS[field]} characters or fewer.`,
        'PROFILE_FIELD_TOO_LONG',
      );
    }
    next[field] = trimmed === '' ? null : trimmed;
  }

  const changed = WORKSPACE_PROFILE_FIELDS.filter((field) => next[field] !== current[field]);
  return {
    profile: next,
    event:
      changed.length === 0
        ? null
        : {
            action: 'workspace_profile.updated',
            actor,
            metadata: { ...scope, fields: changed.join(',') },
          },
  };
}
