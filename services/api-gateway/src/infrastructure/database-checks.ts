/**
 * Whether this API may serve the database it is connected to.
 *
 * Two mistakes would each let a revoked sign-in back in without anybody
 * noticing: running an API against a database from another release, and serving
 * a restored backup before what was revoked since is applied to it. Neither
 * shows in an ordinary health check. So the API asks before it starts, refuses
 * when in doubt, and `/ready` asks again while it runs
 * (docs/operations/DATABASE_RELEASE_GATES.md).
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;

const MIGRATIONS = fileURLToPath(new URL('../../prisma/migrations', import.meta.url));

interface Migration {
  readonly name: string;
  readonly checksum: string;
}

/** Its message names migrations and nothing else, so it can be logged. */
export class DatabaseNotUsableError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`This API does not serve this database.\n  - ${problems.join('\n  - ')}`);
    this.name = 'DatabaseNotUsableError';
  }
}

/** The migrations this build was made for, with the checksum Prisma records. */
export function shippedMigrations(directory = MIGRATIONS): Migration[] {
  return readdirSync(directory)
    .map((name) => ({ name, file: join(directory, name, 'migration.sql') }))
    .filter(({ file }) => existsSync(file))
    .map(({ name, file }) => ({
      name,
      checksum: createHash('sha256').update(readFileSync(file)).digest('hex'),
    }));
}

/** Exactly the migrations of this build, all finished. An older or newer database is neither. */
export async function migrationProblems(
  db: Db,
  shipped: readonly Migration[] = shippedMigrations(),
): Promise<string[]> {
  if (!(await exists(db, '_prisma_migrations'))) return ['No migration has been applied to it.'];
  const recorded = await db.$queryRaw<(Migration & { finished: boolean })[]>`
    SELECT "migration_name" AS "name", "checksum", "finished_at" IS NOT NULL AS "finished"
    FROM "_prisma_migrations" WHERE "rolled_back_at" IS NULL`;
  const expected = new Map(shipped.map(({ name, checksum }) => [name, checksum]));
  const applied = new Set(recorded.map(({ name }) => name));
  return [
    ...shipped
      .filter(({ name }) => !applied.has(name))
      .map(({ name }) => `It is older: migration ${name} has not been applied.`),
    ...recorded.flatMap(({ name, checksum, finished }) => {
      if (!expected.has(name)) return [`It is newer: this API does not know migration ${name}.`];
      if (!finished) return [`Migration ${name} did not finish.`];
      if (expected.get(name) !== checksum) return [`Migration ${name} is not the one applied.`];
      return [];
    }),
  ];
}

/**
 * Whether this is the database that was last sealed, and not a copy. PostgreSQL
 * gives a table another id whenever it is created, which a restore from a dump
 * does. A copy of the server's own files is not recognised.
 */
export async function sealProblems(db: Db): Promise<string[]> {
  if (await exists(db, 'database_seal')) {
    const seals = await db.$queryRaw<unknown[]>`
      SELECT 1 FROM "database_seal"
      WHERE "system_identifier" = (SELECT "system_identifier"::text FROM pg_control_system())
        AND "database_oid" = (SELECT "oid"::bigint FROM pg_database WHERE "datname" = current_database())
        AND "table_oid" = '"database_seal"'::regclass::oid::bigint`;
    if (seals.length === 1) return [];
  }
  return ['It was restored from a backup, or held accounts before this check, and is not settled.'];
}

/** Says that it may be served. Only for the end of `settleRestoredDatabase`. */
export async function sealDatabase(tx: Db): Promise<void> {
  await tx.$executeRaw`DELETE FROM "database_seal"`;
  await tx.$executeRaw`
    INSERT INTO "database_seal" ("system_identifier", "database_oid", "table_oid")
    SELECT (SELECT "system_identifier"::text FROM pg_control_system()),
           (SELECT "oid"::bigint FROM pg_database WHERE "datname" = current_database()),
           '"database_seal"'::regclass::oid::bigint`;
}

/** The seal matters where there are real accounts, so not to a developer's own copy. */
export async function databaseProblems(db: Db, profile: string): Promise<string[]> {
  const problems = await migrationProblems(db);
  if (problems.length > 0 || profile === 'development') return problems;
  return sealProblems(db);
}

export async function assertDatabaseUsable(db: Db, profile: string): Promise<void> {
  const problems = await databaseProblems(db, profile);
  if (problems.length > 0) throw new DatabaseNotUsableError(problems);
}

async function exists(db: Db, table: string): Promise<boolean> {
  const [row] = await db.$queryRaw<{ found: boolean }[]>`
    SELECT to_regclass(quote_ident(${table})) IS NOT NULL AS "found"`;
  return row?.found ?? false;
}
