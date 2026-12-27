/**
 * Closes this API while its database may not be served: a restored or stale
 * copy, one from another release, or one that the security archive has not
 * vouched for lately. No request is answered then, and no background work
 * starts or writes anything (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 * Not being able to tell closes it too.
 */

import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  type NestMiddleware,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import type { WitnessConfig } from '@witness/config';

import { WITNESS_CONFIG } from '../tokens.js';
import { databaseProblems, type Deployment } from './database-checks.js';
import { PrismaService } from './prisma.service.js';

/** How long an answer may be used. What it is about takes minutes to put right. */
const FRESH_MS = 2_000;

export function deploymentOf(config: WitnessConfig): Deployment {
  return {
    profile: config.profile,
    environment: config.securityArchive?.environment ?? null,
    // One without an archive is confirmed by nothing.
    maxLagMinutes: config.securityArchive?.maxLagMinutes ?? 0,
  };
}

@Injectable()
export class AccessGate {
  private readonly logger = new Logger(AccessGate.name);
  private asked: { readonly at: number; readonly problems: Promise<readonly string[]> } | null =
    null;
  private said = '';

  constructor(
    private readonly prisma: PrismaService,
    @Inject(WITNESS_CONFIG) private readonly config: WitnessConfig,
  ) {}

  /** Empty when everything may be served. */
  async problems(): Promise<readonly string[]> {
    const now = Date.now();
    if (this.asked === null || now - this.asked.at > FRESH_MS) {
      this.asked = {
        at: now,
        problems: databaseProblems(this.prisma, deploymentOf(this.config)).catch(() => [
          'Whether this database may be served could not be checked.',
        ]),
      };
    }
    const problems = await this.asked.problems;
    const saying = problems.join(' ');
    if (saying !== this.said) {
      if (saying === '') this.logger.log('Open: this database may be served.');
      else this.logger.error(`Closed: ${saying}`);
      this.said = saying;
    }
    return problems;
  }

  async isOpen(): Promise<boolean> {
    return (await this.problems()).length === 0;
  }

  /** For work that goes on after its request, before it reads or writes. */
  async requireOpen(): Promise<void> {
    if (!(await this.isOpen())) throw new AccessClosedError();
  }
}

export class AccessClosedError extends HttpException {
  constructor() {
    super(
      {
        error: {
          code: 'ACCESS_RESTRICTED',
          message:
            'Witness is closed while its database is being checked or recovered. Nothing was changed. Try again later.',
        },
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
    this.name = 'AccessClosedError';
  }
}

/** Before anything that reads who is asking. Only `/health` and `/ready` are left out. */
@Injectable()
export class AccessGateMiddleware implements NestMiddleware {
  constructor(private readonly gate: AccessGate) {}

  async use(_request: Request, _response: Response, next: NextFunction): Promise<void> {
    await this.gate.requireOpen();
    next();
  }
}
