/**
 * Connecting the identity provider's database to Witness's, the first time and
 * after either of them was restored (docs/operations/IDENTITY_PROVIDER_RECOVERY.md).
 *
 * There are three records: what the provider's backup has, what Witness's own
 * database has, and the security journal, which outlives both and which
 * Witness's was brought up to date from. Where they differ the one that allows
 * least is taken, and where they cannot be compared nothing is opened.
 */

import type { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { DatabaseNotUsableError, databaseProblems } from '../infrastructure/database-checks.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { PROVIDER, takeAllChanges } from './changes.js';
import {
  bind,
  guard,
  installSchema,
  isResetStrict,
  noteEverything,
  openToKeycloak,
  readState,
  requireKeycloak,
  type ProviderDb,
  type ProviderState,
} from './provider-schema.js';
import {
  askForSecondFactors,
  reconcileCurrent,
  reconcileRestored,
  requireNoTestAccounts,
  requireOnlyItsOwnSignIns,
  type ExpectedClient,
  type Reconciled,
} from './reconcile.js';

type Tx = Prisma.TransactionClient;
const TRANSACTION = { timeout: 10 * 60_000, maxWait: 30_000 } as const;

export interface IdentityConfig {
  readonly environment: string;
  readonly realm: string;
  readonly client: ExpectedClient;
  /** What the running service connects with. Its role is made here. */
  readonly serviceUrl: string;
  /**
   * Sends all there is to the security archive, and throws if that holds a later
   * history: then Witness's own database is an old copy, and nothing here is right.
   */
  readonly ship: () => Promise<void>;
  /** Whether Keycloak answers at its own address. */
  readonly isAnswering: () => Promise<boolean>;
}

export interface Link {
  readonly email: string | null;
}
export interface Known {
  readonly enabled: boolean;
  readonly removed: boolean;
  readonly addressHash: string | null;
  /** Each as its kind, a colon and a hash. */
  readonly secondFactors: readonly string[];
  /** It has to set one up. */
  readonly secondFactorRequired: boolean;
  /** Something about it was about to change, and what came of that was never heard. */
  readonly unsettled: boolean;
}
/** What Witness has, all by the identity's id at the provider. */
export interface Evidence {
  readonly links: ReadonlyMap<string, Link>;
  readonly known: ReadonlyMap<string, Known>;
  readonly retired: ReadonlySet<string>;
  /** A hash of the rules for signing in, as they were last. Null if they were about to change. */
  readonly rules: string | null;
}

// ── The first time ───────────────────────────────────────────────────────────

export interface ProviderInUse {
  readonly accounts: number;
  /** The last account made, password set or session used. */
  readonly lastActivity: string;
}

export async function describeProvider(
  provider: ProviderDb,
  realm: string,
): Promise<ProviderInUse> {
  const { id } = await requireKeycloak(provider, realm);
  const [row] = await provider.$queryRaw<[{ accounts: number; last: Date | null }]>`
    SELECT (SELECT count(*)::int FROM public.user_entity WHERE "realm_id" = ${id}) AS "accounts",
      greatest(
        (SELECT to_timestamp(max("created_timestamp") / 1000.0) FROM public.user_entity WHERE "realm_id" = ${id}),
        (SELECT to_timestamp(max(c."created_date") / 1000.0) FROM public.credential c
           JOIN public.user_entity u ON u."id" = c."user_id" WHERE u."realm_id" = ${id}),
        (SELECT to_timestamp(max("last_session_refresh")) FROM public.offline_user_session WHERE "realm_id" = ${id})
      ) AS "last"`;
  return { accounts: row.accounts, lastActivity: row.last?.toISOString() ?? 'none' };
}

/**
 * Not a recovery, and no way around one: it is only for an installation whose
 * identity provider was never enrolled, which the security journal remembers.
 */
export async function enrolProvider(
  db: PrismaClient,
  provider: PrismaClient,
  config: IdentityConfig,
  confirmed: string,
): Promise<ProviderInUse> {
  await requireUsable(db, config);
  await config.ship();
  const inUse = await describeProvider(provider, config.realm);
  await requireOnlyItsOwnSignIns(provider);
  const { id: realmId } = await requireKeycloak(provider, config.realm);
  await requireNoTestAccounts(provider, realmId);
  await requireStrictReset(provider, config);
  const there = await readState(provider);

  const binding = await db.$transaction(async (tx) => {
    const state = await lockState(tx);
    const unfinished =
      state.binding !== null &&
      !state.settled &&
      state.recoveredFromSegment === null &&
      (there === null || (there.sealed && there.binding === state.binding));
    if (unfinished) return state.binding!;
    if (state.binding !== null || there !== null) {
      throw new EvidenceRefusedError(
        'This identity provider was enrolled before. If it was restored, recover it instead.',
      );
    }
    if (confirmed !== inUse.lastActivity) {
      throw new EvidenceRefusedError(
        `Enrolling says that this is the identity provider in use, and not a copy. It has ` +
          `${inUse.accounts} account(s), and was last used at ${inUse.lastActivity}. If that is ` +
          'right, confirm it with that time.',
      );
    }
    const made = randomUUID();
    await tx.identityProviderState.update({ where: { id: 1 }, data: { binding: made } });
    const metadata = { ...inUse, accounts: String(inUse.accounts) };
    await record(tx, 'identity_provider.enrolled', metadata);
    return made;
  }, TRANSACTION);

  await provider.$transaction(async (tx) => {
    await installSchema(tx);
    await setState(tx, config, binding);
    await noteEverything(tx, realmId);
    await guard(tx);
    await openToKeycloak(tx, config.serviceUrl);
  }, TRANSACTION);
  await takeAllChanges(db, provider, config.ship);
  // Before anybody relies on it, so that no later recovery takes it for a new one.
  await config.ship();
  await db.identityProviderState.update({ where: { id: 1 }, data: { settled: true, mark: 0 } });
  return inUse;
}

/** A mailbox alone must not get anybody past a second factor, nor let them replace it. */
async function requireStrictReset(provider: PrismaClient, config: IdentityConfig): Promise<void> {
  if (await isResetStrict(provider, config.realm)) return;
  if (await config.isAnswering()) {
    throw new EvidenceRefusedError(
      'That Keycloak lets whoever has the mailbox past a second factor, with a reset link. Stop ' +
        'it and run this again, which puts that right. Then start it.',
    );
  }
  await askForSecondFactors(provider);
  if (!(await isResetStrict(provider, config.realm))) {
    throw new EvidenceRefusedError(
      'That Keycloak’s rules for resetting a password do not ask for the second factor. Add ' +
        '"OTP Form" to them, as required, wherever "Reset OTP" was.',
    );
  }
}

// ── After a restoration ──────────────────────────────────────────────────────

export interface ProviderSettlement extends Reconciled {
  /** `current` is the one that was in use until the end, and only Witness's was recovered. */
  readonly copy: 'current' | 'restored';
  /** Accounts here whose sign-in the backup does not have. */
  readonly signInsMissing: number;
  /** Without it nobody gets the link to choose a new password. */
  readonly canSendEmail: boolean;
}

export async function recoverProvider(
  db: PrismaClient,
  provider: PrismaClient,
  config: IdentityConfig,
): Promise<ProviderSettlement> {
  await requireUsable(db, config);
  const { segment } = await db.securityJournalState.findUniqueOrThrow({ where: { id: 1 } });
  await config.ship();
  const realm = await requireKeycloak(provider, config.realm);
  await requireOnlyItsOwnSignIns(provider);
  const there = await readState(provider);
  if (there === null) {
    throw new EvidenceRefusedError(
      'This copy is from before the identity provider was enrolled, so nothing can tell what is ' +
        'missing from it. Use one from after.',
    );
  }
  if (there.environment !== config.environment || there.realm !== config.realm) {
    throw new EvidenceRefusedError('This copy is from another installation.');
  }
  await requireStopped(provider, config);
  const { copy, evidence } = await closeSignIn(db, there, segment);

  const binding = randomUUID();
  const settled = await provider.$transaction(async (tx) => {
    // Before anything is written, so that what is written is noted as well.
    await installSchema(tx);
    const reconciled =
      copy === 'current'
        ? await reconcileCurrent(tx, realm.id, evidence)
        : await reconcileRestored(tx, realm.id, config.client, evidence);
    await setState(tx, config, binding);
    await noteEverything(tx, realm.id);
    await guard(tx);
    const [{ mail }] = await tx.$queryRaw<[{ mail: boolean }]>`
      SELECT EXISTS (SELECT 1 FROM public.realm_smtp_config
                     WHERE "realm_id" = ${realm.id} AND "name" = 'host' AND "value" <> '') AS "mail"`;
    const here = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM public.user_entity WHERE "realm_id" = ${realm.id}`;
    const ids = new Set(here.map(({ id }) => id));
    const signInsMissing = [...evidence.links.keys()].filter((id) => !ids.has(id)).length;
    await openToKeycloak(tx, config.serviceUrl);
    return { copy, ...reconciled, signInsMissing, canSendEmail: mail };
  }, TRANSACTION);

  // What everybody has now, for the next time.
  await takeAllChanges(db, provider, config.ship);

  // Only now: until this, the binding here is not the one there.
  await db.$transaction(async (tx) => {
    await lockState(tx);
    await tx.identityProviderState.update({
      where: { id: 1 },
      data: { binding, settled: true, mark: 0, recoveredFromSegment: null },
    });
    const metadata = Object.fromEntries(
      Object.entries(settled).map(([key, value]) => [key, String(value)]),
    );
    await record(tx, 'identity_provider.recovered', metadata);
  }, TRANSACTION);
  await config.ship();
  return settled;
}

/**
 * From here nobody signs in, whatever becomes of the rest, and nobody is
 * signed in who came through the other copy.
 */
async function closeSignIn(db: PrismaClient, there: ProviderState, segment: bigint) {
  return db.$transaction(async (tx) => {
    const state = await lockState(tx);
    const copy = isCurrent(there, {
      ...{ binding: state.binding, mark: state.mark },
      segment: state.recoveredFromSegment ?? segment,
    })
      ? ('current' as const)
      : ('restored' as const);
    // Files that were put back still have their seal. A backup has none, and
    // has to be one that was written down as it was taken.
    if (!there.sealed) {
      const id = there.backupId;
      if (id === null || (await tx.identityBackup.count({ where: { id } })) === 0) {
        throw new EvidenceRefusedError('This is not a backup that the security journal knows of.');
      }
    }
    await tx.identityProviderState.update({ where: { id: 1 }, data: { settled: false } });
    await tx.authLoginAttempt.deleteMany();
    await tx.authSession.deleteMany();
    const [links, known, retired] = await Promise.all([
      tx.identityLink.findMany({ where: { provider: PROVIDER } }),
      tx.providerIdentity.findMany(),
      tx.retiredIdentity.findMany({ where: { provider: PROVIDER } }),
    ]);
    const evidence: Evidence = {
      links: new Map(links.map((one) => [one.providerSubject, one])),
      known: new Map(known.map((one) => [one.id, one])),
      retired: new Set(retired.map((one) => one.providerSubject)),
      rules: state.rules,
    };
    return { copy, evidence };
  }, TRANSACTION);
}

/**
 * Whether it is the very copy that Witness used last. It is still sealed, its
 * server ran without a break since the last mark, so no files were put back,
 * and that mark is from when the archive got the last it got. Otherwise it is
 * treated as an old one.
 */
export function isCurrent(
  there: Pick<ProviderState, 'sealed' | 'unbroken' | 'binding' | 'mark' | 'segment'>,
  last: { readonly binding: string | null; readonly mark: bigint; readonly segment: bigint },
): boolean {
  return (
    there.sealed &&
    there.unbroken &&
    there.binding === last.binding &&
    there.mark >= last.mark &&
    there.segment >= last.segment - 1n
  );
}

/**
 * It keeps accounts, sessions and keys in memory, and would go on with them. One
 * that is idle, or lost its database, has no connection to show for itself.
 */
async function requireStopped(
  provider: ProviderDb,
  { isAnswering, serviceUrl }: IdentityConfig,
): Promise<void> {
  if (await isAnswering()) {
    throw new EvidenceRefusedError(
      'Keycloak still answers at the address in OIDC_ISSUER. Stop Keycloak first.',
    );
  }
  const service = decodeURIComponent(new URL(serviceUrl).username);
  const [{ others }] = await provider.$queryRaw<[{ others: number }]>`
    SELECT count(*)::int AS "others" FROM pg_stat_activity
    WHERE "datname" = current_database() AND "backend_type" = 'client backend'
      AND "usename" <> ${service} AND "pid" <> pg_backend_pid()`;
  if (others > 0) {
    throw new EvidenceRefusedError(
      'Something is still connected to this database. Stop Keycloak first.',
    );
  }
}

async function setState(
  tx: ProviderDb,
  { environment, realm }: IdentityConfig,
  binding: string,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO witness_identity.state ("environment", "realm", "binding")
    VALUES (${environment}, ${realm}, ${binding}::uuid)
    ON CONFLICT ("id") DO NOTHING`;
  await bind(tx, binding);
}

async function lockState(tx: Tx) {
  await tx.$queryRaw`SELECT 1 FROM "identity_provider_state" WHERE "id" = 1 FOR UPDATE`;
  return tx.identityProviderState.findUniqueOrThrow({ where: { id: 1 } });
}

/** Witness's own database comes first: what is taken away here is known from there. */
async function requireUsable(db: PrismaClient, { environment }: IdentityConfig): Promise<void> {
  const problems = await databaseProblems(db, {
    ...{ profile: 'deployed', environment, maxLagMinutes: null },
  });
  if (problems.length > 0) throw new DatabaseNotUsableError(problems);
}

async function record(
  tx: Tx,
  action: 'identity_provider.enrolled' | 'identity_provider.recovered',
  metadata: Record<string, string>,
): Promise<void> {
  const actor = await resolveActor(tx, {
    subject: 'system:restoration',
    displayName: 'Witness Restoration',
    kind: 'system',
    roles: [],
  });
  await appendAuditEvent(tx, 'database', randomUUID(), { action, actor, metadata }, new Date());
}
