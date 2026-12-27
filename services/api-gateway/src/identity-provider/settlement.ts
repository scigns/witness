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
import { isDeepStrictEqual } from 'node:util';

import type { BackupPeriod } from '@witness/config';

import { parseBackupName, type BackupSystem } from '../backups/backup-name.js';
import { openReceipt } from '../backups/receipt.js';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { DatabaseNotUsableError, databaseProblems } from '../infrastructure/database-checks.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { PROVIDER, takeAllChanges } from './changes.js';
import {
  isHoldWhole,
  liftHold,
  putHold,
  readHold,
  requireOurs,
  wasEnrolledUnder,
  wereRulesHeard,
  type Hold,
} from './hold.js';
import {
  bind,
  guard,
  identitiesNow,
  installSchema,
  isGuarded,
  noteEverything,
  openToKeycloak,
  readState,
  requireKeycloak,
  type ProviderDb,
  type ProviderState,
} from './provider-schema.js';
import {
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
  const there = await readState(provider);
  const hold = await requireHeld(db, provider, config);

  const binding = await db.$transaction(async (tx) => {
    const state = await lockState(tx);
    const unfinished =
      state.binding !== null &&
      !state.settled &&
      state.recoveredFromSegment === null &&
      state.binding === hold.id &&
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
    // So that the backup from before is known by it, if this host is lost now.
    const made = hold.id;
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
  await db.identityProviderState.update({
    where: { id: 1 },
    data: { settled: true, mark: 0, heldSince: await fullSecond() },
  });
  return inUse;
}

/**
 * Enrolled is only what a backup on record has exactly as it is: one that was
 * begun after nothing could change any more.
 */
async function requireHeld(
  db: PrismaClient,
  provider: PrismaClient,
  config: IdentityConfig,
): Promise<Hold> {
  const hold = await readHold(provider);
  if (hold === null || !(await isHoldWhole(provider))) {
    throw new EvidenceRefusedError(
      'The identity provider may still change, so a loss of this host while it is enrolled could ' +
        'not be recovered. Run hold-identity.js first, and then identity-backup.sh.',
    );
  }
  requireOurs(hold, config);
  const id = hold.backupId;
  if (id === null || (await db.identityBackup.count({ where: { id } })) === 0) {
    throw new EvidenceRefusedError(
      'There is no backup on record from after the identity provider was held. Run ' +
        'identity-backup.sh first.',
    );
  }
  return hold;
}

/** Backups are named by the second. One of a later second began after this. */
async function fullSecond(): Promise<Date> {
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  await new Promise((resolve) => setTimeout(resolve, now.getTime() + 1000 - Date.now()));
  return now;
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
  const hold = await readHold(provider);
  const there = (await readState(provider)) ?? (await enrolledFrom(db, hold));
  if (there === null) {
    throw new EvidenceRefusedError(
      'This copy is from before the identity provider was enrolled, so nothing can tell what is ' +
        'missing from it. Use one from after.',
    );
  }
  requireOurs(there, config);
  await requireStopped(provider, config);
  const { copy, evidence: heard } = await closeSignIn(db, there, segment);
  const rulesHeard = await wereRulesHeard(db);
  // One that is still in use was not verified yet, and stays as it is. Any other
  // is not what was held, and people have to choose new passwords.
  const staysHeld = copy === 'current' && hold !== null;

  const binding = randomUUID();
  const settled = await provider.$transaction(async (tx) => {
    await liftHold(tx);
    // Before anything is written, so that what is written is noted as well.
    await installSchema(tx);
    await setState(tx, config, binding);
    const evidence =
      copy === 'restored' && hold !== null ? await asHeld(tx, realm.id, heard, rulesHeard) : heard;
    const reconciled =
      copy === 'current'
        ? await reconcileCurrent(tx, realm.id, evidence)
        : await reconcileRestored(tx, realm.id, config.client, evidence);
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
    if (staysHeld) await putHold(tx, config, hold.id);
    return { copy, ...reconciled, signInsMissing, canSendEmail: mail };
  }, TRANSACTION);

  // What everybody has now, for the next time.
  await takeAllChanges(db, provider, config.ship);

  const heldSince = await fullSecond();
  // Only now: until this, the binding here is not the one there.
  await db.$transaction(async (tx) => {
    await lockState(tx);
    await tx.identityProviderState.update({
      where: { id: 1 },
      data: {
        ...{ binding, settled: true, mark: 0, recoveredFromSegment: null },
        heldSince: staysHeld ? heldSince : null,
      },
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
 * A copy from before its enrolment, but from under the hold that this was done
 * under. It is what was enrolled, and older than all that happened since.
 */
async function enrolledFrom(db: PrismaClient, hold: Hold | null): Promise<ProviderState | null> {
  if (hold === null || !(await wasEnrolledUnder(db, hold))) return null;
  const { id: binding, environment, realm, backupId } = hold;
  return {
    ...{ environment, realm, binding, backupId, mark: 0n, markedAt: null, segment: 0n },
    // Whatever it is, it is not one that Witness ever relied on.
    ...{ sealed: false, unbroken: false },
  };
}

/**
 * From under the hold. Where the enrolment was cut off, Witness did not hear of
 * everybody. Nothing had changed yet, so those are as this copy has them.
 */
async function asHeld(
  tx: ProviderDb,
  realmId: string,
  heard: Evidence,
  rulesHeard: boolean,
): Promise<Evidence> {
  const here = await identitiesNow(tx, realmId);
  const unheard = here.identities
    .filter(({ id }) => !heard.known.has(id))
    .map((one) => [one.id, { ...one, removed: false, unsettled: false }] as const);
  return {
    ...heard,
    known: new Map([...heard.known, ...unheard]),
    rules: rulesHeard ? heard.rules : here.rules,
  };
}

// ── Letting it go ────────────────────────────────────────────────────────────

export interface SignedReceipt {
  readonly period: BackupPeriod;
  /** Of the backup, as it is called in the store. */
  readonly name: string;
  readonly receipt: string;
}
export interface Release {
  readonly identities: number;
  /** When each was taken, by the backups that vouch for it. */
  readonly witness: string;
  readonly keycloak: string;
}

/**
 * From here people can register and change what is theirs. Only once all that
 * a recovery needs is there: both databases, from after the enrolment, read
 * whole by somebody outside production, and a journal that says of everybody
 * at the provider exactly what is there. Changes nothing where one is missing.
 */
export async function releaseProvider(
  db: PrismaClient,
  provider: PrismaClient,
  config: IdentityConfig,
  receipts: readonly SignedReceipt[],
  verifiers: readonly string[],
): Promise<Release> {
  await requireUsable(db, config);
  await config.ship();
  const { id: realmId } = await requireKeycloak(provider, config.realm);
  const { heldSince, settled, binding } = await db.identityProviderState.findUniqueOrThrow({
    where: { id: 1 },
  });
  const there = await readState(provider);
  if (!settled || there === null || !there.sealed || there.binding !== binding) {
    throw new EvidenceRefusedError(
      'The identity provider is not enrolled, or was restored since. It stays as it is until ' +
        'that is finished.',
    );
  }
  requireOurs(there, config);
  if (heldSince === null) {
    throw new EvidenceRefusedError('The identity provider is not held: it was released before.');
  }
  const verified = await verifiedSince(db, config, heldSince, receipts, verifiers);
  await takeAllChanges(db, provider, config.ship);

  const identities = await provider.$transaction(async (tx) => {
    // Without it, all that happened is in the journal, or it shows here.
    if ((await readHold(tx)) !== null && !(await isHoldWhole(tx))) {
      throw new EvidenceRefusedError(
        'Part of what holds the identity provider was taken away by hand. Run hold-identity.js, ' +
          'take both backups again, and have them verified.',
      );
    }
    if (!(await isGuarded(tx))) {
      throw new EvidenceRefusedError(
        'Part of what tells Witness of changes at the identity provider is missing there.',
      );
    }
    const count = await requireSameThere(db, tx, realmId);
    await liftHold(tx);
    return count;
  }, TRANSACTION);
  await db.$transaction(async (tx) => {
    await lockState(tx);
    await tx.identityProviderState.update({ where: { id: 1 }, data: { heldSince: null } });
    const metadata = { identities: String(identities), ...verified };
    await record(tx, 'identity_provider.released', metadata);
  }, TRANSACTION);
  await config.ship();
  return { identities, ...verified };
}

/** One of each, by the word of somebody outside production and of nothing else. */
async function verifiedSince(
  db: PrismaClient,
  { environment }: IdentityConfig,
  heldSince: Date,
  receipts: readonly SignedReceipt[],
  verifiers: readonly string[],
): Promise<Pick<Release, BackupSystem>> {
  const found = new Map<BackupSystem, string>();
  for (const { period, name, receipt } of receipts) {
    const backup = parseBackupName(name);
    if (backup === null || backup.takenAt <= heldSince) continue;
    const { system, sha256, takenAt } = backup;
    const genuine = openReceipt(receipt, { environment, period, name, sha256 }, verifiers);
    if (genuine === null || new Date(genuine.lockedUntil) <= new Date()) continue;
    const where = { sha256 };
    const recorded =
      system === 'witness'
        ? await db.witnessBackup.count({ where })
        : await db.identityBackup.count({ where });
    if (recorded > 0) found.set(system, takenAt.toISOString());
  }
  const [witness, keycloak] = [found.get('witness'), found.get('keycloak')];
  if (witness === undefined || keycloak === undefined) {
    throw new EvidenceRefusedError(
      `Nobody outside production has verified a backup of ${
        witness === undefined ? 'Witness' : 'Keycloak'
      } from after ${heldSince.toISOString()}, when the identity provider was enrolled. Until ` +
        'then nothing may change there.',
    );
  }
  return { witness, keycloak };
}

/** Each identity and the rules, in both databases. Neither is taken at its word. */
async function requireSameThere(
  db: PrismaClient,
  tx: ProviderDb,
  realmId: string,
): Promise<number> {
  const [{ identities, rules }, heard, state] = await Promise.all([
    identitiesNow(tx, realmId),
    db.providerIdentity.findMany(),
    db.identityProviderState.findUniqueOrThrow({ where: { id: 1 } }),
  ]);
  const known = new Map(heard.map((one) => [one.id, one]));
  const same = identities.filter((one) => {
    const { id, changedAt: _, ...last } = known.get(one.id) ?? { id: null, changedAt: null };
    const { id: __, ...now } = one;
    return id !== null && isDeepStrictEqual(last, { ...now, removed: false, unsettled: false });
  });
  const here = new Set(identities.map(({ id }) => id));
  const gone = heard.filter(({ id, removed }) => !removed && !here.has(id));
  const differ = identities.length - same.length + gone.length;
  if (differ > 0 || state.rules !== rules) {
    throw new EvidenceRefusedError(
      `Witness does not know the identity provider as it is: ${differ} identities differ, and the ` +
        `rules for signing in are ${state.rules === rules ? 'the same' : 'others'}. Nothing was ` +
        'released. See docs/operations/IDENTITY_PROVIDER_RECOVERY.md, "The hold".',
    );
  }
  return identities.length;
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
  action:
    'identity_provider.enrolled' | 'identity_provider.recovered' | 'identity_provider.released',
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
