/** Sends the journal while the API runs. Without it `AccessGate` closes. */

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
import { shipSegment } from './ship.js';

/** So this is how much can be revoked and then lost with the host. */
const EVERY_MS = 1_000;

@Injectable()
export class SecurityJournalService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SecurityJournalService.name);
  private readonly archive: ArchiveWriter | null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private failing = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(WITNESS_CONFIG) private readonly config: WitnessConfig,
  ) {
    this.archive = config.securityArchive === null ? null : archiveWriter(config.securityArchive);
  }

  onApplicationBootstrap(): void {
    if (this.archive !== null) this.next(0);
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
  }

  private next(after: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.send(), after);
    this.timer.unref();
  }

  private async send(): Promise<void> {
    const { archive } = this;
    const settings = this.config.securityArchive;
    if (archive === null || settings === null) return;
    let after = EVERY_MS;
    try {
      // Often enough that two may fail before anything closes.
      const heartbeatMs = (settings.maxLagMinutes * 60_000) / 3;
      const shipped = await shipSegment(this.prisma, archive, settings, heartbeatMs);
      if (shipped === 'more') after = 0;
      if (shipped === 'superseded') after = 60_000;
      if (this.failing) this.logger.log('The security archive can be reached again.');
      this.failing = false;
    } catch (error) {
      if (!this.failing) {
        this.logger.error(`Could not send to the security archive: ${describeFailure(error)}`);
      }
      this.failing = true;
      after = 10_000;
    }
    this.next(after);
  }
}
