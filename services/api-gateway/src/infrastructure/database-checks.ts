/**
 * Whether this API may serve the database it is connected to.
 *
 * Two mistakes would each let a revoked sign-in back in without anybody
 * noticing: running an API against a database from another release, and serving
 * an old copy before what was revoked since is applied to it. Neither shows in
 * an ordinary health check. So the API asks before it starts, and `AccessGate`
 * keeps asking while it runs (docs/operations/DATABASE_RELEASE_GATES.md).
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

const PROBLEMS = {
  no_journal: 'Its security journal has no state.',
  superseded: 'The security archive holds a later history than this database: it is an old copy.',
  not_enrolled: 'It is not enrolled with a security archive.',
  other_environment: 'It belongs to another environment than WITNESS_ENVIRONMENT_ID.',
  not_settled: 'It was restored from a backup, or never sealed, and is not settled.',
  not_confirmed: 'The security archive has not confirmed lately that this is the current database.',
} as const;
export type AccessProblem = keyof typeof PROBLEMS;

/** What a deployment is, for a database to be asked whether it is for that one. */
export interface Deployment {
  readonly profile: string;
  readonly environment: string | null;
  /** Null leaves out whether the archive has been heard from lately. */
  readonly maxLagMinutes: number | null;
}

/** The database answers, so that the graph worker is told the same. */
export async function accessProblem(
  db: Db,
  { environment, maxLagMinutes }: Omit<Deployment, 'profile'>,
): Promise<AccessProblem | null> {
  if (!(await exists(db, 'security_journal_state'))) return 'no_journal';
  const [row] = await db.$queryRaw<{ problem: AccessProblem | null }[]>`
    SELECT "witness_access_problem"(
      ${environment}::text, ${maxLagMinutes}::int * interval '1 minute') AS "problem"`;
  return row === undefined ? 'no_journal' : row.problem;
}

/** Says that it may be served. Only for the end of an enrolment or a recovery. */
export async function sealDatabase(tx: Db): Promise<void> {
  await tx.$executeRaw`DELETE FROM "database_seal"`;
  await tx.$executeRaw`
    INSERT INTO "database_seal" ("system_identifier", "database_oid", "table_oid")
    SELECT (SELECT "system_identifier"::text FROM pg_control_system()),
           (SELECT "oid"::bigint FROM pg_database WHERE "datname" = current_database()),
           '"database_seal"'::regclass::oid::bigint`;
}

/** What else than its migrations matters where there are real accounts: not a developer's copy. */
export async function databaseProblems(db: Db, deployment: Deployment): Promise<string[]> {
  const problems = await migrationProblems(db);
  if (problems.length > 0 || deployment.profile === 'development') return problems;
  const problem = await accessProblem(db, deployment);
  return problem === null ? [] : [PROBLEMS[problem]];
}

export async function assertDatabaseUsable(db: Db, deployment: Deployment): Promise<void> {
  const problems = await databaseProblems(db, deployment);
  if (problems.length > 0) throw new DatabaseNotUsableError(problems);
}

async function exists(db: Db, table: string): Promise<boolean> {
  const [row] = await db.$queryRaw<{ found: boolean }[]>`
    SELECT to_regclass(quote_ident(${table})) IS NOT NULL AS "found"`;
  return row?.found ?? false;
}
