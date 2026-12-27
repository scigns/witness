/**
 * Sends the journal while the API runs, and says what the archive has of it.
 * Without it `AccessGate` closes.
 *
 * A change that takes access, consent or content away is in force here once it
 * is committed, and is lost if this host is lost before the archive has it. So
 * there are two things to say of one, and `ConfirmedChangesInterceptor` tells
 * nobody that it is done before the second of them is true.
 */

import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import type { WitnessConfig } from '@witness/config';

import { sha256 } from '../infrastructure/hashing.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { describeFailure } from '../observability/safe-error.js';
import { WITNESS_CONFIG } from '../tokens.js';
import type { ArchiveWriter } from './archive.port.js';
import { archiveWriter } from './archive.js';
import { shipSegment, type Shipped } from './ship.js';

/** How often to look for changes that nobody is waiting for, such as the clean-up's. */
const EVERY_MS = 1_000;
/** How long somebody waits to hear that a change is in the archive too. */
const CONFIRM_WITHIN_MS = 8_000;
const AGAIN_AFTER_MS = 500;
/** After this long it is not on its way, it is held up. */
const OVERDUE_MS = 5_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** One request that may change something, from just before it does. */
export interface StartedRequest {
  readonly id: string;
  readonly request: string;
  readonly from: bigint;
}

@Injectable()
export class SecurityJournalService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SecurityJournalService.name);
  private readonly archive: ArchiveWriter | null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private sending: Promise<Shipped> | null = null;
  private unreachable: Date | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(WITNESS_CONFIG) private readonly config: WitnessConfig,
  ) {
    this.archive = config.securityArchive === null ? null : archiveWriter(config.securityArchive);
  }

  /** Since when nothing can be sent, or null while it can. */
  get unreachableSince(): Date | null {
    return this.unreachable;
  }

  onApplicationBootstrap(): void {
    if (this.archive !== null) this.next(0);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
  }

  /** How far the journal has got, or null where there is no archive to compare with. */
  async position(): Promise<bigint | null> {
    if (this.archive === null) return null;
    return (await this.state()).sequence;
  }

  /**
   * Whether something has been in force here for a while that the archive does
   * not have. Every instance says the same of it, as does one just started.
   */
  async hasUnconfirmed(): Promise<boolean> {
    if (this.archive === null) return false;
    const [{ overdue }] = await this.prisma.$queryRaw<[{ overdue: boolean }]>`
      SELECT coalesce("unconfirmed_since" < clock_timestamp() - ${OVERDUE_MS} * interval '1 millisecond',
                      false) AS "overdue"
      FROM "security_journal_state" WHERE "id" = 1`;
    return overdue;
  }

  /**
   * Writes down that this is about to be done, before it is: if this instance
   * is lost in the middle, another one that is asked for it again knows.
   */
  async begin(what: string): Promise<StartedRequest | null> {
    if (this.archive === null) return null;
    const [id, request] = [randomUUID(), sha256(what)];
    const [{ from }] = await this.prisma.$queryRaw<[{ from: bigint }]>`
      INSERT INTO "unconfirmed_request" ("id", "request", "from_sequence")
      SELECT ${id}::uuid, ${request}, "sequence" FROM "security_journal_state" WHERE "id" = 1
      RETURNING "from_sequence" AS "from"`;
    return { id, request, from };
  }

  /** What the archive has to have before this may be answered, if anything. */
  async end({ id, request, from }: StartedRequest): Promise<{
    /** The journal moved while it was done. */
    readonly own: bigint | null;
    /** Somebody asked for the same before, here or elsewhere, and was not told that it is final. */
    readonly earlier: bigint | null;
  }> {
    const [{ now, earlier }] = await this.prisma.$queryRaw<
      [{ now: bigint; earlier: bigint | null }]
    >`
      SELECT state."sequence" AS "now", (
        SELECT max(coalesce(other."to_sequence", state."sequence")) FROM "unconfirmed_request" AS other
        WHERE other."request" = ${request} AND other."id" <> ${id}::uuid
          AND other."from_sequence" < state."sequence"
          AND coalesce(other."to_sequence", state."sequence") > state."archived_sequence"
      ) AS "earlier"
      FROM "security_journal_state" AS state WHERE state."id" = 1`;
    if (now === from) {
      await this.prisma.unconfirmedRequest.deleteMany({ where: { id } });
      return { own: null, earlier };
    }
    await this.prisma.unconfirmedRequest.upsert({
      where: { id },
      create: { id, request, fromSequence: from, toSequence: now },
      update: { toSequence: now },
    });
    return { own: now, earlier };
  }

  /**
   * Whether the archive has everything up to `sequence`, sent now if it has
   * not. False is also the answer when it cannot be told.
   */
  async confirm(sequence: bigint): Promise<boolean> {
    if (this.archive === null) return true;
    const until = Date.now() + CONFIRM_WITHIN_MS;
    try {
      while (Date.now() < until) {
        const { archivedSequence, supersededAt } = await this.state();
        if (supersededAt !== null) break;
        if (archivedSequence >= sequence) return true;
        const sent = await Promise.race([
          this.send().then(
            () => true,
            () => false,
          ),
          pause(until - Date.now()),
        ]);
        if (sent === false) await pause(AGAIN_AFTER_MS);
      }
    } catch (error) {
      this.logger.error(`Could not tell what the archive has: ${describeFailure(error)}`);
    }
    return false;
  }

  private state() {
    return this.prisma.securityJournalState.findUniqueOrThrow({
      where: { id: 1 },
      select: { sequence: true, archivedSequence: true, supersededAt: true },
    });
  }

  private next(after: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.keepSending(), after);
    this.timer.unref();
  }

  private async keepSending(): Promise<void> {
    let after = EVERY_MS;
    try {
      const shipped = await this.send();
      if (shipped === 'more') after = 0;
      if (shipped === 'superseded') after = 60_000;
    } catch {
      after = 10_000;
    }
    this.next(after);
  }

  /** One segment, or the one that is on its way already. */
  private send(): Promise<Shipped> {
    this.sending ??= this.sendOne().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }

  private async sendOne(): Promise<Shipped> {
    const settings = this.config.securityArchive!;
    // Often enough that two may fail before anything closes.
    const heartbeatMs = (settings.maxLagMinutes * 60_000) / 3;
    try {
      const shipped = await shipSegment(this.prisma, this.archive!, settings, heartbeatMs);
      if (shipped !== 'nothing_due') {
        if (this.unreachable !== null) {
          this.logger.log('The security archive can be reached again.');
        }
        this.unreachable = null;
      }
      return shipped;
    } catch (error) {
      if (this.unreachable === null) {
        this.logger.error(`Could not send to the security archive: ${describeFailure(error)}`);
      }
      this.unreachable ??= new Date();
      throw error;
    }
  }
}
