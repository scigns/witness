/**
 * Tells whoever runs Witness when it closes itself, when the security archive
 * cannot be reached and it is about to, when nobody can sign in, when no backup
 * has left this host for a day or nobody outside production has verified a
 * recent one, and when not every stored file has a copy. Nobody else is told,
 * and the message says nothing about anybody: only which installation, and what
 * state it is in.
 *
 * It cannot tell that this host is gone. Whoever looks after the archive hears
 * of that, from `operations/checkpoint-archive.ts` on another machine.
 */

import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';

import type { Prisma } from '@prisma/client';

import type { WitnessConfig } from '@witness/config';

import { BACKUP_SYSTEMS } from '../backups/backup-name.js';
import { AccessGate } from '../infrastructure/access-gate.js';
import { IdentityProviderGate } from '../identity-provider/identity-provider-gate.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { MailerService } from '../infrastructure/mailer.js';
import { SecurityJournalService } from '../security-journal/security-journal.service.js';
import { WITNESS_CONFIG } from '../tokens.js';
import { describeFailure } from './safe-error.js';

const LOOK_EVERY_MS = 30_000;
/** Shorter ones put themselves right, and nobody could have done anything. */
const UNREACHABLE_FOR_MS = 60_000;
/** While it lasts. */
const REMIND_AFTER_MS = 4 * 60 * 60_000;
/** One is taken every night, and may take a while. */
const BACKUP_EVERY_MS = 26 * 60 * 60_000;
/**
 * One is verified within a day, and this host sees that when it sends the next.
 * So the newest that it knows to be verified may be from the night before last.
 */
const VERIFIED_EVERY_MS = 2 * BACKUP_EVERY_MS;

export type ServiceState = 'open' | 'archive_unreachable' | 'sign_in_closed' | 'closed';
/** Said apart from the other: neither has anything to do with whether people are served. */
export type BackupState = 'backups_current' | 'backups_overdue' | 'backups_unverified';
export type FilesState = 'files_copied' | 'files_not_copied';
export type OperatorAlert = ServiceState | BackupState | FilesState;

interface Told<State> {
  readonly state: State;
  readonly at: number;
}

@Injectable()
export class OperatorAlertsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OperatorAlertsService.name);
  private timer: NodeJS.Timeout | null = null;
  private toldOfService: Told<ServiceState> = { state: 'open', at: 0 };
  private toldOfBackups: Told<BackupState> = { state: 'backups_current', at: 0 };
  private toldOfFiles: Told<FilesState> = { state: 'files_copied', at: 0 };

  constructor(
    private readonly gate: AccessGate,
    private readonly journal: SecurityJournalService,
    private readonly mailer: MailerService,
    private readonly identityProvider: IdentityProviderGate,
    private readonly prisma: PrismaService,
    @Inject(WITNESS_CONFIG)
    private readonly config: Pick<
      WitnessConfig,
      'objectStorageEnabled' | 'operatorAlertEmail' | 'securityArchive' | 'smtp'
    >,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.operatorAlertEmail === null) return;
    const { from, user, password } = this.config.smtp;
    if (from === '' || user === '' || password === '') {
      this.logger.error('Operator alerts cannot be sent: SMTP is not configured.');
    }
    this.timer = setInterval(() => void this.look(), LOOK_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
  }

  /** Sends what is new. What could not be sent is tried again the next time. */
  async look(now = Date.now()): Promise<void> {
    if (this.config.operatorAlertEmail === null) return;
    this.toldOfService = await this.tell(await this.state(now), this.toldOfService, 'open', now);
    // Null while the database cannot say: that is what the other one is about.
    const backups = await this.backups(now);
    if (backups !== null) {
      this.toldOfBackups = await this.tell(backups, this.toldOfBackups, 'backups_current', now);
    }
    const files = await this.files(now);
    if (files !== null) {
      this.toldOfFiles = await this.tell(files, this.toldOfFiles, 'files_copied', now);
    }
  }

  /** What was told by now. */
  private async tell<State extends OperatorAlert>(
    state: State,
    told: Told<State>,
    allIsWell: State,
    now: number,
  ): Promise<Told<State>> {
    const to = this.config.operatorAlertEmail;
    if (state === told.state && (state === allIsWell || now - told.at < REMIND_AFTER_MS)) {
      return told;
    }
    try {
      const environment = this.config.securityArchive?.environment ?? 'development';
      await this.mailer.sendOperatorAlert(to ?? '', { environment, state });
      return { state, at: now };
    } catch (error) {
      this.logger.error(`Could not alert the operator: ${describeFailure(error)}`);
      return told;
    }
  }

  /** Whether each database had a backup that left this host lately, and one that was verified. */
  private async backups(now: number): Promise<BackupState | null> {
    try {
      // New, or recovered: then the first one is due a day later.
      const seal = await this.prisma.databaseSeal.findUnique({ where: { id: 1 } });
      const ofEach = async (every: number, where: Prisma.StoredBackupWhereInput) => {
        const since = new Date(now - every);
        if (seal === null || seal.sealedAt > since) return true;
        const found = await this.prisma.storedBackup.findMany({
          where: { ...where, takenAt: { gt: since } },
          distinct: ['system'],
          select: { system: true },
        });
        return found.length === BACKUP_SYSTEMS.length;
      };
      if (!(await ofEach(BACKUP_EVERY_MS, {}))) return 'backups_overdue';
      const verified = await ofEach(VERIFIED_EVERY_MS, { verifiedAt: { not: null } });
      return verified ? 'backups_current' : 'backups_unverified';
    } catch {
      return null;
    }
  }

  /** Whether every file in the file store was lately seen to be there and to have a copy. */
  private async files(now: number): Promise<FilesState | null> {
    // Otherwise they are in the database, and in its backups.
    if (!this.config.objectStorageEnabled) return 'files_copied';
    try {
      const since = new Date(now - BACKUP_EVERY_MS);
      const seal = await this.prisma.databaseSeal.findUnique({ where: { id: 1 } });
      if (seal === null || seal.sealedAt > since) return 'files_copied';
      const last = await this.prisma.fileCopyState.findUnique({ where: { id: 1 } });
      return last !== null && last.allCopiedAt > since ? 'files_copied' : 'files_not_copied';
    } catch {
      return null;
    }
  }

  private async state(now: number): Promise<ServiceState> {
    if (!(await this.gate.isOpen())) return 'closed';
    const since = this.journal.unreachableSince;
    if (since !== null && now - since.getTime() >= UNREACHABLE_FOR_MS) return 'archive_unreachable';
    const { closedSince } = this.identityProvider;
    return closedSince !== null && now - closedSince.getTime() >= UNREACHABLE_FOR_MS
      ? 'sign_in_closed'
      : 'open';
  }
}
