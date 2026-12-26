/**
 * What erasing an item takes with it, worked out from what is there now.
 *
 * The same function answers the person deciding and the erasure they confirm.
 * `digest` covers all of it, so that what goes is what was reviewed: anything
 * added, removed, put on hold or restricted in between gives another digest.
 */

import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { retentionCutoff, type RetainedType } from '@witness/domain';

import { sha256 } from '../infrastructure/hashing.js';
import { assertStorageOwnership, type StorageKind } from '../storage/storage.service.js';
import { findPlace, type Place } from './place.js';

export type Tx = Prisma.TransactionClient;
type Ids = readonly { readonly id: string }[];

export interface ErasurePlan {
  readonly workspaceId: string;
  readonly organisationId: string;
  readonly digest: string;
  /** Everything that goes, by Prisma model. */
  readonly rows: Readonly<Record<string, readonly string[]>>;
  readonly storageKeys: readonly string[];
  readonly knowledge: KnowledgePlan;
  /**
   * Uploads removed from this program before Witness recorded which session
   * they were in. Their titles may be about this item, and nothing says so.
   */
  readonly untraceableUploads: number;
}

export interface KnowledgePlan {
  readonly evidenceIds: readonly string[];
  readonly chainIds: readonly string[];
  readonly assertionIds: readonly string[];
  readonly candidateIds: readonly string[];
  readonly aliasIds: readonly string[];
  /** Also drawn from elsewhere: they lose this source, and need confirming again. */
  readonly mixedChains: readonly MixedChain[];
  readonly mixedCandidates: readonly { id: string; sourceEvidenceIds: string[] }[];
  /** What the assertions that go, or are kept back, were about. */
  readonly entityIds: readonly string[];
}

export interface MixedChain {
  readonly id: string;
  readonly sourceEvidenceIds: string[];
  readonly assertion: {
    readonly id: string;
    readonly candidateId: string | null;
    readonly retracted: boolean;
  } | null;
}

/**
 * Every model with a session of its own. `erasure.test.ts` fails when the
 * schema gains one that is not decided here.
 */
export const IN_A_SESSION = {
  SessionParticipant: (tx, sessionId) =>
    tx.sessionParticipant.findMany({ where: { sessionId }, select: { id: true } }),
  SessionJoinLink: (tx, sessionId) =>
    tx.sessionJoinLink.findMany({ where: { sessionId }, select: { id: true } }),
  SessionConsentConfiguration: (tx, sessionId) =>
    tx.sessionConsentConfiguration.findMany({ where: { sessionId }, select: { id: true } }),
  ParticipantConsentRecord: (tx, sessionId) =>
    tx.participantConsentRecord.findMany({ where: { sessionId }, select: { id: true } }),
  Evidence: (tx, sessionId) => tx.evidence.findMany({ where: { sessionId }, select: { id: true } }),
  EvidenceLink: (tx, sessionId) =>
    tx.evidenceLink.findMany({ where: { sessionId }, select: { id: true } }),
  SessionSummary: (tx, sessionId) =>
    tx.sessionSummary.findMany({ where: { sessionId }, select: { id: true } }),
  ReviewAssignment: (tx, sessionId) =>
    tx.reviewAssignment.findMany({ where: { sessionId }, select: { id: true } }),
  Clarification: (tx, sessionId) =>
    tx.clarification.findMany({ where: { sessionId }, select: { id: true } }),
  Decision: (tx, sessionId) => tx.decision.findMany({ where: { sessionId }, select: { id: true } }),
  Commitment: (tx, sessionId) =>
    tx.commitment.findMany({ where: { sessionId }, select: { id: true } }),
  ActionItem: (tx, sessionId) =>
    tx.actionItem.findMany({ where: { sessionId }, select: { id: true } }),
  OutcomeSupport: (tx, sessionId) =>
    tx.outcomeSupport.findMany({ where: { sessionId }, select: { id: true } }),
  Report: (tx, sessionId) => tx.report.findMany({ where: { sessionId }, select: { id: true } }),
  ReportSource: (tx, sessionId) =>
    tx.reportSource.findMany({ where: { sessionId }, select: { id: true } }),
  AgendaItem: (tx, sessionId) =>
    tx.agendaItem.findMany({ where: { sessionId }, select: { id: true } }),
  Resource: (tx, sessionId) =>
    tx.resource.findMany({
      where: { OR: [{ sessionId }, { agendaItem: { sessionId } }] },
      select: { id: true },
    }),
} as const satisfies Record<string, (tx: Tx, sessionId: string) => Promise<Ids>>;

/**
 * Refuses what may not be erased. The item, its evidence and its agenda are
 * locked, so nothing can be added beneath them until the transaction ends.
 */
export async function planErasure(
  tx: Tx,
  place: Place,
  type: RetainedType,
  id: string,
  reviewer: string,
  /** Only to repeat, after a recovery, what was decided before it. */
  alreadyDecided = false,
): Promise<ErasurePlan> {
  const { id: workspaceId, organisationId, retentionMonths: months } = await findPlace(tx, place);
  const table = Prisma.raw(type === 'record' ? '"record"' : '"co_design_session"');
  const since = Prisma.raw(type === 'record' ? '"captured_at"' : '"closed_at"');
  const [item] = await tx.$queryRaw<{ since: Date | null; hold: string | null }[]>`
    SELECT ${since} AS since, "retention_hold_reason" AS hold
    FROM ${table} WHERE "id" = ${id}::uuid AND "workspace_id" = ${workspaceId}::uuid
    FOR UPDATE`;
  if (item === undefined) {
    throw new NotFoundException({
      error: { code: 'ITEM_NOT_FOUND', message: 'No such item in this workspace.' },
    });
  }
  if (alreadyDecided) {
    // Whether it might be deleted was settled then, on what was known then.
  } else if (item.hold !== null) {
    throw refused('ITEM_ON_HOLD', 'This is on hold. Release the hold first.');
  } else if (typeof place !== 'string') {
    // What is theirs needs no period, but may be in use until it is closed.
    if (type === 'co_design_session' && (await isOpen(tx, id))) {
      throw refused('SESSION_OPEN', 'This session is still open. Close it first.');
    }
  } else if (
    months === null ||
    item.since === null ||
    item.since > retentionCutoff(new Date(), months)
  ) {
    throw refused('ITEM_NOT_DUE', 'This is still within the time it is kept for.');
  }

  const { rows, storageKeys, knowledge } =
    type === 'record'
      ? { rows: { Record: [id] }, storageKeys: [], knowledge: NO_KNOWLEDGE }
      : await inSession(tx, workspaceId, organisationId, id, alreadyDecided);
  const untraceableUploads = type === 'record' ? 0 : await countUntraceable(tx, workspaceId, id);
  const digest = sha256(
    canonical({
      ...{ workspaceId, type, id, reviewer, months, since: item.since?.toISOString() ?? null },
      ...{ rows, storageKeys, knowledge, untraceableUploads },
    }),
  );
  return { workspaceId, organisationId, digest, rows, storageKeys, knowledge, untraceableUploads };
}

async function isOpen(tx: Tx, id: string): Promise<boolean> {
  return (await tx.coDesignSession.count({ where: { id, status: 'open' } })) > 0;
}

const NO_KNOWLEDGE: KnowledgePlan = {
  evidenceIds: [],
  chainIds: [],
  assertionIds: [],
  candidateIds: [],
  aliasIds: [],
  mixedChains: [],
  mixedCandidates: [],
  entityIds: [],
};

/** The same whatever order the database answered in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function refused(code: string, message: string): ConflictException {
  return new ConflictException({ error: { code, message } });
}

async function inSession(
  tx: Tx,
  workspaceId: string,
  organisationId: string,
  sessionId: string,
  alreadyDecided: boolean,
): Promise<Pick<ErasurePlan, 'rows' | 'storageKeys' | 'knowledge'>> {
  await tx.$queryRaw`SELECT 1 FROM "evidence" WHERE "session_id" = ${sessionId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT 1 FROM "agenda_item" WHERE "session_id" = ${sessionId}::uuid FOR UPDATE`;

  const rows: Record<string, readonly string[]> = { CoDesignSession: [sessionId] };
  for (const [model, find] of Object.entries(IN_A_SESSION)) {
    rows[model] = (await find(tx, sessionId)).map((row) => row.id);
  }
  const within = { where: { evidence: { sessionId } } };
  const attachments = await tx.evidenceAttachment.findMany({
    ...within,
    select: { id: true, storageKey: true },
  });
  const transcripts = await tx.transcript.findMany({ ...within, select: { id: true } });
  const resources = await tx.resource.findMany({
    where: { id: { in: [...(rows['Resource'] ?? [])] } },
    select: { id: true, storageKey: true },
  });
  const knowledge = await planKnowledge(tx, workspaceId, rows['Evidence'] ?? [], alreadyDecided);

  return {
    rows: {
      ...rows,
      EvidenceAttachment: attachments.map((row) => row.id),
      Transcript: transcripts.map((row) => row.id),
      KnowledgeAssertion: knowledge.assertionIds,
      KnowledgeProvenanceChain: knowledge.chainIds,
      KnowledgeCandidateAssertion: knowledge.candidateIds,
      EntityAlias: knowledge.aliasIds,
      ...(await aroundKnowledge(tx, knowledge)),
    },
    storageKeys: [
      ...keysOf(organisationId, 'evidence-attachment', attachments),
      ...keysOf(organisationId, 'resource', resources),
    ],
    knowledge,
  };
}

function keysOf(
  organisationId: string,
  kind: StorageKind,
  stored: readonly { id: string; storageKey: string | null }[],
): string[] {
  return stored.flatMap(({ id, storageKey }) => {
    if (storageKey === null) return [];
    assertStorageOwnership(storageKey, { organisationId, kind, id });
    return [storageKey];
  });
}

async function countUntraceable(tx: Tx, workspaceId: string, sessionId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ count: number }[]>`
    SELECT count(DISTINCT e."subject_id")::int AS count
    FROM "audit_event" e JOIN "co_design_session" s ON s."id" = ${sessionId}::uuid
    WHERE e."subject_type" = 'resource' AND e."action" = 'resource.removed'
      AND e."metadata"->>'workspaceId' = ${workspaceId}
      AND NOT jsonb_exists(e."metadata", 'sessionId') AND e."occurred_at" >= s."created_at"`;
  return row?.count ?? 0;
}

async function planKnowledge(
  tx: Tx,
  workspaceId: string,
  evidenceIds: readonly string[],
  alreadyDecided: boolean,
): Promise<KnowledgePlan> {
  const evidence = new Set(evidenceIds);
  const drawnFrom = { where: { sourceEvidenceIds: { hasSome: [...evidence] } } };

  const chains = await tx.knowledgeProvenanceChain.findMany({
    ...drawnFrom,
    select: {
      id: true,
      sourceEvidenceIds: true,
      assertion: {
        select: {
          id: true,
          candidateId: true,
          retractedAt: true,
          perspectiveTags: true,
          groupAttributionId: true,
          entityAttributes: { select: { entityId: true } },
          relationships: { select: { fromEntityId: true, toEntityId: true } },
        },
      },
    },
  });
  const candidates = await tx.knowledgeCandidateAssertion.findMany({
    ...drawnFrom,
    select: {
      id: true,
      sourceEvidenceIds: true,
      payload: true,
      reviewDecisions: { select: { correctedPayload: true } },
    },
  });
  const aliases = await tx.entityAlias.findMany({
    where: { sourceEvidenceId: { in: [...evidence] } },
    select: { id: true, entityId: true },
  });

  const about = chains.flatMap(({ assertion }) =>
    assertion === null ? [] : entitiesOf(assertion),
  );
  const named = [
    ...about,
    ...chains.flatMap(({ assertion }) => assertion?.groupAttributionId ?? []),
    ...candidates.flatMap(({ payload, reviewDecisions }) =>
      idsIn([payload, reviewDecisions.map((decision) => decision.correctedPayload)]),
    ),
    ...aliases.map(({ entityId }) => entityId),
  ];
  const restricted = await restrictedEntities(tx, workspaceId);
  const taggedByCommunity = await entitiesTaggedByCommunity(tx, workspaceId);
  if (
    !alreadyDecided &&
    (named.some((id) => restricted.has(id)) ||
      aliases.some(({ entityId }) => taggedByCommunity.has(entityId)) ||
      chains.some(({ assertion }) => assertion?.perspectiveTags.includes('community_restricted')))
  ) {
    throw refused(
      'COMMUNITY_RESTRICTED',
      'Knowledge that a community has restricted was drawn from this session, so it cannot be deleted by one person alone. Witness cannot yet record the community’s agreement.',
    );
  }

  const left = (ids: readonly string[]) => ids.filter((id) => !evidence.has(id));
  const goes = (row: { sourceEvidenceIds: string[] }) => left(row.sourceEvidenceIds).length === 0;
  return {
    evidenceIds,
    chainIds: chains.filter(goes).map(({ id }) => id),
    assertionIds: chains.filter(goes).flatMap(({ assertion }) => assertion?.id ?? []),
    candidateIds: candidates.filter(goes).map(({ id }) => id),
    aliasIds: aliases.map(({ id }) => id),
    mixedChains: chains
      .filter((chain) => !goes(chain))
      .map(({ id, sourceEvidenceIds, assertion }) => ({
        id,
        sourceEvidenceIds: left(sourceEvidenceIds),
        assertion: assertion && {
          id: assertion.id,
          candidateId: assertion.candidateId,
          retracted: assertion.retractedAt !== null,
        },
      })),
    mixedCandidates: candidates
      .filter((candidate) => !goes(candidate))
      .map(({ id, sourceEvidenceIds }) => ({ id, sourceEvidenceIds: left(sourceEvidenceIds) })),
    entityIds: [...new Set([...about, ...aliases.map(({ entityId }) => entityId)])],
  };
}

function entitiesOf(assertion: {
  entityAttributes: { entityId: string }[];
  relationships: { fromEntityId: string; toEntityId: string }[];
}): string[] {
  return [
    ...assertion.entityAttributes.map(({ entityId }) => entityId),
    ...assertion.relationships.flatMap((row) => [row.fromEntityId, row.toEntityId]),
  ];
}

function idsIn(value: unknown): string[] {
  return JSON.stringify(value).match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/gu) ?? [];
}

/** Restricted themselves, or merged with one that is: they are now one concept. */
async function restrictedEntities(tx: Tx, workspaceId: string): Promise<ReadonlySet<string>> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE restricted AS (
      SELECT "id", "merged_into_id" FROM "knowledge_entity"
      WHERE "workspace_id" = ${workspaceId}::uuid AND "community_restriction_id" IS NOT NULL
      UNION
      SELECT e."id", e."merged_into_id" FROM "knowledge_entity" e
      JOIN restricted r ON e."merged_into_id" = r."id" OR e."id" = r."merged_into_id"
    )
    SELECT "id" FROM restricted`;
  return new Set(rows.map(({ id }) => id));
}

/** An expression for one of these is part of what the community restricted. */
async function entitiesTaggedByCommunity(
  tx: Tx,
  workspaceId: string,
): Promise<ReadonlySet<string>> {
  const assertions = await tx.knowledgeAssertion.findMany({
    where: { workspaceId, perspectiveTags: { has: 'community_restricted' } },
    select: {
      entityAttributes: { select: { entityId: true } },
      relationships: { select: { fromEntityId: true, toEntityId: true } },
    },
  });
  return new Set(assertions.flatMap(entitiesOf));
}

/** What goes with the knowledge and has an audit trail of its own. */
async function aroundKnowledge(tx: Tx, plan: KnowledgePlan): Promise<Record<string, string[]>> {
  const select = { id: true };
  const assertion = { where: { assertionId: { in: [...plan.assertionIds] } }, select };
  const found: Record<string, Ids> = {
    KnowledgeEntityAttribute: await tx.knowledgeEntityAttribute.findMany(assertion),
    KnowledgeRelationship: await tx.knowledgeRelationship.findMany(assertion),
    KnowledgeReviewDecision: await tx.knowledgeReviewDecision.findMany({
      where: { candidateId: { in: [...plan.candidateIds] } },
      select,
    }),
  };
  return Object.fromEntries(
    Object.entries(found).map(([model, rows]) => [model, rows.map(({ id }) => id)]),
  );
}
