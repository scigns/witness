/**
 * A person's own profile in one workspace. Read and written only by its
 * owner here; other members see it through the workspace's people list.
 */

import { ForbiddenException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import type { UpdateWorkspaceProfileRequest, WorkspaceProfileView } from '@witness/contracts';
import {
  EMPTY_WORKSPACE_PROFILE,
  updateWorkspaceProfile,
  WORKSPACE_PROFILE_FIELDS,
  type WorkspaceProfileDetails,
} from '@witness/domain';

import type { Principal } from '../authz/authorization.port.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';

export function profileDetails(row: WorkspaceProfileDetails | null): WorkspaceProfileDetails {
  if (row === null) return EMPTY_WORKSPACE_PROFILE;
  return Object.fromEntries(
    WORKSPACE_PROFILE_FIELDS.map((field) => [field, row[field]]),
  ) as WorkspaceProfileDetails;
}

@Injectable()
export class WorkspaceProfilesService {
  constructor(private readonly prisma: PrismaService) {}

  async getOwn(workspaceId: string, principal: Principal): Promise<WorkspaceProfileView> {
    const userId = requireUserId(principal);
    const [user, row] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { displayName: true },
      }),
      this.prisma.workspaceProfile.findUnique({
        where: { workspaceId_userId: { workspaceId, userId } },
      }),
    ]);
    return { workspaceId, accountDisplayName: user.displayName, ...profileDetails(row) };
  }

  async updateOwn(
    workspaceId: string,
    request: UpdateWorkspaceProfileRequest,
    principal: Principal,
  ): Promise<WorkspaceProfileView> {
    const userId = requireUserId(principal);
    const actor = await resolveActor(this.prisma, principal);
    const key = { workspaceId_userId: { workspaceId, userId } };

    await this.prisma.$transaction(async (tx) => {
      // Written first so there is always a row to lock: two saves of
      // different fields must not drop one of them.
      const { id } = await tx.workspaceProfile.upsert({
        where: key,
        create: { id: randomUUID(), workspaceId, userId },
        update: { userId },
        select: { id: true },
      });
      const current = profileDetails(await tx.workspaceProfile.findUniqueOrThrow({ where: key }));
      const outcome = updateWorkspaceProfile(current, request, { workspaceId, userId }, actor);
      if (outcome.event === null) return;

      await tx.workspaceProfile.update({ where: { id }, data: outcome.profile });
      await appendAuditEvent(tx, 'workspace_profile', id, outcome.event, new Date());
    });

    return this.getOwn(workspaceId, principal);
  }
}

function requireUserId(principal: Principal): string {
  if (!principal.subject.startsWith('user:')) {
    throw new ForbiddenException({
      error: { code: 'ACCOUNT_REQUIRED', message: 'Sign in to have a profile here.' },
    });
  }
  return principal.subject.slice('user:'.length);
}
