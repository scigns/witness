/**
 * Erasing what a retention period has ended for, once an administrator
 * confirms it.
 *
 * Everything gathered in a session goes with it, and whatever was drawn only
 * from it: transcripts, summaries, outcomes, reports, uploads and knowledge.
 * Knowledge that other sessions also support stays, without this source. The
 * audit events stay as well, with who did what and when, but no longer say
 * anything about the item.
 *
 * It is refused while an item is on hold, is not due, or supports knowledge
 * that a community has restricted: that is not the institution's alone to
 * destroy, and Witness cannot yet record the community's agreement.
 */

import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import type { ErasurePreviewView } from '@witness/contracts';
import { eraseRetainedItem, retentionCutoff, type RetainedType } from '@witness/domain';

import type { Principal } from '../authz/authorization.port.js';
import { batches } from '../exports/batches.js';
import { isParticipantActor } from '../exports/workspace-content.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { appendOutboxEvent } from '../infrastructure/outbox.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { StoragePort } from '../storage/storage.port.js';
import { assertStorageOwnership, type StorageKind } from '../storage/storage.service.js';

const TIMEOUT_MS = 60_000;

type Tx = Prisma.TransactionClient;
type Ids = readonly { readonly id: string }[];

interface StoredFile {
  readonly kind: StorageKind;
  readonly id: string;
  readonly storageKey: string;
}

/** Everything that goes, by Prisma model. */
interface Plan {
  readonly organisationId: string;
  readonly rows: Readonly<Record<string, readonly string[]>>;
  readonly files: readonly StoredFile[];
  readonly knowledge: KnowledgePlan | null;
}

interface KnowledgePlan {
  readonly evidenceIds: ReadonlySet<string>;
  readonly chainIds: readonly string[];
  readonly assertionIds: readonly string[];
  readonly candidateIds: readonly string[];
  /** Also drawn from elsewhere: they lose this source and stay. */
  readonly trimmedChains: readonly { id: string; sourceEvidenceIds: string[] }[];
  readonly trimmedCandidates: readonly { id: string; sourceEvidenceIds: string[] }[];
  readonly trimmedAssertionIds: readonly string[];
  /** What the assertions that go were about. */
  readonly entityIds: readonly string[];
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

@Injectable()
export class ErasureService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(StoragePort) private readonly storage: StoragePort | null,
  ) {}

  async preview(workspaceId: string, type: RetainedType, id: string): Promise<ErasurePreviewView> {
    return this.prisma.$transaction(
      async (tx) => {
        const plan = await this.plan(tx, workspaceId, type, id);
        return {
          erased: countsOf(plan),
          keptKnowledge: plan.knowledge?.trimmedAssertionIds.length ?? 0,
        };
      },
      { timeout: TIMEOUT_MS },
    );
  }

  async erase(
    workspaceId: string,
    type: RetainedType,
    id: string,
    principal: Principal,
  ): Promise<void> {
    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();
    await this.prisma.$transaction(
      async (tx) => {
        const plan = await this.plan(tx, workspaceId, type, id);
        const ids = Object.values(plan.rows).flat();

        await eraseAuditDetail(tx, ids, now);
        if (plan.knowledge !== null) {
          const erasedEntities = await eraseKnowledge(tx, workspaceId, plan.knowledge);
          await eraseAuditDetail(tx, erasedEntities, now);
        }
        if (type === 'record') await eraseRecord(tx, id);
        else await eraseSession(tx, id, plan);
        if (plan.knowledge !== null) {
          await this.tellGraph(tx, plan.organisationId, workspaceId, id, plan.knowledge, now);
        }
        await appendAuditEvent(
          tx,
          type,
          id,
          eraseRetainedItem(type, workspaceId, countsOf(plan), actor),
          now,
        );

        // Last, so that a failure undoes everything above and can be tried
        // again. Deleting a file that is already gone succeeds.
        for (const file of plan.files) await this.storage?.delete(file.storageKey);
      },
      { timeout: TIMEOUT_MS },
    );
  }

  /** Decided on the locked row, so nobody can place a hold or add to it meanwhile. */
  private async plan(tx: Tx, workspaceId: string, type: RetainedType, id: string): Promise<Plan> {
    const table = Prisma.raw(type === 'record' ? '"record"' : '"co_design_session"');
    const since = Prisma.raw(type === 'record' ? '"captured_at"' : '"closed_at"');
    const [item] = await tx.$queryRaw<
      { since: Date | null; hold: string | null; months: number | null; organisationId: string }[]
    >`
      SELECT i.${since} AS since, i."retention_hold_reason" AS hold,
             w."retention_months" AS months, w."organisation_id" AS "organisationId"
      FROM ${table} i
      JOIN "workspace" w ON w."id" = i."workspace_id"
      JOIN "organisation" o ON o."id" = w."organisation_id"
      WHERE i."id" = ${id}::uuid AND w."id" = ${workspaceId}::uuid AND o."personal_owner_id" IS NULL
      FOR UPDATE OF i`;
    if (item === undefined) {
      throw new NotFoundException({
        error: { code: 'ITEM_NOT_FOUND', message: 'No such item in this program.' },
      });
    }
    if (item.hold !== null) {
      throw refused('ITEM_ON_HOLD', 'This is on hold. Release the hold first.');
    }
    if (
      item.months === null ||
      item.since === null ||
      item.since > retentionCutoff(new Date(), item.months)
    ) {
      throw refused('ITEM_NOT_DUE', 'This is still within the time it is kept for.');
    }

    const { organisationId } = item;
    if (type === 'record') {
      return { organisationId, rows: { Record: [id] }, files: [], knowledge: null };
    }

    const rows: Record<string, readonly string[]> = { CoDesignSession: [id] };
    for (const [model, find] of Object.entries(IN_A_SESSION)) {
      rows[model] = (await find(tx, id)).map((row) => row.id);
    }
    const within = { where: { evidence: { sessionId: id } } };
    const attachments = await tx.evidenceAttachment.findMany({
      ...within,
      select: { id: true, storageKey: true },
    });
    const transcripts = await tx.transcript.findMany({ ...within, select: { id: true } });
    const resources = await tx.resource.findMany({
      where: { id: { in: [...(rows['Resource'] ?? [])] }, storageKey: { not: null } },
      select: { id: true, storageKey: true },
    });
    const knowledge = await planKnowledge(tx, workspaceId, rows['Evidence'] ?? []);

    return {
      organisationId,
      rows: {
        ...rows,
        EvidenceAttachment: attachments.map((row) => row.id),
        Transcript: transcripts.map((row) => row.id),
        KnowledgeAssertion: knowledge.assertionIds,
        KnowledgeProvenanceChain: knowledge.chainIds,
        KnowledgeCandidateAssertion: knowledge.candidateIds,
        ...(await aroundKnowledge(tx, knowledge)),
      },
      files: this.filesOf(organisationId, {
        'evidence-attachment': attachments,
        resource: resources,
      }),
      knowledge,
    };
  }

  private filesOf(
    organisationId: string,
    stored: Record<StorageKind, readonly { id: string; storageKey: string | null }[]>,
  ): StoredFile[] {
    const files: StoredFile[] = [];
    for (const [kind, rows] of Object.entries(stored) as [StorageKind, typeof stored.resource][]) {
      for (const { id, storageKey } of rows) {
        if (storageKey === null) continue;
        assertStorageOwnership(storageKey, { organisationId, kind, id });
        files.push({ kind, id, storageKey });
      }
    }
    if (files.length > 0 && this.storage === null) {
      throw new ServiceUnavailableException({
        error: {
          code: 'STORAGE_UNAVAILABLE',
          message: 'File storage is unavailable, so nothing was deleted. Try again later.',
        },
      });
    }
    return files;
  }

  /** The graph is a copy, made by a worker from what the database holds. */
  private async tellGraph(
    tx: Tx,
    organisationId: string,
    workspaceId: string,
    sessionId: string,
    knowledge: KnowledgePlan,
    occurredAt: Date,
  ): Promise<void> {
    const { assertionIds, trimmedAssertionIds, entityIds } = knowledge;
    if (assertionIds.length + trimmedAssertionIds.length === 0) return;
    // Waiting to be copied there, and now gone.
    await tx.outbox.deleteMany({
      where: {
        status: { not: 'dispatched' },
        event: { aggregateType: 'knowledge_assertion', aggregateId: { in: [...assertionIds] } },
      },
    });
    await appendOutboxEvent(tx, {
      id: randomUUID(),
      organisationId,
      workspaceId,
      aggregateType: 'co_design_session',
      aggregateId: sessionId,
      eventType: 'org.witness.knowledge.assertions.erased.v1',
      payload: { assertionIds, entityIds, changedAssertionIds: trimmedAssertionIds },
      occurredAt,
    });
  }
}

function refused(code: string, message: string): ConflictException {
  return new ConflictException({ error: { code, message } });
}

function countsOf({ rows }: Plan): Record<string, number> {
  return Object.fromEntries(
    Object.entries(rows)
      .filter(([model, ids]) => ids.length > 0 && model !== 'CoDesignSession' && model !== 'Record')
      .map(([model, ids]) => [model, ids.length]),
  );
}

async function planKnowledge(
  tx: Tx,
  workspaceId: string,
  evidence: readonly string[],
): Promise<KnowledgePlan> {
  const evidenceIds = new Set(evidence);
  const drawnFrom = { where: { sourceEvidenceIds: { hasSome: [...evidence] } } };
  const without = (ids: readonly string[]) => ids.filter((id) => !evidenceIds.has(id));

  const chains = await tx.knowledgeProvenanceChain.findMany({
    ...drawnFrom,
    select: {
      id: true,
      sourceEvidenceIds: true,
      assertion: {
        select: {
          id: true,
          perspectiveTags: true,
          entityAttributes: { select: { entityId: true } },
          relationships: { select: { fromEntityId: true, toEntityId: true } },
        },
      },
    },
  });
  const candidates = await tx.knowledgeCandidateAssertion.findMany({
    ...drawnFrom,
    select: { id: true, sourceEvidenceIds: true, payload: true },
  });

  const about = (chain: (typeof chains)[number]) => [
    ...(chain.assertion?.entityAttributes.map(({ entityId }) => entityId) ?? []),
    ...(chain.assertion?.relationships.flatMap((row) => [row.fromEntityId, row.toEntityId]) ?? []),
  ];
  const restricted = await tx.knowledgeEntity.findMany({
    where: { workspaceId, communityRestrictionId: { not: null } },
    select: { id: true },
  });
  const said = new Set([
    ...chains.flatMap(about),
    ...candidates.flatMap(({ payload }) => JSON.stringify(payload).match(/[\da-f-]{36}/gu) ?? []),
  ]);
  if (
    restricted.some(({ id }) => said.has(id)) ||
    chains.some(({ assertion }) => assertion?.perspectiveTags.includes('community_restricted'))
  ) {
    throw refused(
      'COMMUNITY_RESTRICTED',
      'Knowledge that a community has restricted was drawn from this session, so an administrator cannot delete it alone. Witness cannot yet record the community’s agreement.',
    );
  }

  const goes = <T extends { sourceEvidenceIds: string[] }>(row: T) =>
    without(row.sourceEvidenceIds).length === 0;
  const trim = <T extends { id: string; sourceEvidenceIds: string[] }>(rows: readonly T[]) =>
    rows
      .filter((row) => !goes(row))
      .map(({ id, sourceEvidenceIds }) => ({ id, sourceEvidenceIds: without(sourceEvidenceIds) }));
  const assertionsOf = (some: typeof chains) =>
    some.flatMap(({ assertion }) => (assertion === null ? [] : [assertion.id]));

  return {
    evidenceIds,
    chainIds: chains.filter(goes).map(({ id }) => id),
    assertionIds: assertionsOf(chains.filter(goes)),
    candidateIds: candidates.filter(goes).map(({ id }) => id),
    trimmedChains: trim(chains),
    trimmedCandidates: trim(candidates),
    trimmedAssertionIds: assertionsOf(chains.filter((chain) => !goes(chain))),
    entityIds: [...new Set(chains.filter(goes).flatMap(about))],
  };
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
    EntityAlias: await tx.entityAlias.findMany({
      where: { sourceEvidenceId: { in: [...plan.evidenceIds] } },
      select,
    }),
  };
  return Object.fromEntries(
    Object.entries(found).map(([model, rows]) => [model, rows.map(({ id }) => id)]),
  );
}

/** Returns the entities that nothing is known about any more, and so went too. */
async function eraseKnowledge(tx: Tx, workspaceId: string, plan: KnowledgePlan): Promise<string[]> {
  const assertion = { assertionId: { in: [...plan.assertionIds] } };
  const candidate = { candidateId: { in: [...plan.candidateIds] } };
  await tx.knowledgeEntityAttribute.deleteMany({ where: assertion });
  await tx.knowledgeRelationship.deleteMany({ where: assertion });
  await tx.knowledgeAssertion.deleteMany({ where: { id: assertion.assertionId } });
  await tx.knowledgeProvenanceChain.deleteMany({ where: { id: { in: [...plan.chainIds] } } });
  await tx.knowledgeReviewDecision.deleteMany({ where: candidate });
  await tx.knowledgeCandidateAssertion.deleteMany({ where: { id: candidate.candidateId } });
  // An expression recorded because someone used it in this session.
  await tx.entityAlias.deleteMany({
    where: { sourceEvidenceId: { in: [...plan.evidenceIds] } },
  });

  for (const { id, sourceEvidenceIds } of plan.trimmedChains) {
    await tx.knowledgeProvenanceChain.update({
      where: { id },
      data: { sourceEvidenceIds, sourceUtteranceRefs: Prisma.DbNull },
    });
  }
  for (const { id, sourceEvidenceIds } of plan.trimmedCandidates) {
    await tx.knowledgeCandidateAssertion.update({
      where: { id },
      data: { sourceEvidenceIds, sourceUtteranceRefs: Prisma.DbNull },
    });
  }

  const unknown = await tx.knowledgeEntity.findMany({
    where: {
      id: { in: [...plan.entityIds] },
      attributes: { none: {} },
      relationshipsFrom: { none: {} },
      relationshipsTo: { none: {} },
      aliases: { none: {} },
      mergedFrom: { none: {} },
      mergeLogsAsSurvivor: { none: {} },
      mergeLogsAsMerged: { none: {} },
      assertionsAttributedToGroup: { none: {} },
    },
    select: { id: true },
  });
  const erased: string[] = [];
  for (const { id } of unknown) {
    const mentions = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM "knowledge_candidate_assertion"
      WHERE "workspace_id" = ${workspaceId}::uuid AND strpos("payload"::text, ${id}) > 0
      UNION ALL
      SELECT 1 FROM "knowledge_entity" WHERE "community_restriction_id" = ${id}::uuid
      LIMIT 1`;
    if (mentions.length > 0) continue;
    await tx.knowledgeEntity.delete({ where: { id } });
    erased.push(id);
  }
  return erased;
}

async function eraseSession(tx: Tx, id: string, { rows }: Plan): Promise<void> {
  // These would otherwise stop the evidence, or outlive the session.
  await tx.outcomeSupport.deleteMany({ where: { sessionId: id } });
  await tx.resource.deleteMany({ where: { id: { in: [...(rows['Resource'] ?? [])] } } });
  await tx.agendaItem.deleteMany({ where: { sessionId: id } });
  await tx.sessionJoinAttempt.deleteMany({ where: { joinLink: { sessionId: id } } });
  // The database takes everything else in it along.
  await tx.coDesignSession.delete({ where: { id } });
}

async function eraseRecord(tx: Tx, id: string): Promise<void> {
  const { sourceId } = await tx.record.delete({ where: { id }, select: { sourceId: true } });
  // Where it came from, unless another record came from there too.
  await tx.source.deleteMany({ where: { id: sourceId, records: { none: {} } } });
}

/** Leaves who did what and when, and removes what it said. */
async function eraseAuditDetail(tx: Tx, ids: readonly string[], at: Date): Promise<void> {
  const participants = new Set<string>();
  for (const some of batches(ids)) {
    const about = { subjectId: { in: some } };
    const actors = await tx.actor.findMany({
      where: { kind: 'human', auditEvents: { some: about } },
      select: { id: true, subject: true },
    });
    for (const { id, subject } of actors) {
      if (isParticipantActor(subject)) participants.add(id);
    }
    await tx.auditEvent.updateMany({ where: about, data: { metadata: {}, detailErasedAt: at } });
  }
  // The name a participant gave themselves. What they did stays theirs.
  await tx.actor.updateMany({
    where: { id: { in: [...participants] } },
    data: { displayName: 'A participant' },
  });
}
