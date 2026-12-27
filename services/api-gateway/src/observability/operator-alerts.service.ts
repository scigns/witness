/**
 * Tells whoever runs Witness when it closes itself, when the security archive
 * cannot be reached and it is about to, and when nobody can sign in. Nobody else is told, and the
 * message says nothing about anybody: only which installation, and what state
 * it is in.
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

import type { WitnessConfig } from '@witness/config';

import { AccessGate } from '../infrastructure/access-gate.js';
import { IdentityProviderGate } from '../identity-provider/identity-provider-gate.js';
import { MailerService } from '../infrastructure/mailer.js';
import { SecurityJournalService } from '../security-journal/security-journal.service.js';
import { WITNESS_CONFIG } from '../tokens.js';
import { describeFailure } from './safe-error.js';

const LOOK_EVERY_MS = 30_000;
/** Shorter ones put themselves right, and nobody could have done anything. */
const UNREACHABLE_FOR_MS = 60_000;
/** While it lasts. */
const REMIND_AFTER_MS = 4 * 60 * 60_000;

export type ServiceState = 'open' | 'archive_unreachable' | 'sign_in_closed' | 'closed';

@Injectable()
export class OperatorAlertsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OperatorAlertsService.name);
  private timer: NodeJS.Timeout | null = null;
  private told: { readonly state: ServiceState; readonly at: number } = { state: 'open', at: 0 };

  constructor(
    private readonly gate: AccessGate,
    private readonly journal: SecurityJournalService,
    private readonly mailer: MailerService,
    private readonly identityProvider: IdentityProviderGate,
    @Inject(WITNESS_CONFIG)
    private readonly config: Pick<WitnessConfig, 'operatorAlertEmail' | 'securityArchive' | 'smtp'>,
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
    const to = this.config.operatorAlertEmail;
    if (to === null) return;
    const state = await this.state(now);
    const { state: before, at } = this.told;
    if (state === before && (state === 'open' || now - at < REMIND_AFTER_MS)) return;
    try {
      const environment = this.config.securityArchive?.environment ?? 'development';
      await this.mailer.sendOperatorAlert(to, { environment, state });
      this.told = { state, at: now };
    } catch (error) {
      this.logger.error(`Could not alert the operator: ${describeFailure(error)}`);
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
