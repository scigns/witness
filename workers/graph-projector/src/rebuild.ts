/**
 * Rebuild — the ADR-0011 exit gate: "delete the graph, rebuild, byte-comparable
 * result." Drops every node/edge this projector owns and replays every
 * confirmed, non-retracted assertion from Postgres, oldest first. Requires a
 * running Neo4j (`make dev-full`), which is why this is a script invoked
 * deliberately (`pnpm --filter @witness/graph-projector run rebuild`) rather
 * than something CI runs against a mocked driver — the guarantee this proves
 * is specifically that the *real* database round-trips correctly, and a
 * mock cannot stand in for that without asserting the thing that matters.
 *
 * Runs in a shadow-safe way for a single-node deployment: it does not touch
 * Postgres (the source of truth) at all, so a failure partway through never
 * loses data — rerunning is always safe, being itself `MERGE`-based.
 */

import { fileURLToPath } from 'node:url';

import neo4j from 'neo4j-driver';
import pg from 'pg';

import { whyNot } from './access.js';
import { loadConfig } from './config.js';
import { projectAssertion } from './neo4j-projector.js';
import {
  fetchAllConfirmedAssertionIds,
  loadAssertionProjection,
  resetCheckpoint,
  advanceCheckpoint,
} from './postgres-source.js';
import { describeFailure } from './safe-error.js';

const PROJECTION_NAME = 'neo4j-graph';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  const driver = neo4j.driver(
    config.neo4jUri,
    neo4j.auth.basic(config.neo4jUser, config.neo4jPassword),
  );

  const startedAt = Date.now();
  const refusal = await whyNot(pool, config.access);
  if (refusal !== null) {
    console.error(`[graph-projector:rebuild] refused, the graph is as it was: ${refusal}`);
    await driver.close();
    await pool.end();
    process.exitCode = 1;
    return;
  }
  const { rows: stale } = await pool.query<{ since: string | null }>(
    'SELECT "graph_stale_since"::text AS since FROM "security_journal_state"',
  );
  await resetCheckpoint(pool, PROJECTION_NAME);

  const session = driver.session({ defaultAccessMode: neo4j.session.WRITE });
  try {
    // eslint-disable-next-line no-console
    console.log('[graph-projector:rebuild] dropping existing projection');
    await session.executeWrite((tx) => tx.run('MATCH (n) DETACH DELETE n'));
  } finally {
    await session.close();
  }

  const assertionIds = await fetchAllConfirmedAssertionIds(pool);
  // eslint-disable-next-line no-console
  console.log(`[graph-projector:rebuild] replaying ${assertionIds.length} confirmed assertion(s)`);

  let projected = 0;
  for (const assertionId of assertionIds) {
    const projection = await loadAssertionProjection(pool, assertionId);
    if (projection === null) continue;
    const writeSession = driver.session({ defaultAccessMode: neo4j.session.WRITE });
    try {
      await projectAssertion(writeSession, projection);
      projected += 1;
    } finally {
      await writeSession.close();
    }
  }

  const lastId = assertionIds[assertionIds.length - 1];
  if (lastId !== undefined) {
    await advanceCheckpoint(pool, PROJECTION_NAME, lastId);
  }

  // Unless there was another recovery meanwhile.
  await pool.query(
    'UPDATE "security_journal_state" SET "graph_stale_since" = NULL WHERE "graph_stale_since"::text = $1',
    [stale[0]?.since ?? null],
  );

  const durationMs = Date.now() - startedAt;
  // eslint-disable-next-line no-console
  console.log(
    `[graph-projector:rebuild] projected ${projected}/${assertionIds.length} assertion(s) in ${durationMs}ms`,
  );

  await driver.close();
  await pool.end();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`[graph-projector:rebuild] fatal error: ${describeFailure(error)}`);
    process.exit(1);
  });
}
