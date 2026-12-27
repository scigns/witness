/**
 * Whether this worker may read the database and write to the graph.
 *
 * It asks what the API asks: the migrations have to be the ones it was built
 * for, and the database has to be the current one, enrolled, settled, and
 * vouched for lately by the security archive
 * (docs/operations/DATABASE_RELEASE_GATES.md). When it cannot tell, it may not.
 */

import { createHash } from 'node:crypto';

import type pg from 'pg';

/**
 * Of every migration in `services/api-gateway/prisma/migrations`, by name and
 * content. `access.test.ts` fails when there is another one: look at what it
 * does to the tables read here, and then change this.
 */
export const MIGRATIONS_DIGEST = '5883f5314606e5ca2edf26c07a679f4b687589c05e225db00ffe44da1129e5fe';

export function digestOf(migrations: readonly { name: string; checksum: string }[]): string {
  const lines = migrations.map(({ name, checksum }) => `${name} ${checksum}\n`).sort();
  return createHash('sha256').update(lines.join('')).digest('hex');
}

export interface Access {
  /** False only for a developer's own database. */
  readonly deployed: boolean;
  readonly environment: string;
  readonly maxLagMinutes: number;
}

/** Null when it may. */
export async function whyNot(pool: pg.Pool, access: Access): Promise<string | null> {
  const applied = await pool.query<{ name: string; checksum: string; finished: boolean }>(
    `SELECT "migration_name" AS name, "checksum" AS checksum, "finished_at" IS NOT NULL AS finished
     FROM "_prisma_migrations" WHERE "rolled_back_at" IS NULL`,
  );
  if (!applied.rows.every(({ finished }) => finished)) return 'a migration did not finish';
  if (digestOf(applied.rows) !== MIGRATIONS_DIGEST)
    return 'its migrations are from another release';
  if (!access.deployed) return null;
  const { rows } = await pool.query<{ problem: string | null }>(
    `SELECT "witness_access_problem"($1::text, $2::int * interval '1 minute') AS problem`,
    [access.environment, access.maxLagMinutes],
  );
  return rows[0] === undefined ? 'it did not answer' : rows[0].problem;
}

/** After a recovery the graph is from another state, and only a rebuild puts that right. */
export async function graphIsStale(pool: pg.Pool): Promise<boolean> {
  const { rows } = await pool.query(
    'SELECT 1 FROM "security_journal_state" WHERE "graph_stale_since" IS NOT NULL',
  );
  return rows.length > 0;
}
