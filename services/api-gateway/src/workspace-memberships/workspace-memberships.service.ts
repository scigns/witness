/**
 * Application layer for workspace memberships.
 *
 * "Does this user belong to this workspace" — and, because a workspace sits
 * inside exactly one organisation, that question is only answerable once this
 * layer has read the user's *organisation* membership for the workspace's
 * specific parent organisation and handed that state to the domain, which is
 * what actually enforces eligibility (`packages/domain/src/workspace-membership.ts`).
 */

import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  addWorkspaceMember,
  isMembershipUsable,
  isWorkspaceMembershipUsable,
  hasLostInstitutionalStanding,
  isInGoodStanding,
  setWorkspaceMembershipExpiry,
  toUserId,
  toWorkspaceId,
  toWorkspaceInvitationId,
  toWorkspaceMembershipId,
  transitionWorkspaceMembership,
  type Actor,
  type MembershipState,
  type WorkspaceMembership,
  type WorkspaceMembershipOutcome,
} from '@witness/domain';
import type {
  MembershipAction,
  WorkspaceMembershipView,
  WorkspaceProfileListingView,
} from '@witness/contracts';

import { reachesOrganisation } from '../infrastructure/institutional-authority.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { lockWorkspaceMembership } from '../infrastructure/membership-lock.helper.js';
import {
  MEMBERSHIP_ACTION_TO_STATE,
  permittedMembershipActionNames,
} from '../infrastructure/membership-actions.helper.js';
import type { Principal } from '../authz/authorization.port.js';

type PrismaTransaction = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

type MembershipRowWithUser = {
  affiliationType: string | null;
  id: string;
  workspaceId: string;
  userId: string;
  state: string;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  user: {
    email: string | null;
    displayName: string;
    bio: string | null;
    accountState?: string;
    workspaceProfiles?: WorkspaceProfileListingView[];
  };
};

@Injectable()
export class WorkspaceMembershipsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(workspaceId: string): Promise<WorkspaceMembershipView[]> {
    const { organisationId } = await this.requireWorkspace(workspaceId);

    const rows = await this.prisma.workspaceMembership.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
      include: { user: { select: memberUserSelect(organisationId, workspaceId) } },
      take: 200,
    });

    return rows.map((row) => toView(row, organisationStateOf(row.user)));
  }

  async add(
    workspaceId: string,
    userId: string,
    principal: Principal,
  ): Promise<WorkspaceMembershipView> {
    const workspace = await this.requireWorkspace(workspaceId);
    const user = await this.requireUser(userId);

    const existing = await this.prisma.workspaceMembership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    });

    if (existing !== null) {
      throw new ConflictException({
        error: {
          code: 'DUPLICATE_MEMBERSHIP',
          message: `User '${userId}' is already a member of workspace '${workspaceId}'.`,
        },
      });
    }

    // The eligibility check: the user's organisation membership for THIS
    // workspace's organisation specifically, never any other organisation the
    // user might belong to — that is what stops standing in Organisation A
    // being used to justify access to a workspace under Organisation B.
    const organisationMembership = await this.prisma.organisationMembership.findUnique({
      where: {
        organisationId_userId: { organisationId: workspace.organisationId, userId },
      },
      select: { state: true },
    });

    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();

    const outcome = addWorkspaceMember({
      id: toWorkspaceMembershipId(randomUUID()),
      workspaceId: toWorkspaceId(workspaceId),
      userId: toUserId(userId),
      organisationMembershipState: (organisationMembership?.state as MembershipState) ?? null,
      addedBy: actor,
      at: now,
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.workspaceMembership.create({
        data: {
          id: outcome.membership.id,
          workspaceId: outcome.membership.workspaceId,
          userId: outcome.membership.userId,
          state: outcome.membership.state,
          createdAt: outcome.membership.createdAt,
          updatedAt: outcome.membership.updatedAt,
        },
      });

      await appendAuditEvent(tx, 'workspace_membership', outcome.membership.id, outcome.event, now);
    });

    return toView(
      { ...outcome.membership, user },
      (organisationMembership?.state ?? null) as MembershipState | null,
    );
  }

  async transition(
    workspaceId: string,
    membershipId: string,
    action: MembershipAction,
    principal: Principal,
  ): Promise<WorkspaceMembershipView> {
    return this.change(workspaceId, membershipId, principal, (current, actor, now) =>
      transitionWorkspaceMembership(current, MEMBERSHIP_ACTION_TO_STATE[action.action], actor, now),
    );
  }

  /** Set, extend or clear when this membership ends. The domain refuses past dates. */
  async setExpiry(
    workspaceId: string,
    membershipId: string,
    expiresAt: Date | null,
    principal: Principal,
  ): Promise<WorkspaceMembershipView> {
    return this.change(workspaceId, membershipId, principal, (current, actor, now) =>
      setWorkspaceMembershipExpiry(current, expiresAt, actor, now),
    );
  }

  /**
   * Load one membership in this workspace, apply a domain operation, persist it
   * with its audit event. Read, decision and write share one transaction and a
   * row lock, so a concurrent change waits and then decides from the committed
   * state: nothing can write over a revocation.
   */
  private async change(
    workspaceId: string,
    membershipId: string,
    principal: Principal,
    operation: (
      current: WorkspaceMembership,
      actor: Actor,
      now: Date,
    ) => WorkspaceMembershipOutcome,
  ): Promise<WorkspaceMembershipView> {
    const { organisationId } = await this.requireWorkspace(workspaceId);
    const actor = await resolveActor(this.prisma, principal);

    return this.prisma.$transaction(async (tx) => {
      await lockWorkspaceMembership(tx, membershipId);

      const row = await tx.workspaceMembership.findUnique({
        where: { id: membershipId },
        include: { user: { select: memberUserSelect(organisationId, workspaceId) } },
      });

      if (row === null || row.workspaceId !== workspaceId) {
        throw new NotFoundException({
          error: {
            code: 'MEMBERSHIP_NOT_FOUND',
            message: `No membership '${membershipId}' in workspace '${workspaceId}'.`,
          },
        });
      }

      const current: WorkspaceMembership = {
        id: toWorkspaceMembershipId(row.id),
        workspaceId: toWorkspaceId(row.workspaceId),
        userId: toUserId(row.userId),
        state: row.state as MembershipState,
        // An external collaborator's membership (ADR-0028) goes through this
        // same transition path (e.g. an admin revoking their access) — read
        // the real row rather than assuming null, unlike the assignment
        // converters, which only ever handle internally-created rows.
        affiliationType: row.affiliationType as WorkspaceMembership['affiliationType'],
        affiliationLabel: row.affiliationLabel,
        viaInvitationId:
          row.viaInvitationId === null ? null : toWorkspaceInvitationId(row.viaInvitationId),
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };

      const now = new Date();
      const outcome = operation(current, actor, now);

      if (narrowsAccess(current, outcome.membership)) {
        await this.requireMayRestrict(tx, organisationId, row.userId, principal);
      }

      await tx.workspaceMembership.update({
        where: { id: row.id },
        data: {
          state: outcome.membership.state,
          expiresAt: outcome.membership.expiresAt,
          updatedAt: outcome.membership.updatedAt,
        },
      });

      await appendAuditEvent(tx, 'workspace_membership', outcome.membership.id, outcome.event, now);

      return toView({ ...outcome.membership, user: row.user }, organisationStateOf(row.user));
    });
  }

  /**
   * A workspace restriction overrides inherited organisation roles (ADR-0035),
   * so a workspace-level administrator, who may be an external collaborator,
   * could otherwise shut the institution's own administrators out of its
   * workspace. Only another organisation administrator may restrict one.
   */
  private async requireMayRestrict(
    tx: PrismaTransaction,
    organisationId: string,
    targetUserId: string,
    principal: Principal,
  ): Promise<void> {
    // The development header has no user behind it to look up; it is already
    // unscoped by design (see `PolicyEnforcementService`).
    if (!principal.subject.startsWith('user:')) return;
    if (!(await isOrganisationAdministrator(tx, organisationId, targetUserId))) return;

    const actingUserId = principal.subject.slice('user:'.length);
    if (
      (await isOrganisationAdministrator(tx, organisationId, actingUserId)) &&
      (await reachesOrganisation(tx, organisationId, actingUserId, principal.sessionId))
    ) {
      return;
    }

    throw new ForbiddenException({
      error: {
        code: 'ORGANISATION_ADMINISTRATOR_PROTECTED',
        message:
          "Only an organisation administrator can end or limit another organisation administrator's access to a workspace.",
      },
    });
  }

  private async requireWorkspace(
    workspaceId: string,
  ): Promise<{ id: string; organisationId: string }> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, organisationId: true },
    });

    if (workspace === null) {
      throw new NotFoundException({
        error: { code: 'WORKSPACE_NOT_FOUND', message: `No workspace with id '${workspaceId}'.` },
      });
    }

    return workspace;
  }

  private async requireUser(userId: string): Promise<{
    email: string | null;
    displayName: string;
    bio: string | null;
    accountState: string;
  }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, displayName: true, bio: true, accountState: true },
    });

    if (user === null) {
      throw new NotFoundException({
        error: { code: 'USER_NOT_FOUND', message: `No user with id '${userId}'.` },
      });
    }

    return user;
  }
}

async function isOrganisationAdministrator(
  tx: PrismaTransaction,
  organisationId: string,
  userId: string,
): Promise<boolean> {
  const where = { organisationId_userId: { organisationId, userId } };
  const [assignment, membership] = await Promise.all([
    tx.roleAssignment.findUnique({ where, select: { role: true } }),
    tx.organisationMembership.findUnique({ where, select: { state: true } }),
  ]);
  return (
    assignment?.role === 'admin' &&
    membership !== null &&
    isInGoodStanding(membership.state as MembershipState)
  );
}

/** Whether a change ends access, or brings its end date forward. */
function narrowsAccess(before: WorkspaceMembership, after: WorkspaceMembership): boolean {
  if (!isInGoodStanding(after.state)) return true;
  if (after.expiresAt === null) return false;
  return before.expiresAt === null || after.expiresAt.getTime() < before.expiresAt.getTime();
}

/** The member, with their standing and profile in this workspace only. */
function memberUserSelect(organisationId: string, workspaceId: string) {
  return {
    email: true,
    displayName: true,
    bio: true,
    accountState: true,
    organisationMemberships: { where: { organisationId }, select: { state: true } },
    // Only what the lists show. The rest stays between the person and Witness.
    workspaceProfiles: {
      where: { workspaceId },
      select: { displayName: true, title: true, department: true, affiliation: true },
    },
  } as const;
}

function organisationStateOf(user: {
  organisationMemberships: { state: string }[];
}): MembershipState | null {
  return (user.organisationMemberships[0]?.state ?? null) as MembershipState | null;
}

function toView(
  membership: MembershipRowWithUser,
  organisationState: MembershipState | null,
): WorkspaceMembershipView {
  const state = membership.state as MembershipState;
  const expiresAt = membership.expiresAt ?? null;
  const standing = {
    state,
    expiresAt,
    affiliationType: membership.affiliationType,
    organisationState,
  };
  const { accountState } = membership.user;
  const current =
    state === 'active' &&
    isWorkspaceMembershipUsable(standing, new Date()) &&
    accountState !== 'suspended' &&
    accountState !== 'deactivated';

  return {
    id: membership.id,
    workspaceId: membership.workspaceId,
    userId: membership.userId,
    userEmail: membership.user.email,
    userDisplayName: membership.user.displayName,
    userBio: membership.user.bio,
    // Kept when someone leaves, but not shown as though they were still here.
    profile: current ? (membership.user.workspaceProfiles?.[0] ?? null) : null,
    current,
    state,
    expiresAt: expiresAt?.toISOString() ?? null,
    expired: isInGoodStanding(state) && !isMembershipUsable({ state, expiresAt }, new Date()),
    organisationAccessEnded: hasLostInstitutionalStanding(standing),
    permittedActions: permittedMembershipActionNames(state),
    createdAt: membership.createdAt.toISOString(),
    updatedAt: membership.updatedAt.toISOString(),
  };
}
