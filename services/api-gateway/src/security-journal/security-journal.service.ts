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

import type { WitnessConfig } from '@witness/config';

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

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

@Injectable()
export class SecurityJournalService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SecurityJournalService.name);
  private readonly archive: ArchiveWriter | null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private sending: Promise<Shipped> | null = null;
  private unreachable: Date | null = null;
  private waiting = false;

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

  /** Whether something is in force here that the archive could not be told of. */
  get hasUnconfirmed(): boolean {
    return this.waiting;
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
    this.waiting = true;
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
      // With `nothing_due` the archive was not asked, and has everything all the same.
      if (shipped === 'confirmed' || shipped === 'nothing_due') this.waiting = false;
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
      const state = await this.state().catch(() => null);
      if (state === null || state.sequence > state.archivedSequence) this.waiting = true;
      throw error;
    }
  }
}
