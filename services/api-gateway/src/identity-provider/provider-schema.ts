/**
 * What Witness keeps in the identity provider's own database, in a schema that
 * Keycloak knows nothing of. It goes with every backup of that database.
 *
 * - `state`: which copy this is. A restored one is a new database with new
 *   tables, so its seal no longer fits, and one whose files were put back has
 *   an earlier mark than Witness does.
 * - `change`: which identities changed, and whether the rules for signing in
 *   did, written by triggers in Keycloak's own transaction. Witness takes what
 *   they are now to its security journal, and so off the host.
 * - `closed`: identities that Witness knows to be closed. Keycloak can disable or
 *   delete one only when it is here, and `final`: then the archive has it, and no
 *   loss of this host brings it back. Its transaction waits for that.
 *
 * The running service signs in as a role of its own that may only call the
 * functions here. It sees no account, no credential and no key.
 */

import type { Prisma } from '@prisma/client';

import { EvidenceRefusedError } from '../security-journal/segment.js';

export type ProviderDb = Pick<
  Prisma.TransactionClient,
  '$queryRaw' | '$executeRaw' | '$executeRawUnsafe' | '$queryRawUnsafe'
>;

/** Its tables are read and written here directly, so only what was tried is accepted. */
const KEYCLOAK_VERSION = /^26\.0\./u;

const SEAL = `
  "system_identifier" = (SELECT "system_identifier"::text FROM pg_control_system()),
  "database_oid" = (SELECT "oid"::bigint FROM pg_database WHERE "datname" = current_database()),
  "table_oid" = 'witness_identity.state'::regclass::oid::bigint`;

const DEFINER = `SECURITY DEFINER SET search_path = pg_catalog, pg_temp`;

/** How long Keycloak may go on after Witness or the archive was last heard of. */
const HEARD_WITHIN_S = 60;
/** How long Keycloak waits to close one. More than a confirmation by the archive takes. */
const CLOSE_WITHIN_S = 14;

/** As Keycloak names them, in its tables. */
export const SECOND_FACTOR_TYPES = ['otp', 'webauthn'];
const SECOND_FACTORS = SECOND_FACTOR_TYPES.map((type) => `'${type}'`).join(', ');
const SECOND_FACTOR_ACTIONS = `'CONFIGURE_TOTP', 'webauthn-register'`;

const lockOf = (id: string) => `hashtextextended(${id}, 20261227)`;

/** 0 is required, 1 conditional and 3 disabled. An alternative one can be gone around. */
const resetIsStrict = (realm: string) => `
  WITH RECURSIVE step AS (
    SELECT e."authenticator", e."auth_flow_id", e."requirement", e."requirement" IN (0, 1) AS "asked"
    FROM public.authentication_execution e JOIN public.realm r ON r."reset_credentials_flow" = e."flow_id"
    WHERE r."name" = ${realm} AND e."requirement" <> 3
    UNION ALL
    SELECT e."authenticator", e."auth_flow_id", e."requirement", s."asked" AND e."requirement" IN (0, 1)
    FROM public.authentication_execution e JOIN step s ON s."auth_flow_id" = e."flow_id"
    WHERE e."requirement" <> 3)
  SELECT coalesce(bool_or("authenticator" = 'auth-otp-form' AND "asked" AND "requirement" = 0), false)
     AND NOT coalesce(bool_or("authenticator" = 'reset-otp'), false) FROM step`;

type Trigger = readonly [table: string, name: string, when: string, does: string];
const trigger = (table: string, name: string, when: string, does: string) =>
  `CREATE OR REPLACE TRIGGER witness_identity_${name} ${when.replace(' WHEN ', ` ON public.${table} FOR EACH ROW WHEN `)}
   ${when.includes(' WHEN ') ? '' : `ON public.${table} FOR EACH ROW`} EXECUTE FUNCTION witness_identity.${does}()`;

const OF_A_FACTOR = (row: string) => `${row}."type" IN (${SECOND_FACTORS})`;
const OF_AN_ACTION = (row: string) => `${row}."required_action" IN (${SECOND_FACTOR_ACTIONS})`;
const ADDRESS_CHANGED = `lower(OLD."email") IS DISTINCT FROM lower(NEW."email")`;
const FACTOR_CHANGED = `(${OF_A_FACTOR('OLD')} OR ${OF_A_FACTOR('NEW')}) AND
  (OLD."type", OLD."user_id", OLD."secret_data") IS DISTINCT FROM (NEW."type", NEW."user_id", NEW."secret_data")`;
const BINDING_CHANGED = `(OLD."browser_flow", OLD."registration_flow", OLD."direct_grant_flow", OLD."reset_credentials_flow")
  IS DISTINCT FROM (NEW."browser_flow", NEW."registration_flow", NEW."direct_grant_flow", NEW."reset_credentials_flow")`;
const ANY = 'INSERT OR UPDATE OR DELETE';

/** What Witness wants to hear of: identities, their second factors, and the rules. */
const PARTS = (does: string, prefix: string): Trigger[] => [
  ['credential', `${prefix}_added`, `INSERT WHEN (${OF_A_FACTOR('NEW')})`, does],
  ['credential', `${prefix}_changed`, `UPDATE WHEN (${FACTOR_CHANGED})`, does],
  ['credential', `${prefix}_removed`, `DELETE WHEN (${OF_A_FACTOR('OLD')})`, does],
  ['user_required_action', `${prefix}_added`, `INSERT WHEN (${OF_AN_ACTION('NEW')})`, does],
  ['user_required_action', `${prefix}_removed`, `DELETE WHEN (${OF_AN_ACTION('OLD')})`, does],
];
const RULES = (does: string, name: string): Trigger[] => [
  ['authentication_execution', name, ANY, does],
  ['required_action_provider', name, ANY, does],
  ['realm', name, `UPDATE WHEN (${BINDING_CHANGED})`, does],
];
const NOTES: Trigger[] = [
  ['user_entity', 'noted_new', 'INSERT', 'note_identity'],
  [
    'user_entity',
    'noted',
    `UPDATE WHEN (OLD."enabled" IS DISTINCT FROM NEW."enabled" OR ${ADDRESS_CHANGED})`,
    'note_identity',
  ],
  ['user_entity', 'noted_removed', 'DELETE', 'note_identity'],
  ...PARTS('note_part', 'noted'),
  ...RULES('note_rules', 'noted'),
];
const GUARDS: Trigger[] = [
  ['user_entity', 'closes', 'UPDATE WHEN (OLD."enabled" AND NOT NEW."enabled")', 'close_first'],
  ['user_entity', 'removes', 'DELETE WHEN (OLD."enabled")', 'close_first'],
  // One that is being registered has none yet, and opens nothing.
  ['user_entity', 'heard', `UPDATE WHEN (OLD."email" IS NOT NULL AND ${ADDRESS_CHANGED})`, 'heard'],
  ...PARTS('heard', 'heard'),
  ...RULES('heard', 'heard'),
];

const STATEMENTS = [
  `CREATE SCHEMA IF NOT EXISTS witness_identity`,
  `REVOKE ALL ON SCHEMA witness_identity FROM PUBLIC`,
  `CREATE TABLE IF NOT EXISTS witness_identity.state (
    "id" smallint PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
    "environment" text NOT NULL,
    "realm" text NOT NULL,
    "binding" uuid NOT NULL,
    "mark" bigint NOT NULL DEFAULT 0,
    "marked_at" timestamptz,
    -- The last segment the security archive had when the last mark was made.
    "segment" bigint NOT NULL DEFAULT 0,
    -- The last backup that was begun. A restored copy says so which one it is from.
    "backup_id" uuid,
    "system_identifier" text,
    "database_oid" bigint,
    "table_oid" bigint)`,
  `CREATE TABLE IF NOT EXISTS witness_identity.change (
    "sequence" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- NULL for the rules. Only which one: what it is now is looked up when it is taken.
    "id" text,
    "at" timestamptz NOT NULL DEFAULT clock_timestamp())`,
  `CREATE TABLE IF NOT EXISTS witness_identity.closed (
    "id" text PRIMARY KEY,
    "final" boolean NOT NULL)`,

  // Made with the identity's id, as Witness makes its own, so that the same
  // address on two identities does not show.
  `CREATE OR REPLACE FUNCTION witness_identity.address_hash(id text, address text) RETURNS text
   LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
     SELECT encode(sha256(convert_to(id || ' ' || lower(address), 'UTF8')), 'hex') $$`,
  // Which second factor it is, and nothing that helps to use it.
  `CREATE OR REPLACE FUNCTION witness_identity.factor(type text, id text, secret text) RETURNS text
   LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
     SELECT type || ':' || encode(sha256(convert_to(id || ' ' || coalesce(secret, ''), 'UTF8')), 'hex') $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.is_ours(realm_id text) RETURNS boolean
   LANGUAGE sql STABLE ${DEFINER} AS $$
     SELECT EXISTS (SELECT 1 FROM public.realm r JOIN witness_identity.state s ON s."realm" = r."name"
                    WHERE r."id" = is_ours.realm_id) $$`,
  // The steps of every way to sign in, and what is asked of everybody.
  `CREATE OR REPLACE FUNCTION witness_identity.rules() RETURNS text LANGUAGE sql STABLE ${DEFINER} AS $$
     SELECT encode(sha256(convert_to(concat_ws('|',
       r."browser_flow", r."registration_flow", r."direct_grant_flow", r."reset_credentials_flow",
       (SELECT string_agg(concat_ws(',', e."id", e."flow_id", e."authenticator", e."requirement",
                                    e."priority", e."auth_flow_id"), ';' ORDER BY e."id")
        FROM public.authentication_execution e WHERE e."realm_id" = r."id"),
       (SELECT string_agg(concat_ws(',', a."alias", a."enabled", a."default_action"), ';' ORDER BY a."alias")
        FROM public.required_action_provider a WHERE a."realm_id" = r."id")), 'UTF8')), 'hex')
     FROM public.realm r JOIN witness_identity.state s ON s."realm" = r."name" $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.reset_is_strict(realm text) RETURNS boolean
   LANGUAGE sql STABLE ${DEFINER} AS $$ ${resetIsStrict('reset_is_strict.realm')} $$`,

  // What changed. Whoever changes it need not wait: see `heard`.
  `CREATE OR REPLACE FUNCTION witness_identity.note_identity() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   DECLARE found public.user_entity := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
   BEGIN
     IF witness_identity.is_ours(found."realm_id") THEN
       -- Opened again by an administrator, and not only left open by a transaction that failed.
       IF TG_OP = 'UPDATE' THEN
         IF NEW."enabled" AND NOT OLD."enabled" THEN
           DELETE FROM witness_identity.closed WHERE "id" = found."id";
         END IF;
       END IF;
       INSERT INTO witness_identity.change ("id") VALUES (found."id");
     END IF;
     RETURN NULL;
   END $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.note_part() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   DECLARE whose text := CASE WHEN TG_OP = 'DELETE' THEN OLD."user_id" ELSE NEW."user_id" END;
   BEGIN
     INSERT INTO witness_identity.change ("id")
     SELECT u."id" FROM public.user_entity u
     WHERE u."id" = whose AND witness_identity.is_ours(u."realm_id");
     RETURN NULL;
   END $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.note_rules() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   BEGIN
     INSERT INTO witness_identity.change ("id") VALUES (NULL);
     RETURN NULL;
   END $$`,
  // Whether Witness takes changes from here, and the archive from Witness. While
  // they do not, nothing that they have to know may change.
  `CREATE OR REPLACE FUNCTION witness_identity.heard() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   DECLARE late timestamptz := clock_timestamp() - interval '${HEARD_WITHIN_S} seconds';
   BEGIN
     IF NOT EXISTS (SELECT 1 FROM witness_identity.state s WHERE s."marked_at" > late)
        OR EXISTS (SELECT 1 FROM witness_identity.change c WHERE c."at" < late) THEN
       RAISE EXCEPTION 'Witness is not taking changes to its security archive, so this one was refused.';
     END IF;
     RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
   END $$`,
  // Holds a lock that Witness can see, as it cannot see what is not committed.
  `CREATE OR REPLACE FUNCTION witness_identity.close_first() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   BEGIN
     IF witness_identity.is_ours(OLD."realm_id") THEN
       PERFORM pg_advisory_xact_lock(${lockOf('OLD."id"')});
       FOR attempt IN 1..${CLOSE_WITHIN_S * 10} LOOP
         EXIT WHEN EXISTS (SELECT 1 FROM witness_identity.closed c WHERE c."id" = OLD."id" AND c."final");
         IF attempt = ${CLOSE_WITHIN_S * 10} THEN
           RAISE EXCEPTION 'Witness could not put it in the security archive that this identity is closed, so it was not.';
         END IF;
         PERFORM pg_sleep(0.1);
       END LOOP;
     END IF;
     RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
   END $$`,
  ...NOTES.map(([table, name, when, what]) => trigger(table, name, `AFTER ${when}`, what)),

  // What the running service may ask. Nothing here says who anybody is.
  `CREATE OR REPLACE FUNCTION witness_identity.problem(environment text, realm text, binding uuid)
   RETURNS text LANGUAGE plpgsql ${DEFINER} AS $$
   DECLARE here witness_identity.state;
   BEGIN
     SELECT * INTO here FROM witness_identity.state;
     IF NOT FOUND THEN RETURN 'not_settled'; END IF;
     IF here."environment" <> environment OR here."realm" <> realm THEN RETURN 'elsewhere'; END IF;
     IF here."system_identifier" IS DISTINCT FROM (SELECT c."system_identifier"::text FROM pg_control_system() c)
        OR here."database_oid" IS DISTINCT FROM (SELECT d."oid"::bigint FROM pg_database d WHERE d."datname" = current_database())
        OR here."table_oid" IS DISTINCT FROM 'witness_identity.state'::regclass::oid::bigint
        OR here."binding" <> binding THEN RETURN 'not_settled'; END IF;
     RETURN NULL;
   END $$`,
  // Takes the next mark. The one before may have been taken here and not there.
  `CREATE OR REPLACE FUNCTION witness_identity.advance(
     environment text, realm text, binding uuid, next bigint, segment bigint)
   RETURNS text LANGUAGE plpgsql ${DEFINER} AS $$
   DECLARE
     found text;
     here bigint;
   BEGIN
     SELECT s."mark" INTO here FROM witness_identity.state s FOR UPDATE;
     found := witness_identity.problem(environment, realm, binding);
     IF found IS NOT NULL THEN RETURN found; END IF;
     IF here < next - 1 THEN RETURN 'older'; END IF;
     IF here > next THEN RETURN 'newer'; END IF;
     UPDATE witness_identity.state s SET "mark" = next, "marked_at" = clock_timestamp(), "segment" = advance.segment;
     -- The right copy, and so marked. But whoever has a mailbox would get past a second factor.
     IF NOT witness_identity.reset_is_strict(realm) THEN RETURN 'weak_reset'; END IF;
     RETURN NULL;
   END $$`,
  // Whether a sign-in took place here, and not at a Keycloak with another database.
  `CREATE OR REPLACE FUNCTION witness_identity.vouches(session text, subject text) RETURNS boolean
   LANGUAGE sql STABLE ${DEFINER} AS $$
     SELECT EXISTS (
       SELECT 1 FROM public.offline_user_session o
       JOIN public.user_entity u ON u."id" = o."user_id" AND u."enabled"
       JOIN public.realm r ON r."id" = u."realm_id" AND r."id" = o."realm_id"
       JOIN witness_identity.state s ON s."realm" = r."name"
       WHERE o."user_session_id" = session AND o."user_id" = subject AND o."offline_flag" = '0'
         AND NOT EXISTS (SELECT 1 FROM witness_identity.closed c WHERE c."id" = u."id")) $$`,
  // All from one moment, so that what is said last of one is the latest.
  `CREATE OR REPLACE FUNCTION witness_identity.changes() RETURNS TABLE (
     sequences bigint[], id text, enabled boolean, removed boolean, address_hash text,
     second_factors text[], second_factor_required boolean, rules text, at timestamptz)
   LANGUAGE sql STABLE ${DEFINER} AS $$
     SELECT c.sequences, c."id",
       coalesce(u."enabled", false) AND NOT EXISTS (SELECT 1 FROM witness_identity.closed x WHERE x."id" = c."id"),
       u."id" IS NULL, witness_identity.address_hash(u."id", u."email"),
       ARRAY(SELECT witness_identity.factor(f."type", f."id", f."secret_data") FROM public.credential f
             WHERE f."user_id" = c."id" AND f."type" IN (${SECOND_FACTORS}) ORDER BY 1),
       EXISTS (SELECT 1 FROM public.user_required_action q
               WHERE q."user_id" = c."id" AND q."required_action" IN (${SECOND_FACTOR_ACTIONS})),
       CASE WHEN c."id" IS NULL THEN witness_identity.rules() END, c.at
     FROM (SELECT array_agg(n."sequence") AS sequences, n."id", max(n."at") AS at
           FROM (SELECT * FROM witness_identity.change ORDER BY "sequence" LIMIT 500) n GROUP BY n."id") c
     LEFT JOIN public.user_entity u ON u."id" = c."id" $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.forget(sequences bigint[]) RETURNS void
   LANGUAGE sql ${DEFINER} AS $$
     DELETE FROM witness_identity.change WHERE "sequence" = ANY (sequences) $$`,
  // Those that Keycloak is about to close, and waits to.
  `CREATE OR REPLACE FUNCTION witness_identity.closing() RETURNS SETOF text
   LANGUAGE sql VOLATILE ${DEFINER} AS $$
     SELECT u."id"::text FROM public.user_entity u
     WHERE ${lockOf('u."id"')} IN (
       SELECT (l."classid"::bigint << 32) | l."objid"::bigint FROM pg_locks l
       WHERE l."locktype" = 'advisory' AND l."objsubid" = 1 AND l."granted"
         AND l."database" = (SELECT d."oid" FROM pg_database d WHERE d."datname" = current_database()))
       AND NOT EXISTS (SELECT 1 FROM witness_identity.closed c WHERE c."id" = u."id" AND c."final") $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.set_closed(id text, final boolean) RETURNS void
   LANGUAGE sql ${DEFINER} AS $$
     INSERT INTO witness_identity.closed AS c ("id", "final") VALUES (id, final)
     ON CONFLICT ("id") DO UPDATE SET "final" = c."final" OR excluded."final" $$`,
  `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA witness_identity FROM PUBLIC`,
  // Keycloak's own role runs the triggers, whose functions were just taken from it too.
  // PostgreSQL asks for that right when a trigger is made, not when it fires.
];

const FOR_THE_SERVICE = [
  'advance(text, text, uuid, bigint, bigint)',
  'vouches(text, text)',
  'changes()',
  'forget(bigint[])',
  'closing()',
  'set_closed(text, boolean)',
];

/** Without what makes Keycloak wait or refuses it, which is only for one in use: see `guard`. */
export async function installSchema(tx: ProviderDb): Promise<void> {
  for (const statement of STATEMENTS) await tx.$executeRawUnsafe(statement);
  for (const [table, name] of GUARDS) {
    await tx.$executeRawUnsafe(
      `DROP TRIGGER IF EXISTS witness_identity_${name} ON public.${table}`,
    );
  }
}

/** From here Keycloak changes nothing that matters unless Witness hears of it. */
export async function guard(tx: ProviderDb): Promise<void> {
  for (const [table, name, when, what] of GUARDS) {
    await tx.$executeRawUnsafe(trigger(table, name, `BEFORE ${when}`, what));
  }
}

/** Everybody and the rules, as if all had changed: from then on Witness knows each. */
export async function noteEverything(tx: ProviderDb, realmId: string): Promise<void> {
  await tx.$executeRaw`DELETE FROM witness_identity.change`;
  await tx.$executeRaw`INSERT INTO witness_identity.change ("id") VALUES (NULL)`;
  await tx.$executeRaw`
    INSERT INTO witness_identity.change ("id")
    SELECT "id" FROM public.user_entity WHERE "realm_id" = ${realmId}`;
}

/** Whether a reset link lets nobody past a second factor, or lets them replace it. */
export async function isResetStrict(db: ProviderDb, realm: string): Promise<boolean> {
  const [row] = await db.$queryRawUnsafe<{ strict: boolean }[]>(
    `SELECT (${resetIsStrict('$1')}) AS "strict"`,
    realm,
  );
  return row?.strict === true;
}

/** Says that this is the copy Witness relies on. Only at the end of an enrolment or a recovery. */
export async function bind(tx: ProviderDb, binding: string): Promise<void> {
  await tx.$executeRawUnsafe(
    `UPDATE witness_identity.state SET ${SEAL}, "binding" = $1::uuid, "mark" = 0, "marked_at" = NULL`,
    binding,
  );
}

export async function isSealed(tx: ProviderDb): Promise<boolean> {
  const [row] = await tx.$queryRawUnsafe<{ sealed: boolean }[]>(
    `SELECT count(*) > 0 AS "sealed" FROM witness_identity.state
     WHERE ${SEAL.trim().replaceAll(',\n', ' AND\n')}`,
  );
  return row?.sealed ?? false;
}

/** Who may connect: Keycloak, and the running service as a role of its own that owns nothing. */
export async function openToKeycloak(tx: ProviderDb, serviceUrl: string): Promise<void> {
  const url = new URL(serviceUrl);
  const [name, password] = [decodeURIComponent(url.username), decodeURIComponent(url.password)];
  const [found] = await tx.$queryRaw<{ privileged: boolean }[]>`
    SELECT r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
        OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid)
        OR EXISTS (SELECT 1 FROM pg_database d WHERE d.datdba = r.oid) AS "privileged"
    FROM pg_roles r WHERE r.rolname = ${name}`;
  if (found?.privileged === true) {
    throw new EvidenceRefusedError(
      'WITNESS_IDENTITY_DATABASE_URL has a role that may do more than Witness needs. Name one ' +
        'that is used for nothing else: it is made if there is none.',
    );
  }
  const [{ role, secret, database, owner }] = await tx.$queryRaw<
    [{ role: string; secret: string; database: string; owner: string }]
  >`SELECT quote_ident(${name}) AS "role", quote_literal(${password}) AS "secret",
           quote_ident(datname) AS "database", quote_ident(pg_get_userbyid(datdba)) AS "owner"
    FROM pg_database WHERE datname = current_database()`;
  const verb = found === undefined ? 'CREATE' : 'ALTER';
  await tx.$executeRawUnsafe(`${verb} ROLE ${role} LOGIN PASSWORD ${secret}`);
  await tx.$executeRawUnsafe(`REVOKE CONNECT ON DATABASE ${database} FROM PUBLIC`);
  await tx.$executeRawUnsafe(`GRANT CONNECT ON DATABASE ${database} TO ${role}, ${owner}`);
  await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA witness_identity TO ${role}`);
  for (const signature of FOR_THE_SERVICE) {
    await tx.$executeRawUnsafe(
      `GRANT EXECUTE ON FUNCTION witness_identity.${signature} TO ${role}`,
    );
  }
}

export interface ProviderState {
  readonly environment: string;
  readonly realm: string;
  readonly binding: string;
  readonly mark: bigint;
  readonly markedAt: Date | null;
  readonly segment: bigint;
  readonly backupId: string | null;
  readonly sealed: boolean;
  /** The server has run without a break since the last mark, so nothing was put back since. */
  readonly unbroken: boolean;
}

/** Null where Witness never was. */
export async function readState(db: ProviderDb): Promise<ProviderState | null> {
  const [there] = await db.$queryRaw<{ found: boolean }[]>`
    SELECT to_regclass('witness_identity.state') IS NOT NULL AS "found"`;
  if (there?.found !== true) return null;
  const [row] = await db.$queryRaw<Omit<ProviderState, 'sealed'>[]>`
    SELECT "environment", "realm", "binding"::text, "mark", "marked_at" AS "markedAt", "segment",
           "backup_id"::text AS "backupId",
           coalesce("marked_at" > pg_postmaster_start_time(), false) AS "unbroken"
    FROM witness_identity.state`;
  return row === undefined ? null : { ...row, sealed: await isSealed(db) };
}

/** Refuses a database that is not Keycloak's, or of a release this was not tried with. */
export async function requireKeycloak(db: ProviderDb, realm: string): Promise<{ id: string }> {
  const [there] = await db.$queryRaw<{ found: boolean }[]>`
    SELECT to_regclass('public.migration_model') IS NOT NULL
       AND to_regclass('public.user_entity') IS NOT NULL
       AND to_regclass('public.offline_user_session') IS NOT NULL AS "found"`;
  if (there?.found !== true) {
    throw new EvidenceRefusedError('That is not a database of Keycloak.');
  }
  const [model] = await db.$queryRaw<{ version: string }[]>`
    SELECT "version" FROM public.migration_model ORDER BY "update_time" DESC LIMIT 1`;
  if (!KEYCLOAK_VERSION.test(model?.version ?? '')) {
    throw new EvidenceRefusedError(
      `That database is of Keycloak ${model?.version ?? '(unknown)'}. This was only tried with 26.0.`,
    );
  }
  const [found] = await db.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM public.realm WHERE "name" = ${realm}`;
  if (found === undefined) {
    throw new EvidenceRefusedError(`That Keycloak has no realm '${realm}'.`);
  }
  return found;
}
