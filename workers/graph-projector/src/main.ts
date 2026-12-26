/**
 * Entry point — the poll loop. `EVENT_CATALOGUE.md` §3: at-least-once
 * delivery, per-aggregate ordering only, consumer-side idempotency keyed on
 * the event id (satisfied here by `projectAssertion` being `MERGE`-based,
 * not by de-duplicating events before processing — replaying the same event
 * twice is safe by construction, so this loop does not need its own
 * dedup table).
 *
 * This is the "minimal profile: in-process polling dispatcher" ADR-0005
 * names, applied to a real, separate consumer process rather than folded
 * into `api-gateway` — reading Postgres, not subscribing to anything, is
 * what makes it "minimal" rather than "the real NATS adapter".
 */

import { fileURLToPath } from 'node:url';

import neo4j from 'neo4j-driver';
import pg from 'pg';

import { graphIsStale, whyNot, type Access } from './access.js';
import { loadConfig } from './config.js';
import {
  countErased,
  isProjectable,
  projectAssertion,
  removeErased,
  removeMergedEntityNode,
} from './neo4j-projector.js';
import {
  advanceCheckpoint,
  fetchAssertionIdsReferencingEntity,
  fetchCanonicalEntityIds,
  fetchMergeSubtreeIds,
  fetchPendingOutbox,
  loadAssertionProjection,
  markOutboxAttemptFailed,
  markOutboxDispatched,
} from './postgres-source.js';
import { describeFailure } from './safe-error.js';

const DESTINATION = 'graph-projector';
const PROJECTION_NAME = 'neo4j-graph';
const CONFIRMED_EVENT_TYPE_SUFFIX = 'knowledge.assertion.confirmed.v1';
const ENTITY_MERGED_EVENT_TYPE_SUFFIX = 'knowledge.entity.merged.v1';
const ASSERTIONS_ERASED_EVENT_TYPE_SUFFIX = 'knowledge.assertions.erased.v1';

let shuttingDown = false;

/**
 * Re-projects every assertion that referenced `mergedEntityId` *or any
 * entity that had already merged into it* — so each one's
 * `fromEntity`/`toEntity`/`entity` now resolves through
 * `resolveCanonicalEntity` all the way to the surviving entity — then
 * removes the merged entity's own node. The subtree lookup is what makes a
 * chained merge (`C` into `B` yesterday, `B` into `A` today) correct: `C`'s
 * assertion still cites `C` in Postgres, and `C`'s node is already gone from
 * Neo4j (detached when `C` merged into `B`), so only a subtree-aware search
 * finds it and re-points it at `A` before `B`'s node (and the stale edge
 * still hanging off it) is removed. Order matters: the removal must run
 * last, or a relationship not yet re-projected would lose its endpoint
 * entirely for the moment between the two steps (`KNOWLEDGE_GRAPH.md` §13,
 * Gap B).
 */
export async function projectEntityMerge(
  pool: pg.Pool,
  driver: neo4j.Driver,
  survivingEntityId: string,
  mergedEntityId: string,
): Promise<number> {
  const subtreeIds = await fetchMergeSubtreeIds(pool, mergedEntityId);
  const affectedAssertionIds = await fetchAssertionIdsReferencingEntity(pool, subtreeIds);
  const session = driver.session({ defaultAccessMode: neo4j.session.WRITE });
  try {
    for (const assertionId of affectedAssertionIds) {
      const projection = await loadAssertionProjection(pool, assertionId);
      if (projection !== null) {
        await projectAssertion(session, projection);
      }
    }
    await removeMergedEntityNode(session, mergedEntityId);
  } finally {
    await session.close();
  }
  // eslint-disable-next-line no-console
  console.log(
    `[graph-projector] resolved merge: '${mergedEntityId}' -> '${survivingEntityId}' ` +
      `(${affectedAssertionIds.length} assertion(s) re-projected)`,
  );
  return affectedAssertionIds.length;
}

/**
 * Removes erased assertions and everything said about the entities they
 * described, then copies back what PostgreSQL still holds about those
 * entities. An entity's node carries values from every assertion about it, so
 * removing one assertion's values alone could leave them behind.
 */
export async function projectErasure(
  pool: pg.Pool,
  driver: neo4j.Driver,
  payload: Record<string, unknown>,
): Promise<void> {
  const list = (key: string) => (payload[key] ?? []) as string[];
  const entityIds = [
    ...new Set([...list('entityIds'), ...(await fetchCanonicalEntityIds(pool, list('entityIds')))]),
  ];
  const remaining = new Set<string>();
  for (const entityId of entityIds) {
    const subtreeIds = await fetchMergeSubtreeIds(pool, entityId);
    for (const id of await fetchAssertionIdsReferencingEntity(pool, subtreeIds)) remaining.add(id);
  }
  const session = driver.session({ defaultAccessMode: neo4j.session.WRITE });
  try {
    await removeErased(session, list('assertionIds'), entityIds);
    for (const assertionId of remaining) {
      const projection = await loadAssertionProjection(pool, assertionId);
      if (projection !== null) await projectAssertion(session, projection);
    }
    // One of these may have been confirmed again since, and so belongs there.
    const gone = list('assertionIds').filter((id) => !remaining.has(id));
    if ((await countErased(session, gone)) > 0) {
      throw new Error('The graph still holds what was erased.');
    }
  } finally {
    await session.close();
  }
}

let said: string | null = null;

/** Says so once when that changes, and not on every poll. */
export async function mayWork(pool: pg.Pool, access: Access): Promise<boolean> {
  let reason: string | null;
  try {
    reason =
      (await whyNot(pool, access)) ??
      ((await graphIsStale(pool)) ? 'the graph has to be rebuilt after a recovery' : null);
  } catch (error) {
    reason = describeFailure(error);
  }
  if (reason !== said) {
    if (reason === null) console.warn('[graph-projector] working again');
    else console.error(`[graph-projector] not working on this database: ${reason}`);
    said = reason;
  }
  return reason === null;
}

async function tick(
  pool: pg.Pool,
  driver: neo4j.Driver,
  config: ReturnType<typeof loadConfig>,
): Promise<void> {
  if (!(await mayWork(pool, config.access))) return;
  const items = await fetchPendingOutbox(pool, DESTINATION, config.batchSize);
  for (const item of items) {
    // Asked for each: the database may close while a batch is worked on.
    if (!(await mayWork(pool, config.access))) return;
    const isConfirmedAssertion = item.eventType.endsWith(CONFIRMED_EVENT_TYPE_SUFFIX);
    const isEntityMerged = item.eventType.endsWith(ENTITY_MERGED_EVENT_TYPE_SUFFIX);
    const isErasure = item.eventType.endsWith(ASSERTIONS_ERASED_EVENT_TYPE_SUFFIX);

    if (!isConfirmedAssertion && !isEntityMerged && !isErasure) {
      // Only these event types are handled today (ADR-0026 point 10 scopes
      // this pass to the projector's own unblocking need); an unrecognised
      // type is a loud, visible skip, never a silent drop, per
      // `EVENT_CATALOGUE.md` §2 ("an unhandled version is a loud failure").
      console.warn(`[graph-projector] unhandled event type '${item.eventType}', leaving pending`);
      continue;
    }

    try {
      if (isEntityMerged) {
        const survivingEntityId = String(item.payload['survivingEntityId']);
        const mergedEntityId = String(item.payload['mergedEntityId']);
        await projectEntityMerge(pool, driver, survivingEntityId, mergedEntityId);
        await advanceCheckpoint(pool, PROJECTION_NAME, item.eventId);
        await markOutboxDispatched(pool, item.outboxId);
        continue;
      }

      if (isErasure) {
        await projectErasure(pool, driver, item.payload);
        await advanceCheckpoint(pool, PROJECTION_NAME, item.eventId);
        await markOutboxDispatched(pool, item.outboxId);
        continue;
      }

      const projection = await loadAssertionProjection(pool, item.aggregateId);
      if (projection === null) {
        throw new Error(`No projectable data found for assertion '${item.aggregateId}'.`);
      }
      const session = driver.session({ defaultAccessMode: neo4j.session.WRITE });
      try {
        await projectAssertion(session, projection);
      } finally {
        await session.close();
      }
      await advanceCheckpoint(pool, PROJECTION_NAME, item.eventId);
      await markOutboxDispatched(pool, item.outboxId);
      // eslint-disable-next-line no-console
      console.log(
        `[graph-projector] projected assertion '${item.aggregateId}' (${isProjectable(projection) ? 'upserted' : 'retracted'})`,
      );
    } catch (error) {
      console.error(
        `[graph-projector] failed to project event '${item.eventId}': ${describeFailure(error)}`,
      );
      // Never given up on: until it succeeds, the graph shows what was erased.
      const maxAttempts = isErasure ? Infinity : config.maxAttempts;
      await markOutboxAttemptFailed(pool, item.outboxId, item.attempts, maxAttempts);
    }
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  const driver = neo4j.driver(
    config.neo4jUri,
    neo4j.auth.basic(config.neo4jUser, config.neo4jPassword),
  );

  // eslint-disable-next-line no-console
  console.log(`[graph-projector] starting, polling every ${config.pollIntervalMs}ms`);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      shuttingDown = true;
    });
  }

  while (!shuttingDown) {
    await tick(pool, driver, config);
    await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
  }

  await driver.close();
  await pool.end();
}

// Guarded so importing this module for `projectEntityMerge` (the live
// integration suite does) never starts the poll loop — only running it
// directly (`node ./dist/main.js`) does.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`[graph-projector] fatal error: ${describeFailure(error)}`);
    process.exit(1);
  });
}
