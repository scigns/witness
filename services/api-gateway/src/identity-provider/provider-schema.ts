/**
 * What Witness keeps in the identity provider's own database, in a schema that
 * Keycloak knows nothing of. It goes with every backup of that database.
 *
 * - `state`: which copy this is. A restored one is a new database with new
 *   tables, so its seal no longer fits, and one whose files were put back has
 *   an earlier mark than Witness does.
 * - `change`: identities that were disabled, deleted or given another address,
 *   written by a trigger in Keycloak's own transaction. Witness takes them from
 *   here to its security journal, and so off the host.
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
    "id" text NOT NULL,
    "enabled" boolean NOT NULL,
    "removed" boolean NOT NULL,
    "address_hash" text,
    "at" timestamptz NOT NULL DEFAULT clock_timestamp())`,

  // Made with the identity's id, as Witness makes its own, so that the same
  // address on two identities does not show.
  `CREATE OR REPLACE FUNCTION witness_identity.address_hash(id text, address text) RETURNS text
   LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
     SELECT encode(sha256(convert_to(id || ' ' || lower(address), 'UTF8')), 'hex') $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.note_change() RETURNS trigger
   LANGUAGE plpgsql ${DEFINER} AS $$
   DECLARE
     found public.user_entity := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
   BEGIN
     IF EXISTS (SELECT 1 FROM public.realm r JOIN witness_identity.state s ON s."realm" = r."name"
                WHERE r."id" = found."realm_id") THEN
       INSERT INTO witness_identity.change ("id", "enabled", "removed", "address_hash")
       VALUES (found."id", found."enabled" AND TG_OP <> 'DELETE', TG_OP = 'DELETE',
         CASE WHEN TG_OP <> 'DELETE' THEN witness_identity.address_hash(found."id", found."email") END);
     END IF;
     RETURN NULL;
   END $$`,
  `CREATE OR REPLACE TRIGGER witness_identity_changed AFTER UPDATE ON public.user_entity FOR EACH ROW
   WHEN (OLD."enabled" IS DISTINCT FROM NEW."enabled" OR lower(OLD."email") IS DISTINCT FROM lower(NEW."email"))
   EXECUTE FUNCTION witness_identity.note_change()`,
  `CREATE OR REPLACE TRIGGER witness_identity_removed AFTER DELETE ON public.user_entity FOR EACH ROW
   EXECUTE FUNCTION witness_identity.note_change()`,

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
       WHERE o."user_session_id" = session AND o."user_id" = subject AND o."offline_flag" = '0') $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.changes() RETURNS SETOF witness_identity.change
   LANGUAGE sql STABLE ${DEFINER} AS $$
     SELECT * FROM witness_identity.change ORDER BY "sequence" LIMIT 500 $$`,
  `CREATE OR REPLACE FUNCTION witness_identity.forget(sequences bigint[]) RETURNS void
   LANGUAGE sql ${DEFINER} AS $$
     DELETE FROM witness_identity.change WHERE "sequence" = ANY (sequences) $$`,
  `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA witness_identity FROM PUBLIC`,
  // Keycloak's own role runs the triggers, whose functions were just taken from it too.
  // PostgreSQL asks for that right when a trigger is made, not when it fires.
];

const FOR_THE_SERVICE = [
  'advance(text, text, uuid, bigint, bigint)',
  'vouches(text, text)',
  'changes()',
  'forget(bigint[])',
];

export async function installSchema(tx: ProviderDb): Promise<void> {
  for (const statement of STATEMENTS) await tx.$executeRawUnsafe(statement);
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
