/**
 * Erasing what a retention period has ended for, once an administrator
 * confirms it, and anything in a personal workspace whenever its owner does.
 *
 * Everything gathered in a session goes with it, and whatever was drawn only
 * from it: transcripts, summaries, outcomes, reports, uploads and knowledge.
 * Knowledge that other sessions also support loses this source, and is kept
 * from everyone until a reviewer confirms it again. The audit events stay as
 * well, with who did what and when, but no longer say anything about the item.
 *
 * One transaction erases it here and records what is still to be removed
 * elsewhere. Only once that has been committed does `ErasureCleanupService`
 * touch a file, because nothing can bring a deleted file back.
 *
 * It is refused while an item is on hold, is not due, or supports knowledge
 * that a community has restricted: that is no one person's or institution's to
 * destroy, and Witness cannot yet record the community's agreement.
 */

import {
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import type { ErasurePreviewView } from '@witness/contracts';
import {
  attestErasure,
  eraseRetainedItem,
  quarantineKnowledgeAssertion,
  type Actor,
  type RepeatedErasure,
  type RetainedType,
} from '@witness/domain';

import type { Principal } from '../authz/authorization.port.js';
import { PolicyEnforcementService } from '../authz/policy-enforcement.service.js';
import { batches } from '../exports/batches.js';
import { deletedFrom } from '../exports/deleted-items.js';
import { isParticipantActor } from '../exports/workspace-content.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import { lockKnowledge } from '../infrastructure/knowledge-lock.helper.js';
import { appendOutboxEvent } from '../infrastructure/outbox.helper.js';
import { signInReach } from '../infrastructure/sign-in-reach.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { StoragePort } from '../storage/storage.port.js';
import { ErasureCleanupService } from './erasure-cleanup.service.js';
import {
  planErasure,
  refused,
  type ErasurePlan,
  type KnowledgePlan,
  type Tx,
} from './erasure-plan.js';
import { findPlace, type Place } from './place.js';

const TIMEOUT_MS = 60_000;

@Injectable()
export class ErasureService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(StoragePort) private readonly storage: StoragePort | null,
    private readonly authorization: PolicyEnforcementService,
    private readonly cleanup: ErasureCleanupService,
  ) {}

  async preview(
    place: Place,
    type: RetainedType,
    id: string,
    principal: Principal,
  ): Promise<ErasurePreviewView> {
    return this.prisma.$transaction(
      async (tx) => {
        const plan = await planErasure(tx, place, type, id, principal.subject);
        this.requireStorageFor(plan);
        return {
          plan: plan.digest,
          erased: countsOf(plan),
          quarantinedKnowledge: plan.knowledge.mixedChains.length,
          untraceableUploads: plan.untraceableUploads,
        };
      },
      { timeout: TIMEOUT_MS },
    );
  }

  /** `reviewed` is the plan this person was shown, and is confirming. */
  async erase(
    place: Place,
    type: RetainedType,
    id: string,
    reviewed: string,
    principal: Principal,
  ): Promise<void> {
    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();
    const erasureId = randomUUID();
    await this.prisma.$transaction(
      async (tx) => {
        const { id: workspaceId } = await findPlace(tx, place);
        await lockAuthority(tx, principal, workspaceId);
        await lockKnowledge(tx, workspaceId, 'alone');
        const plan = await planErasure(tx, place, type, id, principal.subject);
        if (plan.digest !== reviewed) {
          throw refused(
            'PLAN_CHANGED',
            'What would be deleted has changed since you looked. Nothing was deleted. Look at it again.',
          );
        }
        this.requireStorageFor(plan);
        // Asked again now that nothing can change beneath it.
        await this.requireAuthority(tx, principal, place);

        await carryOut(tx, erasureId, type, id, plan, actor, now);
      },
      { timeout: TIMEOUT_MS },
    );
    // It is erased here whatever happens next, and is tried again until done.
    await this.cleanup.attempt(erasureId);
  }

  /** Without it the files could never be removed, so it is not started. */
  private requireStorageFor(plan: ErasurePlan): void {
    if (plan.storageKeys.length === 0 || this.storage !== null) return;
    throw new ServiceUnavailableException({
      error: {
        code: 'STORAGE_UNAVAILABLE',
        message: 'File storage is unavailable, so nothing was deleted. Try again later.',
      },
    });
  }

  private async requireAuthority(tx: Tx, principal: Principal, place: Place): Promise<void> {
    const account = await tx.user.findFirst({
      where: { id: principal.subject.replace(/^user:/u, ''), accountState: 'active' },
      select: { id: true },
    });
    if (account !== null && (await this.mayErase(tx, principal, place, account.id))) return;
    throw new ForbiddenException({
      error: { code: 'FORBIDDEN', message: 'You may no longer delete this. Nothing was deleted.' },
    });
  }

  /** An owner decides for their own workspace, and for no other. */
  private async mayErase(
    tx: Tx,
    principal: Principal,
    place: Place,
    accountId: string,
  ): Promise<boolean> {
    if (typeof place !== 'string') {
      // The session is asked again too: its sign-in may have just been removed.
      const reach = await signInReach(tx, accountId, principal.sessionId);
      return place.ownerId === accountId && reach?.personal === true;
    }
    const { allowed } = await this.authorization
      .within(tx)
      .decide(principal, 'workspace:erase', { type: 'workspace', workspaceId: place });
    return allowed;
  }
}

/**
 * Everything the plan says, in the caller's transaction. Whoever calls it has
 * established that it may be done, and lets the clean-up run after committing.
 */
export async function carryOut(
  tx: Tx,
  erasureId: string,
  type: RetainedType,
  id: string,
  plan: ErasurePlan,
  actor: Actor,
  now: Date,
  repeats: RepeatedErasure | null = null,
): Promise<void> {
  const { workspaceId, organisationId } = plan;
  const graphEventId = tellsGraph(plan.knowledge) ? randomUUID() : null;
  await tx.erasure.create({
    data: {
      id: erasureId,
      organisationId,
      workspaceId,
      itemType: type,
      itemId: id,
      planDigest: plan.digest,
      confirmedById: actor.id,
      confirmedAt: now,
      graphEventId,
      nextAttemptAt: now,
      files: {
        create: plan.storageKeys.map((storageKey) => ({ id: randomUUID(), storageKey })),
      },
    },
  });

  const erased = Object.values(plan.rows).flat();
  const erasedEntities = await eraseKnowledge(tx, workspaceId, plan.knowledge);
  const removedBefore = (
    await deletedFrom(tx, {
      sessionId: type === 'record' ? [] : [id],
      agendaItemId: plan.rows['AgendaItem'] ?? [],
      reportId: plan.rows['Report'] ?? [],
      outcomeId: ['Decision', 'Commitment', 'ActionItem'].flatMap(
        (model) => plan.rows[model] ?? [],
      ),
    })
  ).flatMap(({ ids }) => ids);
  const hashes = await eraseAuditDetail(
    tx,
    [...new Set([...erased, ...erasedEntities, ...removedBefore])],
    erasureId,
  );
  if (type === 'record') await eraseRecord(tx, id);
  else await eraseSession(tx, id, plan);

  await quarantine(tx, plan.knowledge, erasureId, actor, now);
  if (graphEventId !== null) {
    await tellGraph(tx, graphEventId, { organisationId, workspaceId, id }, plan, now);
  }
  await appendAuditEvent(
    tx,
    type,
    id,
    eraseRetainedItem(type, { workspaceId, erasureId }, countsOf(plan), actor, repeats),
    now,
  );
  const attestation = attestErasure(
    {
      workspaceId,
      itemType: type,
      itemId: id,
      planDigest: plan.digest,
      auditEvents: hashes.length,
      auditHashesDigest: sha256(hashes.sort().join('\n')),
    },
    actor,
    repeats,
  );
  await appendAuditEvent(tx, 'erasure', erasureId, attestation, now);
}

/**
 * Holds the period and everything this person's authority rests on until the
 * deletion ends. A change already under way is waited for, and then seen. A
 * later one waits, and so comes after a deletion that was allowed when made.
 */
async function lockAuthority(tx: Tx, principal: Principal, workspaceId: string): Promise<void> {
  const userId = principal.subject.replace(/^user:/u, '');
  await tx.$queryRaw`SELECT 1 FROM "workspace" WHERE "id" = ${workspaceId}::uuid FOR SHARE`;
  await tx.$queryRaw`
    SELECT 1 FROM "organisation_membership"
    WHERE "user_id" = ${userId}::uuid ORDER BY "id" FOR SHARE`;
  await tx.$queryRaw`
    SELECT 1 FROM "workspace_membership"
    WHERE "user_id" = ${userId}::uuid ORDER BY "id" FOR SHARE`;
  await tx.$queryRaw`
    SELECT 1 FROM "role_assignment"
    WHERE "user_id" = ${userId}::uuid ORDER BY "id" FOR SHARE`;
  // Not only shared: that would let a new membership or role be added for them.
  await tx.$queryRaw`SELECT 1 FROM "witness_user" WHERE "id" = ${userId}::uuid FOR UPDATE`;
}

function countsOf({ rows }: ErasurePlan): Record<string, number> {
  return Object.fromEntries(
    Object.entries(rows)
      .filter(([model, ids]) => ids.length > 0 && model !== 'CoDesignSession' && model !== 'Record')
      .map(([model, ids]) => [model, ids.length]),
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
  await tx.entityAlias.deleteMany({ where: { id: { in: [...plan.aliasIds] } } });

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

/**
 * Knowledge also drawn from elsewhere loses this source. What it says may have
 * come from what is gone, so it goes back to the review queue and is shown
 * nowhere until a reviewer confirms it on the evidence that is left.
 */
async function quarantine(
  tx: Tx,
  { mixedChains, mixedCandidates }: KnowledgePlan,
  erasureId: string,
  actor: Actor,
  now: Date,
): Promise<void> {
  for (const { id, sourceEvidenceIds } of mixedCandidates) {
    await tx.knowledgeCandidateAssertion.update({
      where: { id },
      data: {
        sourceEvidenceIds,
        sourceUtteranceRefs: Prisma.DbNull,
        evidenceErasedAt: now,
        version: { increment: 1 },
      },
    });
  }
  for (const { id, sourceEvidenceIds, assertion } of mixedChains) {
    await tx.knowledgeProvenanceChain.update({
      where: { id },
      data: { sourceEvidenceIds, sourceUtteranceRefs: Prisma.DbNull },
    });
    if (assertion === null) continue;
    await tx.knowledgeAssertion.update({
      where: { id: assertion.id },
      data: { quarantinedAt: now, version: { increment: 1 } },
    });
    await appendAuditEvent(
      tx,
      'knowledge_assertion',
      assertion.id,
      quarantineKnowledgeAssertion(assertion.id, erasureId, sourceEvidenceIds.length, actor),
      now,
    );
    if (assertion.candidateId !== null && !assertion.retracted) {
      await reopenCandidate(tx, assertion.candidateId);
    }
  }
}

/** The reviewer sees what the assertion says, which a correction may have changed. */
async function reopenCandidate(tx: Tx, candidateId: string): Promise<void> {
  const correction = await tx.knowledgeReviewDecision.findFirst({
    where: { candidateId, correctedPayload: { not: Prisma.DbNull } },
    orderBy: { decidedAt: 'desc' },
    select: { correctedPayload: true },
  });
  await tx.knowledgeCandidateAssertion.update({
    where: { id: candidateId },
    data: {
      status: 'pending',
      ...(correction === null ? {} : { payload: correction.correctedPayload as object }),
    },
  });
}

function assertionsLeavingGraph({ assertionIds, mixedChains }: KnowledgePlan): string[] {
  return [...assertionIds, ...mixedChains.flatMap(({ assertion }) => assertion?.id ?? [])];
}

function tellsGraph(knowledge: KnowledgePlan): boolean {
  return assertionsLeavingGraph(knowledge).length + knowledge.entityIds.length > 0;
}

/** The graph is a copy, made by a worker from what the database holds. */
async function tellGraph(
  tx: Tx,
  eventId: string,
  at: { organisationId: string; workspaceId: string; id: string },
  { knowledge }: ErasurePlan,
  occurredAt: Date,
): Promise<void> {
  // Waiting to be copied there, and now gone.
  await tx.outbox.deleteMany({
    where: {
      status: { not: 'dispatched' },
      event: {
        aggregateType: 'knowledge_assertion',
        aggregateId: { in: [...knowledge.assertionIds] },
      },
    },
  });
  await appendOutboxEvent(tx, {
    id: eventId,
    organisationId: at.organisationId,
    workspaceId: at.workspaceId,
    aggregateType: 'co_design_session',
    aggregateId: at.id,
    eventType: 'org.witness.knowledge.assertions.erased.v1',
    payload: { assertionIds: assertionsLeavingGraph(knowledge), entityIds: knowledge.entityIds },
    occurredAt,
  });
}

async function eraseSession(tx: Tx, id: string, { rows }: ErasurePlan): Promise<void> {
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

/**
 * Leaves who did what and when, and removes what it said. Returns the hashes
 * of the events it emptied, which they keep.
 */
async function eraseAuditDetail(
  tx: Tx,
  ids: readonly string[],
  erasureId: string,
): Promise<string[]> {
  const participants = new Set<string>();
  const hashes: string[] = [];
  for (const some of batches(ids)) {
    const events = await tx.auditEvent.findMany({
      where: { subjectId: { in: some }, erasureId: null },
      select: { hash: true, actor: { select: { id: true, kind: true, subject: true } } },
    });
    for (const { hash, actor } of events) {
      hashes.push(hash);
      if (actor.kind === 'human' && isParticipantActor(actor.subject)) participants.add(actor.id);
    }
    await tx.auditEvent.updateMany({
      where: { subjectId: { in: some }, erasureId: null },
      data: { metadata: {}, erasureId },
    });
  }
  // The name a participant gave themselves. What they did stays theirs.
  await tx.actor.updateMany({
    where: { id: { in: [...participants] } },
    data: { displayName: 'A participant' },
  });
  return hashes;
}
