/**
 * Keeps the identity provider as it is while it is connected to the security
 * archive for the first time (docs/operations/IDENTITY_PROVIDER_RECOVERY.md,
 * "The hold").
 *
 * Until its enrolment, nobody hears of what changes there. And until a backup
 * from after it was verified, the only one that is known to be good is from
 * before. So from before that backup on, Keycloak's own database refuses every
 * change, by whatever means it is made: then the copy still is what was in use,
 * whatever happens to this host meanwhile. The hold is in that database, and so
 * in each backup of it. Its id becomes the binding that the archive has of the
 * enrolment, which is how a copy proves later that nothing is missing from it.
 *
 * People go on signing in, at Keycloak and at Witness.
 */

import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '@prisma/client';

import { EvidenceRefusedError } from '../security-journal/segment.js';
import {
  isResetStrict,
  makeSchema,
  readState,
  requireKeycloak,
  type ProviderDb,
  type ProviderState,
} from './provider-schema.js';
import {
  askForSecondFactors,
  requireNoTestAccounts,
  requireOnlyItsOwnSignIns,
} from './reconcile.js';
import type { IdentityConfig } from './settlement.js';

/**
 * What Keycloak writes when nothing about anybody changes: that they are signed
 * in, what happened, and its own bookkeeping. A sign-in that was ended is there.
 */
const GOES_ON = [
  ...['offline_user_session', 'offline_client_session', 'revoked_token', 'broker_link'],
  ...['event_entity', 'admin_event_entity', 'username_login_failure', 'jgroups_ping'],
  ...['databasechangelog', 'databasechangeloglock'],
];
const NAME = 'witness_identity__held';
/** Keycloak waits for these locks as well, so it must not be for long. */
const LOCK_TIMEOUT = `SET LOCAL lock_timeout = '30s'`;

/** How often some second factors were used is written beside them. */
const CHANGED = (table: string) =>
  table === 'credential'
    ? `CASE WHEN OLD."type" <> 'password' AND NEW."type" <> 'password'
         THEN (to_jsonb(OLD) - 'credential_data') IS DISTINCT FROM (to_jsonb(NEW) - 'credential_data')
         ELSE OLD.* IS DISTINCT FROM NEW.* END`
    : 'OLD.* IS DISTINCT FROM NEW.*';

export interface Hold {
  readonly id: string;
  readonly environment: string;
  readonly realm: string;
  readonly since: Date;
  /** The last backup that was begun since. */
  readonly backupId: string | null;
}

/** Null where there is none. */
export async function readHold(db: ProviderDb): Promise<Hold | null> {
  const [there] = await db.$queryRaw<{ found: boolean }[]>`
    SELECT to_regclass('witness_identity.hold') IS NOT NULL AS "found"`;
  if (there?.found !== true) return null;
  const [row] = await db.$queryRaw<Hold[]>`
    SELECT "hold"::text AS "id", "environment", "realm", "since", "backup_id"::text AS "backupId"
    FROM witness_identity.hold`;
  return row ?? null;
}

const tablesOf = async (db: ProviderDb): Promise<string[]> =>
  (
    await db.$queryRaw<{ table: string }[]>`
      SELECT quote_ident(c."relname") AS "table" FROM pg_class c
      WHERE c."relnamespace" = 'public'::regnamespace AND c."relkind" IN ('r', 'p')
        AND NOT c."relname" = ANY (${GOES_ON}) ORDER BY 1`
  ).map(({ table }) => table);

/** From here nothing changes that says who may sign in, and how. */
export async function putHold(
  tx: ProviderDb,
  { environment, realm }: Pick<IdentityConfig, 'environment' | 'realm'>,
  id: string = randomUUID(),
): Promise<void> {
  await tx.$executeRawUnsafe(LOCK_TIMEOUT);
  await makeSchema(tx);
  await tx.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS witness_identity.hold (
      "id" smallint PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
      "hold" uuid NOT NULL,
      "environment" text NOT NULL,
      "realm" text NOT NULL,
      "since" timestamptz NOT NULL DEFAULT clock_timestamp(),
      "backup_id" uuid)`);
  await tx.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION witness_identity.refuse_held() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ BEGIN
      RAISE EXCEPTION 'Nothing may change at the identity provider until its first backup with the security archive was verified. See The hold in IDENTITY_PROVIDER_RECOVERY.md.';
    END $$`);
  await tx.$executeRawUnsafe('REVOKE ALL ON FUNCTION witness_identity.refuse_held() FROM PUBLIC');
  const refuse = 'EXECUTE FUNCTION witness_identity.refuse_held()';
  // Fired in the order of their names: before those that would wait for the archive.
  for (const table of await tablesOf(tx)) {
    for (const statement of [
      `TRIGGER ${NAME} BEFORE INSERT OR DELETE ON public.${table} FOR EACH ROW`,
      `TRIGGER ${NAME}_update BEFORE UPDATE ON public.${table} FOR EACH ROW WHEN (${CHANGED(table)})`,
      `TRIGGER ${NAME}_truncate BEFORE TRUNCATE ON public.${table} FOR EACH STATEMENT`,
    ]) {
      const make = statement.endsWith('STATEMENT') ? 'CREATE' : 'CREATE OR REPLACE';
      if (make === 'CREATE') {
        await tx.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${NAME}_truncate ON public.${table}`);
      }
      await tx.$executeRawUnsafe(`${make} ${statement} ${refuse}`);
    }
  }
  await tx.$executeRaw`
    INSERT INTO witness_identity.hold ("hold", "environment", "realm")
    VALUES (${id}::uuid, ${environment}, ${realm}) ON CONFLICT ("id") DO NOTHING`;
}

/** Whether it holds all that it should: none of it was taken away or switched off. */
export async function isHoldWhole(db: ProviderDb): Promise<boolean> {
  const tables = await tablesOf(db);
  const [{ count }] = await db.$queryRaw<[{ count: number }]>`
    SELECT count(*)::int AS "count" FROM pg_trigger t
    JOIN pg_class c ON c."oid" = t."tgrelid" AND c."relnamespace" = 'public'::regnamespace
    WHERE t."tgenabled" IN ('O', 'A') AND quote_ident(c."relname") = ANY (${tables})
      AND t."tgname" IN (${NAME}, ${`${NAME}_update`}, ${`${NAME}_truncate`})`;
  return tables.length > 0 && count === tables.length * 3;
}

/** Does nothing where there is none. */
export async function liftHold(tx: ProviderDb): Promise<void> {
  await tx.$executeRawUnsafe(LOCK_TIMEOUT);
  const triggers = await tx.$queryRaw<{ name: string; table: string }[]>`
    SELECT quote_ident(t."tgname") AS "name", t."tgrelid"::regclass::text AS "table"
    FROM pg_trigger t WHERE starts_with(t."tgname"::text, ${NAME}) ORDER BY 2, 1`;
  for (const { name, table } of triggers) {
    await tx.$executeRawUnsafe(`DROP TRIGGER ${name} ON ${table}`);
  }
  if ((await readHold(tx)) !== null) {
    await tx.$executeRaw`DELETE FROM witness_identity.hold`;
  }
}

// ── Before the backup that precedes an enrolment ─────────────────────────────

const TRANSACTION = { timeout: 5 * 60_000, maxWait: 30_000 } as const;

/**
 * What would only be found out at the enrolment is found out here, while an
 * administrator can still put it right. Run again it changes nothing.
 */
export async function holdProvider(
  db: PrismaClient,
  provider: PrismaClient,
  config: Omit<IdentityConfig, 'client' | 'ship'>,
): Promise<Hold> {
  const { id: realmId } = await requireKeycloak(provider, config.realm);
  const there = await readHold(provider);
  if (there !== null) {
    requireOurs(there, config);
    if (!(await isHoldWhole(provider))) {
      await provider.$transaction((tx) => putHold(tx, config, there.id), TRANSACTION);
    }
    return there;
  }
  if ((await readState(provider)) !== null || (await bindingOf(db)) !== null) {
    throw new EvidenceRefusedError(
      'This identity provider was enrolled before, so a hold would prove nothing about it.',
    );
  }
  await requireOnlyItsOwnSignIns(provider);
  await requireNoTestAccounts(provider, realmId);
  await requireStrictReset(provider, config);
  await provider.$transaction((tx) => putHold(tx, config), TRANSACTION);
  return (await readHold(provider))!;
}

/**
 * Where nothing came of the release that it was for. Afterwards the backups
 * from under it are no better than any others from before an enrolment.
 */
export async function abandonHold(db: PrismaClient, provider: PrismaClient): Promise<boolean> {
  if ((await readHold(provider)) === null) return false;
  if ((await readState(provider)) !== null || (await bindingOf(db)) !== null) {
    throw new EvidenceRefusedError(
      'The enrolment has begun, so the identity provider stays as it is until that was finished ' +
        'and verified: release-identity.sh.',
    );
  }
  await provider.$transaction((tx) => liftHold(tx), TRANSACTION);
  return true;
}

export function requireOurs(
  there: Pick<ProviderState, 'environment' | 'realm'>,
  { environment, realm }: Pick<IdentityConfig, 'environment' | 'realm'>,
): void {
  if (there.environment !== environment || there.realm !== realm) {
    throw new EvidenceRefusedError('This copy is from another installation.');
  }
}

/** By a release whose own tables may not be there yet. */
async function bindingOf(db: PrismaClient): Promise<string | null> {
  const [there] = await db.$queryRaw<{ found: boolean }[]>`
    SELECT to_regclass('public.identity_provider_state') IS NOT NULL AS "found"`;
  if (there?.found !== true) return null;
  const [row] = await db.$queryRaw<{ binding: string | null }[]>`
    SELECT "binding"::text FROM "identity_provider_state"`;
  return row?.binding ?? null;
}

/** A mailbox alone must not get anybody past a second factor, nor let them replace it. */
async function requireStrictReset(
  provider: PrismaClient,
  config: Pick<IdentityConfig, 'realm' | 'isAnswering'>,
): Promise<void> {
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

// ── What a copy from under it proves ─────────────────────────────────────────

/**
 * Whether the enrolment that the security journal knows of was of this very
 * state. Nothing had changed between the copy and it, and all since is in the
 * journal, so it is as good as a copy from after it.
 */
export async function wasEnrolledUnder(
  db: Pick<PrismaClient, '$queryRaw'>,
  hold: Hold,
): Promise<boolean> {
  const [{ found }] = await db.$queryRaw<[{ found: boolean }]>`
    SELECT EXISTS (
      SELECT 1 FROM "security_journal" WHERE "body"::jsonb ->> 'kind' = 'identity_provider'
        AND "body"::jsonb -> 'detail' ->> 'binding' = ${hold.id}) AS "found"`;
  return found;
}

/** Whether the rules for signing in ever arrived. The enrolment may have been cut off before. */
export async function wereRulesHeard(db: Pick<PrismaClient, '$queryRaw'>): Promise<boolean> {
  const [{ found }] = await db.$queryRaw<[{ found: boolean }]>`
    SELECT EXISTS (
      SELECT 1 FROM "security_journal" WHERE "body"::jsonb ->> 'kind' = 'identity_provider'
        AND "body"::jsonb -> 'detail' ->> 'rules' IS NOT NULL) AS "found"`;
  return found;
}
