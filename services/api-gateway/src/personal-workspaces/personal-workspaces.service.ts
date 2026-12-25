/**
 * Application layer for a person's own workspace (ADR-0036). There is no
 * caller-supplied owner anywhere: it is always the signed-in account.
 */

import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  createPersonalWorkspace,
  FREE_PLAN_ID,
  PERSONAL_OWNER_ROLES,
  toOrganisationId,
  toUserId,
  toWorkspaceId,
} from '@witness/domain';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';

@Injectable()
export class PersonalWorkspacesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Create it once. Asking again, or twice at the same moment, changes nothing. */
  async ensure(owner: { readonly id: string; readonly displayName: string }): Promise<void> {
    const actor = await resolveActor(this.prisma, {
      subject: `user:${owner.id}`,
      displayName: owner.displayName,
      kind: 'human',
    });
    const now = new Date();
    const { container, workspace } = createPersonalWorkspace({
      organisationId: toOrganisationId(randomUUID()),
      workspaceId: toWorkspaceId(randomUUID()),
      ownerId: toUserId(owner.id),
      owner: actor,
      at: now,
    });
    const organisationId = container.organisation.id;
    const workspaceId = workspace.workspace.id;

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('personal_workspace'), hashtext(${owner.id}))`;
      const existing = await tx.organisation.findUnique({
        where: { personalOwnerId: owner.id },
        select: { id: true },
      });
      if (existing !== null) return;

      await tx.organisation.create({
        data: {
          id: organisationId,
          name: container.organisation.name,
          profile: container.organisation.profile,
          personalOwnerId: owner.id,
          createdAt: now,
        },
      });
      // Storage limits are read from a subscription, here as everywhere.
      const billingAccountId = randomUUID();
      await tx.billingAccount.create({
        data: { id: billingAccountId, organisationId, currency: 'AUD' },
      });
      await tx.subscription.create({
        data: {
          id: randomUUID(),
          organisationId,
          billingAccountId,
          planId: FREE_PLAN_ID,
          status: 'FREE',
          currentPeriodStart: now,
        },
      });
      await tx.workspace.create({
        data: {
          id: workspaceId,
          organisationId,
          name: workspace.workspace.name,
          status: workspace.workspace.status,
          version: workspace.workspace.version,
          createdAt: now,
        },
      });

      const member = { userId: owner.id, state: 'active' };
      await tx.organisationMembership.create({
        data: { ...member, id: randomUUID(), organisationId },
      });
      await tx.workspaceMembership.create({ data: { ...member, id: randomUUID(), workspaceId } });
      await tx.roleAssignment.create({
        data: {
          id: randomUUID(),
          scopeType: 'organisation',
          organisationId,
          userId: owner.id,
          role: PERSONAL_OWNER_ROLES.organisation,
        },
      });
      await tx.roleAssignment.create({
        data: {
          id: randomUUID(),
          scopeType: 'workspace',
          workspaceId,
          userId: owner.id,
          role: PERSONAL_OWNER_ROLES.workspace,
        },
      });

      await appendAuditEvent(tx, 'organisation', organisationId, container.event, now);
      await appendAuditEvent(tx, 'workspace', workspaceId, workspace.event, now);
    });
  }
}
