/**
 * A person's own workspace (ADR-0036): the same kind of workspace as any
 * other, in a container only its owner can ever belong to.
 *
 * The owner can write and also review and approve their own work, because
 * nobody else is there to. They hold no administrator role: members,
 * invitations and governance settings have no meaning for one person.
 */

import type { Actor } from './actor.js';
import type { OrganisationId, UserId, WorkspaceId } from './ids.js';
import { createOrganisation, type OrganisationOutcome } from './organisation.js';
import type { WitnessRole } from './role.js';
import { createWorkspace, type WorkspaceOutcome } from './workspace.js';

export const PERSONAL_WORKSPACE_NAME = 'Personal';

/** Held together, one per scope, since a person has one role in each. */
export const PERSONAL_OWNER_ROLES = {
  organisation: 'reviewer',
  workspace: 'contributor',
} as const satisfies Record<string, WitnessRole>;

export function createPersonalWorkspace(input: {
  organisationId: OrganisationId;
  workspaceId: WorkspaceId;
  ownerId: UserId;
  owner: Actor;
  at: Date;
}): { container: OrganisationOutcome; workspace: WorkspaceOutcome } {
  return {
    container: createOrganisation({
      id: input.organisationId,
      // Organisation names are unique and may reach operator tooling, so this
      // identifies the container without naming the person.
      name: `personal:${input.ownerId}`,
      createdBy: input.owner,
      createdAt: input.at,
    }),
    workspace: createWorkspace({
      id: input.workspaceId,
      organisationId: input.organisationId,
      name: PERSONAL_WORKSPACE_NAME,
      createdBy: input.owner,
      createdAt: input.at,
    }),
  };
}
