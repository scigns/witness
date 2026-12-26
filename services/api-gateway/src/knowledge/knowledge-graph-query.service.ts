/**
 * Read-only graph traversal — the "traversal APIs" deliverable of Phase 2.
 * Thin wrapper over `@witness/knowledge-graph`'s `Neo4jGraphRepository`,
 * constructed here (not through `@witness/config`, which does not yet model
 * Neo4j settings — a narrower, honest scope than teaching the shared,
 * heavily-validated config loader a new subsystem in the same pass) from
 * env vars read once at module init.
 *
 * This is the one place `knowledge_entity:read` (aggregate visibility) and
 * `knowledge_provenance:inspect` (evidence/provenance visibility) are
 * enforced as genuinely separate gates — see the controller.
 */

import {
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';

import {
  Neo4jGraphRepository,
  type GraphEdge,
  type GraphNode,
  type ProvenanceRecord,
} from '@witness/knowledge-graph';
import { actorAttribution, type ActorAttribution } from '@witness/domain';

import { PrismaService } from '../infrastructure/prisma.service.js';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} must be set to use the knowledge graph query API.`);
  }
  return value;
}

type AttributedProvenanceRecord = ProvenanceRecord & {
  readonly confirmedByAttribution: ActorAttribution;
};

@Injectable()
export class KnowledgeGraphQueryService implements OnModuleDestroy {
  private repository: Neo4jGraphRepository | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The graph filters by organisation, and a caller is authorised for one
   * workspace. PostgreSQL, the system of record, says which workspace an id
   * belongs to before the graph is asked about it; relationships never cross
   * workspaces, so a traversal that starts inside one stays inside it.
   */
  private async requireInWorkspace(
    kind: 'entity' | 'relationship',
    workspaceId: string,
    id: string,
  ): Promise<void> {
    await this.requireCurrentGraph();
    const query = { where: { id, workspaceId }, select: { id: true } };
    const row =
      kind === 'entity'
        ? await this.prisma.knowledgeEntity.findFirst(query)
        : await this.prisma.knowledgeRelationship.findFirst(query);
    if (row === null) {
      throw new NotFoundException({
        error: {
          code: 'KNOWLEDGE_ITEM_NOT_FOUND',
          message: `No knowledge ${kind} '${id}' in workspace '${workspaceId}'.`,
        },
      });
    }
  }

  /** After a recovery the graph still says what the database no longer does. */
  private async requireCurrentGraph(): Promise<void> {
    const stale = await this.prisma.securityJournalState.count({
      where: { graphStaleSince: { not: null } },
    });
    if (stale === 0) return;
    throw new ServiceUnavailableException({
      error: {
        code: 'GRAPH_BEING_REBUILT',
        message: 'The knowledge graph has to be rebuilt after a recovery. Try again later.',
      },
    });
  }

  private getRepository(): Neo4jGraphRepository {
    if (this.repository === null) {
      this.repository = Neo4jGraphRepository.connect({
        uri: requiredEnv('NEO4J_URI'),
        user: process.env['NEO4J_READONLY_USER'] ?? requiredEnv('NEO4J_USER'),
        password: process.env['NEO4J_READONLY_PASSWORD'] ?? requiredEnv('NEO4J_PASSWORD'),
      });
    }
    return this.repository;
  }

  /**
   * Whether this deployment has Neo4j settings at all — most, today, do
   * not (Phase 5F is the first one that does). `HealthController` uses
   * this to tell "the graph is genuinely unreachable" (`ping()` throws)
   * apart from "this deployment doesn't use the graph" (`not_configured`,
   * never attempts a connection).
   */
  isConfigured(): boolean {
    return (process.env['NEO4J_URI'] ?? '').trim() !== '';
  }

  /** Liveness probe for the health endpoint — see `Neo4jGraphRepository.ping()`. */
  async ping(): Promise<number> {
    return this.getRepository().ping();
  }

  async neighbourhood(
    organisationId: string,
    workspaceId: string,
    entityId: string,
    canInspectGovernance: boolean,
    depth?: number,
    relationshipTypes?: string[],
  ): Promise<{ nodes: readonly GraphNode[]; edges: readonly GraphEdge[] }> {
    await this.requireInWorkspace('entity', workspaceId, entityId);
    const found = await this.getRepository().neighbourhood({
      organisationId,
      workspaceId,
      entityId,
      canInspectGovernance,
      ...(depth !== undefined ? { depth } : {}),
      ...(relationshipTypes !== undefined ? { relationshipTypes } : {}),
    });
    const nodes = await this.stillKnown(workspaceId, found.nodes);
    const known = new Set(nodes.map(({ id }) => id));
    const current = await this.currentAssertions(found.edges.map((edge) => edge.assertionId));
    const edges = found.edges.filter(
      (edge) =>
        current.has(edge.assertionId) && known.has(edge.fromEntityId) && known.has(edge.toEntityId),
    );
    // Nor what could be reached only through something that is gone.
    const reached = reachableFrom(entityId, edges);
    return {
      nodes: nodes.filter(({ id }) => reached.has(id)),
      edges: edges.filter((edge) => reached.has(edge.fromEntityId)),
    };
  }

  async provenanceForNode(
    organisationId: string,
    workspaceId: string,
    entityId: string,
  ): Promise<AttributedProvenanceRecord[]> {
    await this.requireInWorkspace('entity', workspaceId, entityId);
    return this.attribute(
      await this.getRepository().provenanceForNode({ organisationId }, entityId),
    );
  }

  async provenanceForEdge(
    organisationId: string,
    workspaceId: string,
    relationshipId: string,
  ): Promise<AttributedProvenanceRecord[]> {
    await this.requireInWorkspace('relationship', workspaceId, relationshipId);
    return this.attribute(
      await this.getRepository().provenanceForEdge({ organisationId }, relationshipId),
    );
  }

  /**
   * The graph is a copy that catches up a little later. What has been erased,
   * or is waiting to be confirmed again, stops being shown at once, whatever
   * the copy still holds.
   */
  private async currentAssertions(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, readonly string[]>> {
    const rows = await this.prisma.knowledgeAssertion.findMany({
      where: { id: { in: [...ids] }, quarantinedAt: null, retractedAt: null },
      select: { id: true, provenanceChain: { select: { sourceEvidenceIds: true } } },
    });
    return new Map(rows.map((row) => [row.id, row.provenanceChain.sourceEvidenceIds]));
  }

  private async stillKnown(
    workspaceId: string,
    nodes: readonly GraphNode[],
  ): Promise<readonly GraphNode[]> {
    const rows = await this.prisma.knowledgeEntity.findMany({
      where: { workspaceId, id: { in: nodes.map(({ id }) => id) } },
      select: { id: true },
    });
    const known = new Set(rows.map(({ id }) => id));
    return nodes.filter(({ id }) => known.has(id));
  }

  /**
   * The graph holds only a name for whoever confirmed something. How far that
   * name can be trusted comes from PostgreSQL; a chain it does not know is
   * reported as unverified rather than assumed sound.
   */
  private async attribute(
    records: readonly ProvenanceRecord[],
  ): Promise<AttributedProvenanceRecord[]> {
    const chains = await this.prisma.knowledgeProvenanceChain.findMany({
      where: { id: { in: records.map((r) => r.provenanceChainId) } },
      select: { id: true, confirmedBy: { select: { kind: true, subject: true } } },
    });
    const byChain = new Map(chains.map((c) => [c.id, actorAttribution(c.confirmedBy)]));
    const current = await this.currentAssertions(records.map((r) => r.assertionId));
    return records.flatMap((record) => {
      const sourceEvidenceIds = current.get(record.assertionId);
      if (sourceEvidenceIds === undefined) return [];
      return {
        ...record,
        sourceEvidenceIds,
        confirmedByAttribution: byChain.get(record.provenanceChainId) ?? 'unverified_history',
      };
    });
  }

  async search(
    organisationId: string,
    workspaceId: string,
    query: string,
  ): Promise<readonly GraphNode[]> {
    await this.requireCurrentGraph();
    const found = await this.getRepository().search({ organisationId, workspaceId }, query);
    return this.stillKnown(workspaceId, found);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.repository !== null) await this.repository.close();
  }
}

function reachableFrom(entityId: string, edges: readonly GraphEdge[]): ReadonlySet<string> {
  const reached = new Set([entityId]);
  // A set visits what is added while it is being walked.
  for (const id of reached) {
    for (const { fromEntityId, toEntityId } of edges) {
      if (fromEntityId === id) reached.add(toEntityId);
      if (toEntityId === id) reached.add(fromEntityId);
    }
  }
  return reached;
}
