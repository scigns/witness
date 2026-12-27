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
 * - `announced`: transactions that may change an address, a second factor or the
 *   rules, because the archive has that they are about to. What came of it is
 *   there seconds later. If this host is lost in between, nobody can tell, and
 *   the archive says so.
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

/** How long Keycloak waits for the archive. More than a confirmation takes. */
const WAIT_S = 14;
/** In place of an identity's id, for the rules that hold for everybody. */
export const RULES_ID = 'rules';

/** As Keycloak names them, in its tables. */
export const SECOND_FACTOR_TYPES = ['otp', 'webauthn'];
const SECOND_FACTORS = SECOND_FACTOR_TYPES.map((type) => `'${type}'`).join(', ');
const SECOND_FACTOR_ACTIONS = `'CONFIGURE_TOTP', 'webauthn-register'`;

const closeLock = (id: string) => `hashtextextended(${id}, 20261227)`;
const changeLock = (id: string) => `hashtextextended(${id}, 20261228)`;
/** Of the realm, what has nothing to do with who gets in. */
const NO_RULE = `ARRAY['not_before', 'login_theme', 'account_theme', 'admin_theme', 'email_theme',
  'default_locale', 'internationalization_enabled', 'events_enabled', 'events_expiration',
  'admin_events_enabled', 'admin_events_details_enabled']`;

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
const RULE_CHANGED = `(to_jsonb(OLD) - ${NO_RULE}) IS DISTINCT FROM (to_jsonb(NEW) - ${NO_RULE})`;
const ROW_CHANGED = `OLD.* IS DISTINCT FROM NEW.*`;

/** What Witness wants to hear of: identities, their second factors, and the rules. */
const PARTS = (does: string, prefix: string): Trigger[] => [
  ['credential', `${prefix}_added`, `INSERT WHEN (${OF_A_FACTOR('NEW')})`, does],
  ['credential', `${prefix}_changed`, `UPDATE WHEN (${FACTOR_CHANGED})`, does],
  ['credential', `${prefix}_removed`, `DELETE WHEN (${OF_A_FACTOR('OLD')})`, does],
  ['user_required_action', `${prefix}_added`, `INSERT WHEN (${OF_AN_ACTION('NEW')})`, does],
  ['user_required_action', `${prefix}_removed`, `DELETE WHEN (${OF_AN_ACTION('OLD')})`, does],
];
const RULES = (does: string, name: string): Trigger[] => [
  ['realm', name, `UPDATE WHEN (${RULE_CHANGED})`, does],
  ...[
    ...['realm_attribute', 'authentication_execution', 'authenticator_config_entry'],
    ...['required_action_provider', 'required_action_config', 'client_auth_flow_bindings'],
  ].flatMap((table): Trigger[] => [
    [table, name, 'INSERT OR DELETE', does],
    [table, `${name}_changed`, `UPDATE WHEN (${ROW_CHANGED})`, does],
  ]),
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
  ['user_entity', 'announces', `UPDATE WHEN (${ADDRESS_CHANGED})`, 'announce_identity'],
  ...PARTS('announce_identity', 'announces'),
  ...RULES('announce_rules', 'announces'),
];

const SCHEMA = [
  `CREATE SCHEMA IF NOT EXISTS witness_identity`,
  `REVOKE ALL ON SCHEMA witness_identity FROM PUBLIC`,
];
const STATEMENTS = [
  ...SCHEMA,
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
    -- Or 'rules'. Only which one: what it is now is looked up when it is taken.
    "id" text NOT NULL,
    -- It was made just then, and nobody else can see it before that is done.
    "born" boolean NOT NULL DEFAULT false,
    "at" timestamptz NOT NULL DEFAULT clock_timestamp())`,
  `CREATE TABLE IF NOT EXISTS witness_identity.closed (
    "id" text PRIMARY KEY,
    "final" boolean NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS witness_identity.announced (
    "id" text NOT NULL,
    "transaction" text NOT NULL,
    "at" timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY ("id", "transaction"))`,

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
  // The steps of every way to sign in, what is asked of everybody, and the policies.
  `CREATE OR REPLACE FUNCTION witness_identity.rules() RETURNS text LANGUAGE sql STABLE ${DEFINER} AS $$
     SELECT encode(sha256(convert_to(jsonb_build_array(
       to_jsonb(r) - ${NO_RULE},
       (SELECT jsonb_agg(to_jsonb(a) ORDER BY a."name") FROM public.realm_attribute a WHERE a."realm_id" = r."id"),
       (SELECT jsonb_agg(to_jsonb(e) ORDER BY e."id") FROM public.authentication_execution e WHERE e."realm_id" = r."id"),
       (SELECT jsonb_agg(to_jsonb(v) ORDER BY v."authenticator_id", v."name") FROM public.authenticator_config_entry v
        JOIN public.authenticator_config c ON c."id" = v."authenticator_id" WHERE c."realm_id" = r."id"),
       (SELECT jsonb_agg(to_jsonb(p) ORDER BY p."id") FROM public.required_action_provider p WHERE p."realm_id" = r."id"),
       (SELECT jsonb_agg(to_jsonb(v) ORDER BY v."required_action_id", v."name") FROM public.required_action_config v
        JOIN public.required_action_provider p ON p."id" = v."required_action_id" WHERE p."realm_id" = r."id"),
       (SELECT jsonb_agg(to_jsonb(b) ORDER BY b."client_id", b."binding_name") FROM public.client_auth_flow_bindings b
        JOIN public.client c ON c."id" = b."client_id" WHERE c."realm_id" = r."id"))::text, 'UTF8')), 'hex')
     FROM public.realm r JOIN witness_identity.state s ON s."realm" = r."name" $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.reset_is_strict(realm text) RETURNS boolean
   LANGUAGE sql STABLE ${DEFINER} AS $$ ${resetIsStrict('reset_is_strict.realm')} $$`,

  // What changed, for Witness to look up.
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
       INSERT INTO witness_identity.change ("id", "born") VALUES (found."id", TG_OP = 'INSERT');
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
  // Whether a row of one of the tables with rules is of this realm.
  `CREATE OR REPLACE FUNCTION witness_identity.is_our_rule(kind text, found jsonb) RETURNS boolean
   LANGUAGE sql STABLE ${DEFINER} AS $$
     SELECT witness_identity.is_ours(CASE kind
       WHEN 'realm' THEN found ->> 'id'
       WHEN 'authenticator_config_entry' THEN
         (SELECT c."realm_id" FROM public.authenticator_config c WHERE c."id" = found ->> 'authenticator_id')
       WHEN 'required_action_config' THEN
         (SELECT p."realm_id" FROM public.required_action_provider p WHERE p."id" = found ->> 'required_action_id')
       WHEN 'client_auth_flow_bindings' THEN
         (SELECT c."realm_id" FROM public.client c WHERE c."id" = found ->> 'client_id')
       ELSE found ->> 'realm_id' END) $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.note_rules() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   BEGIN
     IF witness_identity.is_our_rule(TG_TABLE_NAME, CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END) THEN
       INSERT INTO witness_identity.change ("id") VALUES ('${RULES_ID}');
     END IF;
     RETURN NULL;
   END $$`,
  // Waits until the archive has that this transaction is about to change it.
  // Witness sees the lock, as it cannot see what is not committed.
  `CREATE OR REPLACE FUNCTION witness_identity.announce(id text) RETURNS void
   LANGUAGE plpgsql ${DEFINER} AS $$
   DECLARE mine text := pg_current_xact_id()::xid::text;
   BEGIN
     PERFORM pg_advisory_xact_lock(${changeLock('announce.id')});
     FOR attempt IN 1..${WAIT_S * 10} LOOP
       IF EXISTS (SELECT 1 FROM witness_identity.announced a WHERE a."id" = announce.id AND a."transaction" = mine) THEN
         RETURN;
       END IF;
       PERFORM pg_sleep(0.1);
     END LOOP;
     RAISE EXCEPTION 'Witness could not put it in the security archive that this is about to change, so it was not changed.';
   END $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.announce_identity() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   DECLARE
     found jsonb := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
     whose text := coalesce(found ->> 'user_id', found ->> 'id');
   BEGIN
     -- One that is only being made has nothing yet that could be lost.
     IF EXISTS (SELECT 1 FROM public.user_entity u WHERE u."id" = whose AND witness_identity.is_ours(u."realm_id"))
        AND NOT EXISTS (SELECT 1 FROM witness_identity.change c WHERE c."id" = whose AND c."born"
                        AND c."xmin"::text = pg_current_xact_id()::xid::text) THEN
       PERFORM witness_identity.announce(whose);
     END IF;
     RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
   END $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.announce_rules() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   BEGIN
     IF witness_identity.is_our_rule(TG_TABLE_NAME, CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END) THEN
       PERFORM witness_identity.announce('${RULES_ID}');
     END IF;
     RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
   END $$`,
  // The same for closing one, which Witness does on its own side first.
  `CREATE OR REPLACE FUNCTION witness_identity.close_first() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   BEGIN
     IF witness_identity.is_ours(OLD."realm_id") THEN
       PERFORM pg_advisory_xact_lock(${closeLock('OLD."id"')});
       FOR attempt IN 1..${WAIT_S * 10} LOOP
         EXIT WHEN EXISTS (SELECT 1 FROM witness_identity.closed c WHERE c."id" = OLD."id" AND c."final");
         IF attempt = ${WAIT_S * 10} THEN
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
  `CREATE OR REPLACE FUNCTION witness_identity.locks() RETURNS TABLE ("key" bigint, "pid" int)
   LANGUAGE sql VOLATILE ${DEFINER} AS $$
     SELECT (l."classid"::bigint << 32) | l."objid"::bigint, l."pid" FROM pg_locks l
     WHERE l."locktype" = 'advisory' AND l."objsubid" = 1 AND l."granted"
       AND l."database" = (SELECT d."oid" FROM pg_database d WHERE d."datname" = current_database()) $$`,
  // All from one moment, so that what is said last of one is the latest. Without those that
  // are being changed: a lock goes only once its transaction can be seen, so it is asked first.
  `CREATE OR REPLACE FUNCTION witness_identity.changes() RETURNS TABLE (
     sequences bigint[], id text, enabled boolean, removed boolean, address_hash text,
     second_factors text[], second_factor_required boolean, rules text, at timestamptz)
   LANGUAGE plpgsql VOLATILE ${DEFINER} AS $$
   #variable_conflict use_column
   DECLARE busy bigint[] := ARRAY(SELECT l."key" FROM witness_identity.locks() l);
   BEGIN
     RETURN QUERY SELECT c.sequences, c."id",
       coalesce(u."enabled", false) AND NOT EXISTS (SELECT 1 FROM witness_identity.closed x WHERE x."id" = c."id"),
       u."id" IS NULL, witness_identity.address_hash(u."id", u."email"),
       ARRAY(SELECT witness_identity.factor(f."type", f."id", f."secret_data") FROM public.credential f
             WHERE f."user_id" = c."id" AND f."type" IN (${SECOND_FACTORS}) ORDER BY 1),
       EXISTS (SELECT 1 FROM public.user_required_action q
               WHERE q."user_id" = c."id" AND q."required_action" IN (${SECOND_FACTOR_ACTIONS})),
       CASE WHEN c."id" = '${RULES_ID}' THEN witness_identity.rules() END, c.at
     FROM (SELECT array_agg(n."sequence") AS sequences, n."id", max(n."at") AS at
           FROM (SELECT * FROM witness_identity.change w WHERE ${changeLock('w."id"')} <> ALL (busy)
                 ORDER BY w."sequence" LIMIT 500) n GROUP BY n."id") c
     LEFT JOIN public.user_entity u ON u."id" = c."id";
   END $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.forget(sequences bigint[]) RETURNS void
   LANGUAGE sql ${DEFINER} AS $$
     DELETE FROM witness_identity.change WHERE "sequence" = ANY (sequences) $$`,
  // Those that Keycloak is about to close, and waits to.
  `CREATE OR REPLACE FUNCTION witness_identity.closing() RETURNS SETOF text
   LANGUAGE sql VOLATILE ${DEFINER} AS $$
     SELECT u."id"::text FROM public.user_entity u
     WHERE ${closeLock('u."id"')} IN (SELECT l."key" FROM witness_identity.locks() l)
       AND NOT EXISTS (SELECT 1 FROM witness_identity.closed c WHERE c."id" = u."id" AND c."final") $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.set_closed(id text, final boolean) RETURNS void
   LANGUAGE sql ${DEFINER} AS $$
     INSERT INTO witness_identity.closed AS c ("id", "final") VALUES (id, final)
     ON CONFLICT ("id") DO UPDATE SET "final" = c."final" OR excluded."final" $$`,
  // Those that Keycloak is about to change, and waits to, each with its transaction.
  `CREATE OR REPLACE FUNCTION witness_identity.changing() RETURNS TABLE ("id" text, "transaction" text)
   LANGUAGE sql VOLATILE ${DEFINER} AS $$
     SELECT n."id", t."transactionid"::text
     FROM witness_identity.locks() l
     JOIN (SELECT u."id"::text FROM public.user_entity u UNION ALL SELECT '${RULES_ID}') n("id")
       ON ${changeLock('n."id"')} = l."key"
     JOIN pg_locks t ON t."pid" = l."pid" AND t."locktype" = 'transactionid' AND t."mode" = 'ExclusiveLock'
     WHERE NOT EXISTS (SELECT 1 FROM witness_identity.announced a
                       WHERE a."id" = n."id" AND a."transaction" = t."transactionid"::text) $$`,
  // So that it is looked up afterwards also if nothing comes of it.
  `CREATE OR REPLACE FUNCTION witness_identity.expect(id text) RETURNS void
   LANGUAGE sql ${DEFINER} AS $$ INSERT INTO witness_identity.change ("id") VALUES (expect.id) $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.set_announced(id text, transaction text) RETURNS void
   LANGUAGE sql ${DEFINER} AS $$
     DELETE FROM witness_identity.announced WHERE "at" < clock_timestamp() - interval '1 day';
     INSERT INTO witness_identity.announced ("id", "transaction") VALUES (id, transaction)
     ON CONFLICT DO NOTHING $$`,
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
  'changing()',
  'expect(text)',
  'set_announced(text, text)',
];

export async function makeSchema(tx: ProviderDb): Promise<void> {
  for (const statement of SCHEMA) await tx.$executeRawUnsafe(statement);
}

/** Without what makes Keycloak wait or refuses it, which is only for one in use: see `guard`. */
export async function installSchema(tx: ProviderDb): Promise<void> {
  for (const statement of STATEMENTS) await tx.$executeRawUnsafe(statement);
  for (const [table, name] of GUARDS) {
    await tx.$executeRawUnsafe(
      `DROP TRIGGER IF EXISTS witness_identity_${name} ON public.${table}`,
    );
  }
}

/** From here Keycloak changes nothing that matters before the archive knows of it. */
export async function guard(tx: ProviderDb): Promise<void> {
  for (const [table, name, when, what] of GUARDS) {
    await tx.$executeRawUnsafe(trigger(table, name, `BEFORE ${when}`, what));
  }
}

/** Whether all that follows and guards what happens there is in place and switched on. */
export async function isGuarded(db: ProviderDb): Promise<boolean> {
  const wanted = [...NOTES, ...GUARDS].map(([table, name]) => `${table} witness_identity_${name}`);
  const [{ count }] = await db.$queryRaw<[{ count: number }]>`
    SELECT count(*)::int AS "count" FROM pg_trigger t
    JOIN pg_class c ON c."oid" = t."tgrelid" AND c."relnamespace" = 'public'::regnamespace
    WHERE t."tgenabled" IN ('O', 'A') AND c."relname" || ' ' || t."tgname" = ANY (${wanted})`;
  return count === wanted.length;
}

/** What there is to know of an identity, as `witness_identity.changes` says it. */
export interface IdentityNow {
  readonly id: string;
  readonly enabled: boolean;
  readonly addressHash: string | null;
  readonly secondFactors: string[];
  readonly secondFactorRequired: boolean;
}

/** All of them at once, whatever Witness was told. */
export async function identitiesNow(
  db: ProviderDb,
  realmId: string,
): Promise<{ readonly identities: IdentityNow[]; readonly rules: string }> {
  const identities = await db.$queryRawUnsafe<IdentityNow[]>(
    `SELECT u."id", u."enabled" AND NOT EXISTS (
              SELECT 1 FROM witness_identity.closed x WHERE x."id" = u."id") AS "enabled",
            witness_identity.address_hash(u."id", u."email") AS "addressHash",
            ARRAY(SELECT witness_identity.factor(f."type", f."id", f."secret_data") FROM public.credential f
                  WHERE f."user_id" = u."id" AND f."type" IN (${SECOND_FACTORS}) ORDER BY 1) AS "secondFactors",
            EXISTS (SELECT 1 FROM public.user_required_action q
                    WHERE q."user_id" = u."id" AND q."required_action" IN (${SECOND_FACTOR_ACTIONS}))
              AS "secondFactorRequired"
     FROM public.user_entity u WHERE u."realm_id" = $1`,
    realmId,
  );
  const [{ rules }] = await db.$queryRaw<[{ rules: string }]>`
    SELECT witness_identity.rules() AS "rules"`;
  return { identities, rules };
}

/** Everybody and the rules, as if all had changed: from then on Witness knows each. */
export async function noteEverything(tx: ProviderDb, realmId: string): Promise<void> {
  await tx.$executeRaw`DELETE FROM witness_identity.change`;
  // A restored copy has another server's transactions, whose numbers come again.
  await tx.$executeRaw`DELETE FROM witness_identity.announced`;
  await tx.$executeRaw`INSERT INTO witness_identity.change ("id") VALUES (${RULES_ID})`;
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
