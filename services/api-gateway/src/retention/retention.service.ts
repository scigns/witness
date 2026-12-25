/**
 * How long an institution's workspace keeps what it holds.
 *
 * Nothing here deletes. A period lists what is past it, and an administrator
 * can put an item on hold. A personal workspace is its owner's, who answers to
 * no institution's period, so it cannot be reached from here.
 */

import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';

import type { RetentionItemView, RetentionView } from '@witness/contracts';
import {
  changeRetentionPeriod,
  placeRetentionHold,
  releaseRetentionHold,
  retentionCutoff,
  type RetainedType,
} from '@witness/domain';

import type { Principal } from '../authz/authorization.port.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';

const LISTED = 200;

@Injectable()
export class RetentionService {
  constructor(private readonly prisma: PrismaService) {}

  async view(workspaceId: string): Promise<RetentionView> {
    const months = await this.periodOf(workspaceId);
    const cutoff = months === null ? null : retentionCutoff(new Date(), months);
    const held = { retentionHoldReason: { not: null } };

    const sessions = await this.prisma.coDesignSession.findMany({
      where: {
        workspaceId,
        // A session that was reopened has no closing date, and so is not due.
        OR: [held, ...(cutoff === null ? [] : [{ closedAt: { lte: cutoff } }])],
      },
      select: { id: true, title: true, closedAt: true, createdAt: true, retentionHoldReason: true },
      orderBy: [{ closedAt: 'asc' }, { id: 'asc' }],
      take: LISTED + 1,
    });
    const records = await this.prisma.record.findMany({
      where: {
        workspaceId,
        OR: [held, ...(cutoff === null ? [] : [{ capturedAt: { lte: cutoff } }])],
      },
      select: { id: true, title: true, capturedAt: true, retentionHoldReason: true },
      orderBy: [{ capturedAt: 'asc' }, { id: 'asc' }],
      take: LISTED + 1,
    });

    const items: RetentionItemView[] = [
      ...sessions.map((row) => ({
        type: 'co_design_session' as const,
        id: row.id,
        title: row.title,
        since: (row.closedAt ?? row.createdAt).toISOString(),
        holdReason: row.retentionHoldReason,
      })),
      ...records.map((row) => ({
        type: 'record' as const,
        id: row.id,
        title: row.title,
        since: row.capturedAt.toISOString(),
        holdReason: row.retentionHoldReason,
      })),
    ].sort((a, b) => a.since.localeCompare(b.since));
    const unfinished = await this.prisma.erasure.findMany({
      where: { workspaceId, completedAt: null },
      select: {
        id: true,
        itemType: true,
        confirmedAt: true,
        _count: { select: { files: { where: { removedAt: null } } } },
      },
      orderBy: { confirmedAt: 'asc' },
      take: LISTED,
    });
    return {
      months,
      items: items.slice(0, LISTED),
      more: items.length > LISTED,
      unfinished: unfinished.map((row) => ({
        id: row.id,
        type: row.itemType as RetainedType,
        confirmedAt: row.confirmedAt.toISOString(),
        filesLeft: row._count.files,
      })),
    };
  }

  async setPeriod(
    workspaceId: string,
    months: number | null,
    principal: Principal,
  ): Promise<RetentionView> {
    const current = await this.periodOf(workspaceId);
    const actor = await resolveActor(this.prisma, principal);
    const event = changeRetentionPeriod(current, months, actor);
    if (event !== null) {
      await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.workspace.updateMany({
          where: { id: workspaceId, retentionMonths: current },
          data: { retentionMonths: months },
        });
        if (count === 0) throw changedMeanwhile();
        await appendAuditEvent(tx, 'workspace', workspaceId, event, new Date());
      });
    }
    return this.view(workspaceId);
  }

  /** `reason` is `null` to release the hold. */
  async setHold(
    workspaceId: string,
    type: RetainedType,
    id: string,
    reason: string | null,
    principal: Principal,
  ): Promise<RetentionView> {
    await this.periodOf(workspaceId);
    const actor = await resolveActor(this.prisma, principal);
    const hold =
      reason === null
        ? { reason: null, event: releaseRetentionHold(type, actor) }
        : placeRetentionHold(type, reason, actor);

    await this.prisma.$transaction(async (tx) => {
      const exists =
        type === 'record'
          ? await tx.record.count({ where: { id, workspaceId } })
          : await tx.coDesignSession.count({ where: { id, workspaceId } });
      if (exists === 0) {
        throw new NotFoundException({
          error: { code: 'ITEM_NOT_FOUND', message: 'No such item in this program.' },
        });
      }
      // Never over a hold someone else has just placed for their own reason.
      const change = {
        where: { id, workspaceId, retentionHoldReason: reason === null ? { not: null } : null },
        data: { retentionHoldReason: hold.reason },
      };
      const { count } =
        type === 'record'
          ? await tx.record.updateMany(change)
          : await tx.coDesignSession.updateMany(change);
      if (count === 0) throw changedMeanwhile();
      await appendAuditEvent(tx, type, id, hold.event, new Date());
    });
    return this.view(workspaceId);
  }

  private async periodOf(workspaceId: string): Promise<number | null> {
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: workspaceId, organisation: { personalOwnerId: null } },
      select: { retentionMonths: true },
    });
    if (workspace === null) {
      throw new NotFoundException({
        error: { code: 'WORKSPACE_NOT_FOUND', message: 'No such program.' },
      });
    }
    return workspace.retentionMonths;
  }
}

function changedMeanwhile(): ConflictException {
  return new ConflictException({
    error: {
      code: 'RETENTION_CHANGED',
      message: 'Someone else has just changed this. Reload the page and try again.',
    },
  });
}
