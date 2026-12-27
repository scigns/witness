/**
 * Lets nobody sign in unless the identity provider's database is the one that
 * Witness relies on.
 *
 * An old copy of it has passwords that were replaced, sessions that ended and
 * identities that were disabled, and issues tokens that are in perfect order. So
 * every sign-in asks the provider's database itself, as it is about to be
 * believed: whether that is the current copy, and whether the sign-in took place
 * there. Not being able to tell is a no (docs/operations/IDENTITY_PROVIDER_RECOVERY.md).
 *
 * Who is signed in already stays so: they were let in while it was right.
 */

import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { PrismaClient, type Prisma } from '@prisma/client';

import type { WitnessConfig } from '@witness/config';

import { AccessGate } from '../infrastructure/access-gate.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { describeFailure } from '../observability/safe-error.js';
import { WITNESS_CONFIG } from '../tokens.js';

/** How often to look while nobody signs in, and to fetch what changed there. */
const EVERY_MS = 5_000;
const WITHIN = { timeout: 8_000, maxWait: 4_000 } as const;

const PROBLEMS = {
  not_enrolled: 'The identity provider was never enrolled.',
  not_reconciled: 'The identity provider was not reconciled since a recovery.',
  not_settled: 'The identity provider’s database was restored, and is not reconciled.',
  elsewhere: 'The identity provider’s database belongs to another installation.',
  older: 'The identity provider’s database was put back to an earlier state.',
  newer: 'The identity provider’s database is ahead of this one.',
  unknown: 'Whether the identity provider can be relied on could not be checked.',
} as const;
export type IdentityProviderProblem = keyof typeof PROBLEMS;

interface Change {
  readonly sequence: bigint;
  readonly id: string;
  readonly enabled: boolean;
  readonly removed: boolean;
  readonly address_hash: string | null;
  readonly at: Date;
}

@Injectable()
export class IdentityProviderGate implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(IdentityProviderGate.name);
  private readonly provider: PrismaClient | null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private found: IdentityProviderProblem | null = 'unknown';
  private since = new Date();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(WITNESS_CONFIG)
    private readonly config: Pick<
      WitnessConfig,
      'identityDatabaseUrl' | 'oidcRealm' | 'securityArchive'
    >,
    private readonly access: AccessGate,
  ) {
    const { identityDatabaseUrl } = config;
    this.provider =
      identityDatabaseUrl === null
        ? null
        : new PrismaClient({ datasourceUrl: bounded(identityDatabaseUrl), log: [] });
  }

  /** What was found last, for whoever runs this, or null when all is well. */
  get problem(): string | null {
    return this.provider === null || this.found === null ? null : PROBLEMS[this.found];
  }

  /** Since when nobody can sign in, or null while they can. */
  get closedSince(): Date | null {
    return this.problem === null ? null : this.since;
  }

  onApplicationBootstrap(): void {
    if (this.provider !== null) this.next(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    await this.provider?.$disconnect();
  }

  /** Whether somebody may be sent there to sign in. */
  async isOpen(): Promise<boolean> {
    return this.provider === null || (await this.look()) === null;
  }

  /**
   * Whether this sign-in, which the provider has just vouched for, took place
   * in the database that Witness relies on. Asked each time, and never from
   * what was found before.
   */
  async vouchesFor(signIn: { readonly session: string | null; readonly subject: string }) {
    if (this.provider === null) return true;
    if (signIn.session === null || (await this.look()) !== null) return false;
    try {
      const [row] = await this.provider.$queryRaw<{ here: boolean }[]>`
        SELECT witness_identity.vouches(${signIn.session}, ${signIn.subject}) AS "here"`;
      return row?.here === true;
    } catch (error) {
      this.logger.error(`Could not ask about a sign-in: ${describeFailure(error)}`);
      return false;
    }
  }

  private next(after: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.look()
        .then((problem) => (problem === null ? this.fetchChanges() : undefined))
        .catch((error: unknown) =>
          this.logger.error(`Could not fetch what changed there: ${describeFailure(error)}`),
        )
        .finally(() => this.next(EVERY_MS));
    }, after);
    this.timer.unref();
  }

  private async look(): Promise<IdentityProviderProblem | null> {
    let found: IdentityProviderProblem | null;
    try {
      // Nothing is written to a database that may not be served.
      found = (await this.access.isOpen()) ? await this.advance() : 'unknown';
    } catch (error) {
      if (this.found !== 'unknown') {
        this.logger.error(`The identity provider's database: ${describeFailure(error)}`);
      }
      found = 'unknown';
    }
    if (found !== this.found) {
      if (found === null) this.logger.log('Sign-in is open.');
      else this.logger.error(`Sign-in is closed. ${PROBLEMS[found]}`);
      if (found === null || this.found === null) this.since = new Date();
      this.found = found;
    }
    return found;
  }

  /**
   * Both databases take the next mark. This one's row is held meanwhile, so
   * that instances take turns, and is written last: if that fails, the
   * provider's is one ahead, which it may be.
   */
  private advance(): Promise<IdentityProviderProblem | null> {
    const { oidcRealm, securityArchive } = this.config;
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "identity_provider_state" WHERE "id" = 1 FOR UPDATE`;
      const state = await tx.identityProviderState.findUniqueOrThrow({ where: { id: 1 } });
      if (state.binding === null) return 'not_enrolled';
      if (!state.settled) return 'not_reconciled';
      const { segment } = await tx.securityJournalState.findUniqueOrThrow({
        where: { id: 1 },
        select: { segment: true },
      });
      const next = state.mark + 1n;
      const [row] = await this.provider!.$queryRaw<{ problem: IdentityProviderProblem | null }[]>`
        SELECT witness_identity.advance(${securityArchive?.environment ?? ''}, ${oidcRealm},
          ${state.binding}::uuid, ${next}::bigint, ${segment}::bigint) AS "problem"`;
      if (row === undefined) return 'unknown';
      if (row.problem !== null) return row.problem;
      await tx.identityProviderState.update({ where: { id: 1 }, data: { mark: next } });
      return null;
    }, WITHIN);
  }

  /** From there to the security journal, and only then forgotten there. */
  private async fetchChanges(): Promise<void> {
    const changes = await this.provider!.$queryRaw<
      Change[]
    >`SELECT * FROM witness_identity.changes()`;
    if (changes.length === 0) return;
    await this.prisma.$transaction((tx) => recordChanges(tx, changes), WITHIN);
    const sequences = changes.map(({ sequence }) => sequence);
    await this.provider!.$queryRaw`SELECT witness_identity.forget(${sequences}::bigint[])::text`;
  }
}

export async function recordChanges(
  tx: Prisma.TransactionClient,
  changes: readonly Change[],
): Promise<void> {
  for (const { id, enabled, removed, address_hash: addressHash, at } of changes) {
    const data = { enabled, removed, addressHash, changedAt: at };
    const known = await tx.providerIdentity.findUnique({ where: { id } });
    // Heard of before, and only forgotten there now.
    if (known !== null && known.changedAt >= at) continue;
    await tx.providerIdentity.upsert({ where: { id }, create: { id, ...data }, update: data });
  }
}

/** A few connections, and no long wait: people are waiting to be let in. */
function bounded(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  for (const [name, value] of [
    ['connection_limit', '3'],
    ['connect_timeout', '5'],
    ['pool_timeout', '5'],
    ['socket_timeout', '6'],
  ] as const) {
    if (!url.searchParams.has(name)) url.searchParams.set(name, value);
  }
  return url.toString();
}
