/**
 * Application layer for workspaces.
 *
 * Mirrors `OrganisationsService`, with one addition: a workspace cannot be
 * created without an existing organisation, and confirming that requires a
 * database read the domain is not allowed to perform itself (ADR-0003) — so it
 * happens here, before `createWorkspace` is ever called.
 */

import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  createAuditEvent,
  createWorkspace,
  isInGoodStanding,
  isWorkspaceMembershipUsable,
  isWorkspaceAccessRestricted,
  reopenWorkspace,
  toAuditEventId,
  toOrganisationId,
  toWorkspaceId,
  transitionWorkspace,
  updateWorkspaceDetails,
  type MembershipState,
  type Workspace,
  type WorkspaceOutcome,
  type WorkspaceStatus as DomainWorkspaceStatus,
} from '@witness/domain';
import type { WorkspaceSummary, WorkspaceTransitionRequest } from '@witness/contracts';

import {
  reachesMembership,
  reachesWorkspaceMembership,
  sessionEnded,
  signInReach,
} from '../infrastructure/sign-in-reach.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import type { Principal } from '../authz/authorization.port.js';

@Injectable()
export class WorkspacesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A real, verified session only sees workspaces it can reach: a usable
   * direct workspace membership, or a *role* in the workspace's parent
   * organisation backed by a membership in good standing (exactly the cascade
   * `RoleResolutionService.tiersForWorkspace` applies). Suspended, revoked and
   * expired memberships reach nothing, even through an organisation role, and organisation membership with no
   * role grants nothing (ADR-0028), so neither may surface a workspace's name
   * or description here. The unverified `X-Witness-Dev-User` path is
   * untouched — see `OrganisationsService.list` for why.
   */
  async list(principal: Principal): Promise<WorkspaceSummary[]> {
    const reach = await this.memberReach(principal);

    const rows = await this.prisma.workspace.findMany({
      where:
        reach === null
          ? {}
          : {
              OR: [
                { id: { in: reach.workspaceIds } },
                {
                  organisationId: { in: reach.organisationIds },
                  id: { notIn: reach.restrictedWorkspaceIds },
                },
              ],
            },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    return rows.map((row) => toSummary(toDomain(row)));
  }

  /** `null` means "unscoped — return everything" (the dev-header path). */
  private async memberReach(principal: Principal): Promise<{
    workspaceIds: string[];
    restrictedWorkspaceIds: string[];
    organisationIds: string[];
  } | null> {
    if (!principal.subject.startsWith('user:')) return null;

    const userId = principal.subject.slice('user:'.length);
    const reach = await signInReach(this.prisma, userId, principal.sessionId);
    if (reach === null) throw sessionEnded();
    const [workspaceMemberships, organisationMemberships, organisationRoles] = await Promise.all([
      this.prisma.workspaceMembership.findMany({
        where: { userId },
        select: {
          workspaceId: true,
          state: true,
          expiresAt: true,
          affiliationType: true,
          identityLinkId: true,
          workspace: {
            select: { organisationId: true, organisation: { select: { personalOwnerId: true } } },
          },
        },
      }),
      this.prisma.organisationMembership.findMany({
        where: { userId },
        select: {
          organisationId: true,
          state: true,
          identityLinkId: true,
          organisation: { select: { personalOwnerId: true } },
        },
      }),
      this.prisma.roleAssignment.findMany({
        where: { userId, organisationId: { not: null } },
        select: { organisationId: true },
      }),
    ]);

    const now = new Date();
    const organisationsWithRole = new Set(organisationRoles.map((r) => r.organisationId));

    const organisationStates = new Map(
      organisationMemberships.map((m) => [m.organisationId, m.state as MembershipState]),
    );
    const inOrganisation = new Map(organisationMemberships.map((m) => [m.organisationId, m]));
    const direct = workspaceMemberships.map((m) => ({
      inReach:
        (m.workspace.organisation.personalOwnerId === null || reach.personal) &&
        reachesWorkspaceMembership(
          reach,
          m,
          inOrganisation.get(m.workspace.organisationId) ?? null,
        ),
      workspaceId: m.workspaceId,
      state: m.state as MembershipState,
      expiresAt: m.expiresAt,
      affiliationType: m.affiliationType,
      organisationState: organisationStates.get(m.workspace.organisationId) ?? null,
    }));

    return {
      workspaceIds: direct
        .filter((m) => m.inReach && isWorkspaceMembershipUsable(m, now))
        .map((m) => m.workspaceId),
      restrictedWorkspaceIds: direct
        .filter((m) => isWorkspaceAccessRestricted(m, now))
        .map((m) => m.workspaceId),
      organisationIds: organisationMemberships
        .filter(
          (m) =>
            isInGoodStanding(m.state as MembershipState) &&
            (m.organisation.personalOwnerId === null || reach.personal) &&
            reachesMembership(reach, m) &&
            organisationsWithRole.has(m.organisationId),
        )
        .map((m) => m.organisationId),
    };
  }

  async create(
    name: string,
    organisationId: string,
    principal: Principal,
    description?: string,
  ): Promise<WorkspaceSummary> {
    const organisation = await this.prisma.organisation.findUnique({
      where: { id: organisationId },
    });

    if (organisation === null) {
      throw new NotFoundException({
        error: {
          code: 'ORGANISATION_NOT_FOUND',
          message: `No organisation with id '${organisationId}'.`,
        },
      });
    }

    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();

    const outcome = createWorkspace({
      id: toWorkspaceId(randomUUID()),
      organisationId: toOrganisationId(organisationId),
      name,
      description: description ?? null,
      createdBy: actor,
      createdAt: now,
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.workspace.create({
        data: {
          id: outcome.workspace.id,
          name: outcome.workspace.name,
          description: outcome.workspace.description,
          status: outcome.workspace.status,
          version: outcome.workspace.version,
          organisationId: outcome.workspace.organisationId,
          createdAt: outcome.workspace.createdAt,
        },
      });

      const event = createAuditEvent(
        {
          id: toAuditEventId(randomUUID()),
          subjectType: 'workspace',
          subjectId: outcome.workspace.id,
          action: outcome.event.action,
          actor: outcome.event.actor,
          occurredAt: now,
          // The workspace's own chain starts here — nothing can precede the
          // event that brought the subject itself into existence.
          previousHash: null,
          metadata: { ...outcome.event.metadata },
        },
        sha256,
      );

      await tx.auditEvent.create({
        data: {
          id: event.id,
          subjectType: event.subjectType,
          subjectId: event.subjectId,
          action: event.action,
          actorId: event.actor.id,
          occurredAt: event.occurredAt,
          previousHash: event.previousHash,
          hash: event.hash,
          metadata: event.metadata,
        },
      });
    });

    return toSummary(outcome.workspace);
  }

  async updateDetails(
    workspaceId: string,
    input: { description?: string | null },
    principal: Principal,
  ): Promise<WorkspaceSummary> {
    const row = await this.prisma.workspace.findUnique({ where: { id: workspaceId } });
    if (row === null) {
      throw new NotFoundException({
        error: { code: 'WORKSPACE_NOT_FOUND', message: `No workspace with id '${workspaceId}'.` },
      });
    }

    const current = toDomain(row);
    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();
    const outcome = updateWorkspaceDetails(current, input, actor, now);

    await this.applyOutcome(workspaceId, row.version, outcome, now);

    return toSummary(outcome.workspace);
  }

  /**
   * Programme lifecycle transitions (Phase 4F, ADR-0028) — one endpoint,
   * one place the rules live, mirroring `SessionsService.transition`'s
   * shape. `reopen` requires a stated reason; every other action maps
   * directly to `transitionWorkspace`'s target status.
   */
  async transition(
    workspaceId: string,
    action: WorkspaceTransitionRequest,
    principal: Principal,
  ): Promise<WorkspaceSummary> {
    const row = await this.prisma.workspace.findUnique({ where: { id: workspaceId } });
    if (row === null) {
      throw new NotFoundException({
        error: { code: 'WORKSPACE_NOT_FOUND', message: `No workspace with id '${workspaceId}'.` },
      });
    }

    const current = toDomain(row);
    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();

    const targetByAction: Record<Exclude<typeof action.action, 'reopen'>, DomainWorkspaceStatus> = {
      recruit: 'recruiting',
      activate: 'active',
      review: 'review',
      close: 'closed',
      archive: 'archived',
    };

    const outcome =
      action.action === 'reopen'
        ? reopenWorkspace(current, actor, action.reason, now)
        : transitionWorkspace(current, actor, targetByAction[action.action], now);

    await this.applyOutcome(workspaceId, action.expectedVersion, outcome, now);

    return toSummary(outcome.workspace);
  }

  /**
   * Write a domain outcome back conditioned on the version the caller last
   * saw. `updateMany`'s `WHERE version = expected` inside the transaction
   * makes a concurrent writer's change reject the whole request rather than
   * silently overwrite it — same pattern as `SessionsService.applyOutcomes`.
   */
  private async applyOutcome(
    workspaceId: string,
    expectedVersion: number,
    outcome: WorkspaceOutcome,
    at: Date,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const result = await tx.workspace.updateMany({
        where: { id: workspaceId, version: expectedVersion },
        data: {
          description: outcome.workspace.description,
          status: outcome.workspace.status,
          version: outcome.workspace.version,
        },
      });

      if (result.count === 0) {
        throw new ConflictException({
          error: {
            code: 'STALE_VERSION',
            message:
              'This programme was changed by someone else since you last loaded it. Reload and try again.',
          },
        });
      }

      await appendAuditEvent(tx, 'workspace', workspaceId, outcome.event, at);
    });
  }
}

/** Raw `workspace` row shape needed by `toDomain` — a subset every query above selects. */
interface WorkspaceRow {
  id: string;
  organisationId: string;
  name: string;
  description: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}

function toDomain(row: WorkspaceRow): Workspace {
  return {
    id: toWorkspaceId(row.id),
    organisationId: toOrganisationId(row.organisationId),
    name: row.name,
    description: row.description,
    status: row.status as DomainWorkspaceStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: row.version,
  };
}

function toSummary(workspace: Workspace): WorkspaceSummary {
  return {
    id: workspace.id,
    name: workspace.name,
    organisationId: workspace.organisationId,
    description: workspace.description,
    status: workspace.status,
    createdAt: workspace.createdAt.toISOString(),
    updatedAt: workspace.updatedAt.toISOString(),
    version: workspace.version,
  };
}
