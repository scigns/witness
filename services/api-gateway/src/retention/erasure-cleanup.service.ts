/**
 * Removes the copies of erased items that are not in the database.
 *
 * An erasure is recorded in the transaction that carries it out, with every
 * file it leaves behind. This works through that record: it deletes a file,
 * checks that it is gone, and notes it, so a crash or a failure at any point
 * loses nothing and doing it twice does no harm. The erasure is complete only
 * when every file is gone and the graph's worker has cleared its copy.
 *
 * After a restoration it does the same for files of erasures that this database
 * knows only from the security journal.
 */

import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';

import { completeErasure, nextCleanupAttempt } from '@witness/domain';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { AccessGate } from '../infrastructure/access-gate.js';
import { KnowledgeGraphQueryService } from '../knowledge/knowledge-graph-query.service.js';
import { describeFailure } from '../observability/safe-error.js';
import { StoragePort } from '../storage/storage.port.js';

const EVERY_MS = 60_000;
const AT_ONCE = 20;
/** How long one attempt has before another may start, here or in another process. */
const LEASE_MS = 10 * 60_000;

@Injectable()
export class ErasureCleanupService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ErasureCleanupService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(StoragePort) private readonly storage: StoragePort | null,
    private readonly graph: KnowledgeGraphQueryService,
    private readonly gate: AccessGate,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.runDue(), EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
  }

  async runDue(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (!(await this.gate.isOpen())) return;
      const due = await this.prisma.erasure.findMany({
        where: { completedAt: null, nextAttemptAt: { lte: new Date() } },
        orderBy: { nextAttemptAt: 'asc' },
        take: AT_ONCE,
        select: { id: true },
      });
      for (const { id } of due) await this.attempt(id);
      await this.removeOthers();
    } catch (error) {
      this.logger.error(`Could not look for unfinished deletions: ${describeFailure(error)}`);
    } finally {
      this.running = false;
    }
  }

  /** Never throws: whatever is left is tried again later. */
  async attempt(erasureId: string): Promise<void> {
    try {
      // It deletes files, which no later recovery could bring back.
      if (!(await this.gate.isOpen())) return;
      const now = new Date();
      const { count } = await this.prisma.erasure.updateMany({
        where: { id: erasureId, completedAt: null, nextAttemptAt: { lte: now } },
        data: { nextAttemptAt: new Date(now.getTime() + LEASE_MS) },
      });
      if (count === 0) return;

      const filesLeft = await this.removeFiles(erasureId);
      const graph = await this.graphState(erasureId);
      if (filesLeft === 0 && graph !== 'waiting') await this.complete(erasureId, graph);
      else await this.tryLater(erasureId, filesLeft > 0);
    } catch (error) {
      // The lease runs out, and it is picked up again.
      this.logger.error(`Deletion ${erasureId} is not finished: ${describeFailure(error)}`);
    }
  }

  private async removeFiles(erasureId: string): Promise<number> {
    const files = await this.prisma.erasureFile.findMany({ where: { erasureId, removedAt: null } });
    let left = 0;
    for (const { id, storageKey } of files) {
      try {
        if (this.storage === null) throw new Error('File storage is not configured.');
        // Deleting a file that is already gone succeeds.
        await this.storage.delete(storageKey);
        if ((await this.storage.head(storageKey)) !== null) {
          throw new Error('The file is still there after it was deleted.');
        }
        await this.prisma.erasureFile.update({ where: { id }, data: { removedAt: new Date() } });
      } catch (error) {
        left += 1;
        this.logger.warn(`Deletion ${erasureId} left file ${id}: ${describeFailure(error)}`);
      }
    }
    return left;
  }

  /** What was erased after the backup that this database was restored from. */
  private async removeOthers(): Promise<void> {
    const { storage } = this;
    if (storage === null) return;
    const files = await this.prisma.erasedFile.findMany({
      where: { removedAt: null },
      orderBy: { storageKey: 'asc' },
      take: AT_ONCE,
    });
    for (const { storageKey, erasureId } of files) {
      const where = { storageKey };
      const recorded =
        (await this.prisma.evidenceAttachment.count({ where })) +
        (await this.prisma.resource.count({ where }));
      try {
        // It was erased, and then its record would have been too. For a person to look at.
        if (recorded > 0) throw new Error('A record still has this file.');
        await storage.delete(storageKey);
        if ((await storage.head(storageKey)) !== null) {
          throw new Error('The file is still there after it was deleted.');
        }
        await this.prisma.erasedFile.update({ where, data: { removedAt: new Date() } });
      } catch (error) {
        this.logger.warn(`Deletion ${erasureId} left a file: ${describeFailure(error)}`);
      }
    }
  }

  private async graphState(
    erasureId: string,
  ): Promise<'waiting' | 'cleared' | 'nothing_to_clear' | 'not_in_use'> {
    const { graphEventId } = await this.prisma.erasure.findUniqueOrThrow({
      where: { id: erasureId },
      select: { graphEventId: true },
    });
    if (graphEventId === null) return 'nothing_to_clear';
    const told = await this.prisma.outbox.findUnique({ where: { eventId: graphEventId } });
    if (told?.status === 'dispatched') return 'cleared';
    return this.graph.isConfigured() ? 'waiting' : 'not_in_use';
  }

  private async complete(
    erasureId: string,
    graph: 'cleared' | 'nothing_to_clear' | 'not_in_use',
  ): Promise<void> {
    const actor = await resolveActor(this.prisma, {
      subject: 'system:erasure-cleanup',
      displayName: 'Deletion clean-up',
      kind: 'system',
    });
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.erasure.updateMany({
        where: { id: erasureId, completedAt: null },
        data: { completedAt: now },
      });
      if (count === 0) return;
      const { workspaceId, _count } = await tx.erasure.findUniqueOrThrow({
        where: { id: erasureId },
        select: { workspaceId: true, _count: { select: { files: true } } },
      });
      const event = completeErasure({ workspaceId, files: _count.files, graph }, actor);
      await appendAuditEvent(tx, 'erasure', erasureId, event, now);
    });
  }

  /** Waiting for the graph's worker is not a failure, so it is asked again soon. */
  private async tryLater(erasureId: string, failed: boolean): Promise<void> {
    const { attempts } = await this.prisma.erasure.findUniqueOrThrow({
      where: { id: erasureId },
      select: { attempts: true },
    });
    await this.prisma.erasure.update({
      where: { id: erasureId },
      data: {
        ...(failed ? { attempts: { increment: 1 } } : {}),
        nextAttemptAt: nextCleanupAttempt(new Date(), failed ? attempts : 0),
      },
    });
  }
}
