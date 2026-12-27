/**
 * Real-PostgreSQL proof of what confirming a deletion erases, what it must
 * leave alone, and when it is refused.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import { type Actor, type AuditAction } from '@witness/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Principal } from '../authz/authorization.port.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PolicyEnforcementService } from '../authz/policy-enforcement.service.js';
import { PolicyEngineService } from '../authz/policy-engine.service.js';
import { RoleResolutionService } from '../authz/role-resolution.service.js';
import { sha256 } from '../infrastructure/hashing.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { endSignIns, liveSession } from '../../test/live-session.js';
import { ConsentPolicyService } from '../consent/consent-policy.service.js';
import { KnowledgeCandidatesService } from '../knowledge/knowledge-candidates.service.js';
import { KnowledgeEntitiesService } from '../knowledge/knowledge-entities.service.js';
import { KnowledgeGraphQueryService } from '../knowledge/knowledge-graph-query.service.js';
import { PersonalWorkspacesService } from '../personal-workspaces/personal-workspaces.service.js';
import type { StoragePort } from '../storage/storage.port.js';
import { openGate } from '../../test/open-gate.js';
import { ErasureCleanupService } from './erasure-cleanup.service.js';
import type { Tx } from './erasure-plan.js';
import { ErasureService } from './erasure.service.js';
import type { Place } from './place.js';
import { RetentionService } from './retention.service.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[erasure.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[erasure.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

describe.skipIf(prisma === null)('erasure (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  /** What file storage holds, and what it will not delete. */
  const files = new Set<string>();
  const stuck = new Set<string>();
  const deletedFiles: string[] = [];
  const storage = {
    delete: (key: string) => {
      if (stuck.has(key)) return Promise.reject(new Error('unreachable'));
      deletedFiles.push(key);
      files.delete(key);
      return Promise.resolve();
    },
    head: (key: string) => Promise.resolve(files.has(key) ? { key, sizeBytes: 1 } : null),
  } as unknown as StoragePort;
  const policy = new PolicyEnforcementService(
    // Only for callers without a session, of whom there are none here.
    null as never,
    new RoleResolutionService(db),
    new PolicyEngineService(),
  );
  const graph = { isConfigured: () => false } as KnowledgeGraphQueryService;
  const cleanup = new ErasureCleanupService(db, storage, graph, openGate);
  const service = new ErasureService(db, storage, policy, cleanup);
  const retention = new RetentionService(db);
  const candidates = new KnowledgeCandidatesService(db, new ConsentPolicyService(db));

  const organisationId = randomUUID();
  const workspaceId = randomUUID();
  const elsewhere = randomUUID();
  const scope: { organisationId: string; workspaceId: string } = { organisationId, workspaceId };
  const user = { id: randomUUID(), displayName: 'Admin Person' };
  let principal: Principal = {
    subject: `user:${user.id}`,
    displayName: user.displayName,
    kind: 'human',
    roles: [],
  };
  const old = new Date('2015-01-01T00:00:00.000Z');
  /** In everything that must be gone afterwards. */
  let secret = '';
  let admin: Actor;
  let by: { createdById: string };
  const participantActors: string[] = [];

  beforeAll(async () => {
    await db.user.create({
      data: { ...user, email: `${user.id}@test.example`, accountState: 'active' },
    });
    const { sessionId } = await liveSession(db, user.id, { personal: true });
    principal = { ...principal, sessionId };
    await db.organisation.create({ data: { id: organisationId, name: `Org ${organisationId}` } });
    for (const id of [workspaceId, elsewhere]) {
      await db.workspace.create({
        data: { id, organisationId, name: 'Program', status: 'active', retentionMonths: 12 },
      });
    }
    await db.organisationMembership.create({
      data: { id: randomUUID(), organisationId, userId: user.id, state: 'active' },
    });
    await db.roleAssignment.create({
      data: {
        id: randomUUID(),
        scopeType: 'organisation',
        organisationId,
        userId: user.id,
        role: 'admin',
      },
    });
    admin = await resolveActor(db, principal);
    by = { createdById: admin.id };
  });
  beforeEach(() => {
    secret = `secret-${randomUUID()}`;
    files.clear();
    stuck.clear();
    deletedFiles.length = 0;
  });

  afterAll(async () => {
    const inside = { organisationId };
    const actors = { id: { in: [admin.id, ...participantActors] } };
    const erasures = await db.erasure.findMany({ where: inside, select: { id: true } });
    await db.auditEvent.deleteMany({
      where: {
        OR: [{ actorId: actors.id }, { subjectId: { in: erasures.map(({ id }) => id) } }],
      },
    });
    await db.erasure.deleteMany({ where: inside });
    await db.outbox.deleteMany({ where: { event: inside } });
    await db.eventLogEntry.deleteMany({ where: inside });
    await db.knowledgeRelationship.deleteMany({ where: { workspaceId } });
    await db.knowledgeEntityAttribute.deleteMany({ where: { entity: { workspaceId } } });
    await db.knowledgeAssertion.deleteMany({ where: { workspaceId } });
    await db.knowledgeProvenanceChain.deleteMany({ where: { confirmedByActorId: admin.id } });
    await db.knowledgeReviewDecision.deleteMany({ where: { candidate: { workspaceId } } });
    await db.knowledgeCandidateAssertion.deleteMany({ where: { workspaceId } });
    await db.entityAlias.deleteMany({ where: { entity: { workspaceId } } });
    await db.knowledgeEntity.deleteMany({ where: { workspaceId } });
    await db.resource.deleteMany({ where: { workspace: inside } });
    await db.outcomeSupport.deleteMany({ where: inside });
    await db.coDesignSession.deleteMany({ where: inside });
    const records = await db.record.findMany({ where: { workspaceId } });
    await db.record.deleteMany({ where: { workspaceId } });
    await db.source.deleteMany({ where: { id: { in: records.map((row) => row.sourceId) } } });
    await db.roleAssignment.deleteMany({ where: inside });
    await db.organisationMembership.deleteMany({ where: inside });
    await db.workspace.deleteMany({ where: inside });
    await db.organisation.deleteMany({ where: { id: organisationId } });
    await endSignIns(db, [user.id]);
    await db.user.deleteMany({ where: { id: user.id } });
    await db.actor.deleteMany({ where: actors });
    await db.$disconnect();
  });

  const session = async (
    fields: {
      closedAt?: Date | null;
      status?: string;
      organisationId?: string;
      workspaceId?: string;
    } = {},
  ) => {
    const id = randomUUID();
    await db.coDesignSession.create({
      data: {
        ...scope,
        id,
        title: secret,
        purpose: secret,
        sessionType: 'interview',
        deliveryMode: 'in_person',
        status: 'closed',
        participantVisibility: 'visible',
        primaryFacilitatorId: user.id,
        closedAt: old,
        ...fields,
      },
    });
    return id;
  };
  const evidence = async (
    sessionId: string,
    sourceParticipantId: string | null = null,
    where = scope,
  ) => {
    const id = randomUUID();
    await db.evidence.create({
      data: {
        ...where,
        id,
        sessionId,
        evidenceType: 'statement',
        title: secret,
        content: secret,
        capturedAt: old,
        sourceParticipantId,
        attributionMode: sourceParticipantId === null ? 'facilitator_observation' : 'pseudonymous',
        identityVisibility: 'visible_to_all_participants',
      },
    });
    return id;
  };
  const entity = async (label: string, communityRestrictionId: string | null = null) => {
    const id = randomUUID();
    await db.knowledgeEntity.create({
      data: {
        ...scope,
        ...by,
        id,
        entityType: 'topic',
        canonicalLabel: label,
        ontologyVersion: '1',
        communityRestrictionId,
      },
    });
    return id;
  };
  const assertion = async (sourceEvidenceIds: string[], entityId: string, text: string) => {
    const [id, candidateId, provenanceChainId] = [randomUUID(), randomUUID(), randomUUID()];
    const drawn = { sourceEvidenceIds, extractionMethod: 'human' };
    await db.knowledgeCandidateAssertion.create({
      data: {
        ...scope,
        ...drawn,
        id: candidateId,
        assertionType: 'entity_attribute',
        payload: { text, entityId },
        proposedById: admin.id,
      },
    });
    await db.knowledgeProvenanceChain.create({
      data: {
        ...drawn,
        id: provenanceChainId,
        candidateId,
        consentBasis: [],
        confirmedByActorId: admin.id,
        confirmedAt: old,
      },
    });
    await db.knowledgeAssertion.create({
      data: {
        ...scope,
        ...by,
        id,
        candidateId,
        provenanceChainId,
        assertionType: 'entity_attribute',
        confidence: 1,
        validFrom: old,
      },
    });
    await db.knowledgeEntityAttribute.create({
      data: {
        ...by,
        id: randomUUID(),
        entityId,
        attributeKey: 'note',
        attributeValue: text,
        assertionId: id,
        validFrom: old,
      },
    });
    return id;
  };
  /** In the session itself, with a file in storage. */
  const upload = async (sessionId: string, where = scope) => {
    const id = randomUUID();
    const storageKey = `${where.organisationId}/resource/${id}`;
    await db.resource.create({
      data: {
        id,
        workspaceId: where.workspaceId,
        sessionId,
        title: secret,
        resourceType: 'file',
        storageKey,
        uploadedById: user.id,
      },
    });
    files.add(storageKey);
    return storageKey;
  };
  /** As an administrator does it: look, then confirm what was shown. */
  const confirm = async (
    type: 'co_design_session' | 'record',
    id: string,
    using = service,
    place: Place = workspaceId,
  ) => {
    const { plan } = await using.preview(place, type, id, principal);
    await using.erase(place, type, id, plan, principal);
  };
  const erasureOf = (itemId: string) =>
    db.erasure.findFirstOrThrow({ where: { itemId }, include: { files: true } });
  /** The next attempt, without waiting for it. */
  const tryAgain = async (id: string) => {
    await db.erasure.update({ where: { id }, data: { nextAttemptAt: old } });
    await cleanup.runDue();
  };
  /** The same database, except for these. */
  const dbWith = (changed: Record<string, unknown>) =>
    new Proxy(db, {
      get: (target, key) =>
        typeof key === 'string' && key in changed
          ? changed[key]
          : (Reflect.get(target, key) as unknown),
    });
  const said = (
    type: 'co_design_session' | 'report' | 'record' | 'resource',
    id: string,
    { actor = admin, action = 'report.revised' as AuditAction, metadata = {} } = {},
  ) =>
    db.$transaction((tx) =>
      appendAuditEvent(
        tx,
        type,
        id,
        { action, actor, metadata: { reason: secret, ...metadata } },
        old,
      ),
    );
  const actionsOf = async (subjectId: string) =>
    (await db.auditEvent.findMany({ where: { subjectId }, orderBy: { sequence: 'asc' } })).map(
      ({ action }) => action,
    );
  /** Looks through every text and JSON column there is, not only the ones expected. */
  const whereIs = async (text: string) => {
    const columns = await db.$queryRaw<{ table: string; column: string }[]>`
      SELECT table_name AS "table", column_name AS "column" FROM information_schema.columns
      WHERE table_schema = 'public'
        AND data_type IN ('text', 'character varying', 'jsonb', 'ARRAY')`;
    const found: string[] = [];
    for (const { table, column } of columns) {
      const [row] = await db.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "${table}" WHERE strpos("${column}"::text, $1) > 0`,
        text,
      );
      if ((row?.n ?? 0) > 0) found.push(`${table}.${column}`);
    }
    return found;
  };

  it('erases a session with all that came from it, and leaves only that it happened', async () => {
    const id = await session();
    const other = await session({ closedAt: new Date() });
    const participantId = randomUUID();
    await db.sessionParticipant.create({
      data: {
        ...scope,
        id: participantId,
        sessionId: id,
        displayName: secret,
        participantType: 'community_member',
        participationMode: 'in_person',
        identityMode: 'pseudonymous',
        identityVisibility: 'visible_to_all_participants',
        invitationStatus: 'accepted',
        attendanceStatus: 'present',
      },
    });
    const participant = await resolveActor(db, {
      subject: `participant_capture:${participantId}`,
      displayName: secret,
      kind: 'human',
    });
    participantActors.push(participant.id);
    const here = await evidence(id, participantId);
    const [attachment, resource, agendaItem, loose] = Array.from({ length: 4 }, () =>
      randomUUID(),
    ) as [string, string, string, string];
    const file = { originalFilename: secret, contentType: 'audio/mpeg', sizeBytes: 1 };
    await db.evidenceAttachment.create({
      data: {
        ...file,
        id: attachment,
        evidenceId: here,
        kind: 'audio',
        checksumSha256: 'x',
        storageKey: `${organisationId}/evidence-attachment/${attachment}`,
      },
    });
    await db.transcript.create({
      data: { id: randomUUID(), evidenceId: here, attachmentId: attachment, generatedText: secret },
    });
    await db.sessionSummary.create({
      data: { id: randomUUID(), sessionId: id, generatedText: secret, sourceEvidenceIds: [here] },
    });
    await db.agendaItem.create({
      data: {
        id: agendaItem,
        workspaceId,
        sessionId: id,
        title: secret,
        status: 'planned',
        sortOrder: 1,
      },
    });
    for (const [resourceId, place] of [
      [resource, { sessionId: id }],
      [loose, { agendaItemId: agendaItem }],
    ] as const) {
      await db.resource.create({
        data: {
          ...file,
          ...place,
          id: resourceId,
          workspaceId,
          title: secret,
          resourceType: 'file',
          storageKey: `${organisationId}/resource/${resourceId}`,
          uploadedById: user.id,
        },
      });
    }
    const decision = randomUUID();
    await db.decision.create({
      data: {
        ...scope,
        id: decision,
        sessionId: id,
        title: secret,
        statement: secret,
        proposedById: admin.id,
        proposedAt: old,
      },
    });
    await db.outcomeSupport.create({
      data: {
        ...scope,
        id: randomUUID(),
        sessionId: id,
        outcomeType: 'decision',
        outcomeId: decision,
        basis: 'validated_evidence',
        evidenceId: here,
        evidenceVersion: 1,
        evidenceVerificationStatus: 'validated',
        rationale: secret,
        recordedAt: old,
        recordedById: admin.id,
      },
    });
    const report = randomUUID();
    await db.report.create({ data: { ...scope, ...by, id: report, sessionId: id, title: secret } });
    await said('co_design_session', id);
    await said('report', report, { actor: participant });
    // Uploaded here, and removed by someone before the period ended.
    const removed = randomUUID();
    const place = { workspaceId, sessionId: '', agendaItemId: agendaItem };
    await said('resource', removed, { action: 'resource.uploaded', metadata: place });
    await said('resource', removed, { action: 'resource.removed', metadata: place });

    const water = await entity('Water');
    const onlyHere = await entity(secret);
    const gone = await assertion([here], onlyHere, secret);
    const alsoGone = await assertion([here], water, secret);
    const there = await evidence(other);
    const shared = await assertion([here, there], water, 'Known from two sessions');
    await db.entityAlias.create({
      data: {
        id: randomUUID(),
        entityId: water,
        aliasText: secret,
        sourceEvidenceId: here,
        contributedById: admin.id,
      },
    });
    await db.evidence.update({ where: { id: there }, data: { title: 'x', content: 'x' } });
    await db.coDesignSession.update({ where: { id: other }, data: { title: 'x', purpose: 'x' } });

    const preview = await service.preview(workspaceId, 'co_design_session', id, principal);
    expect(preview).toMatchObject({
      erased: { Evidence: 1, Transcript: 1, Resource: 2, Report: 1, KnowledgeAssertion: 2 },
      quarantinedKnowledge: 1,
      untraceableUploads: 0,
    });
    expect(deletedFiles).toEqual([]);

    const hashes = await db.auditEvent.findMany({
      where: { subjectId: { in: [id, report, removed] } },
      select: { hash: true },
    });
    await service.erase(workspaceId, 'co_design_session', id, preview.plan, principal);

    expect(await whereIs(secret)).toEqual([]);
    expect(deletedFiles.sort()).toEqual(
      [
        `${organisationId}/evidence-attachment/${attachment}`,
        `${organisationId}/resource/${loose}`,
        `${organisationId}/resource/${resource}`,
      ].sort(),
    );

    // What other sessions gave stays, and no longer cites this one.
    expect(await db.evidence.count({ where: { id: there } })).toBe(1);
    const kept = await db.knowledgeAssertion.findUniqueOrThrow({
      where: { id: shared },
      include: { provenanceChain: true, candidate: true },
    });
    expect(kept.provenanceChain.sourceEvidenceIds).toEqual([there]);
    expect(kept.candidate).toMatchObject({ sourceEvidenceIds: [there], status: 'pending' });
    expect(kept.quarantinedAt).not.toBeNull();
    expect(await db.knowledgeEntity.count({ where: { id: { in: [water, onlyHere] } } })).toBe(1);

    // Who did what and when is still there, and says so where detail is gone.
    const events = await db.auditEvent.findMany({
      where: { subjectId: { in: [id, report] } },
      include: { actor: true },
      orderBy: { sequence: 'asc' },
    });
    expect(events).toMatchObject([
      { subjectId: id, action: 'report.revised', metadata: {}, occurredAt: old },
      { subjectId: report, metadata: {}, actor: { displayName: 'A participant' } },
      {
        subjectId: id,
        action: 'co_design_session.erased',
        metadata: { workspaceId, Evidence: '1' },
        actor: { displayName: user.displayName },
        erasureId: null,
        previousHash: events[0]?.hash,
      },
    ]);
    const erasure = await erasureOf(id);
    expect(events.map((event) => event.erasureId)).toEqual([erasure.id, erasure.id, null]);
    expect(
      await db.auditEvent.findMany({
        where: { subjectId: removed },
        orderBy: { sequence: 'asc' },
      }),
    ).toMatchObject([
      { action: 'resource.uploaded', metadata: {}, erasureId: erasure.id },
      { action: 'resource.removed', metadata: {}, erasureId: erasure.id },
    ]);

    // A separate attestation says which events were emptied, by the hashes they keep.
    const [attested, completed] = await db.auditEvent.findMany({
      where: { subjectType: 'erasure', subjectId: erasure.id },
      include: { actor: true },
      orderBy: { sequence: 'asc' },
    });
    const emptied = await db.auditEvent.findMany({ where: { erasureId: erasure.id } });
    expect(emptied.map(({ hash }) => hash)).toEqual(
      expect.arrayContaining(hashes.map(({ hash }) => hash)),
    );
    expect(attested).toMatchObject({
      action: 'erasure.confirmed',
      actor: { id: admin.id },
      metadata: {
        itemId: id,
        planDigest: preview.plan,
        auditEvents: String(emptied.length),
        auditHashesDigest: sha256(
          emptied
            .map(({ hash }) => hash)
            .sort()
            .join('\n'),
        ),
      },
    });
    expect(completed).toMatchObject({
      action: 'erasure.completed',
      actor: { kind: 'system' },
      metadata: { files: '3', graph: 'not_in_use' },
    });
    expect(erasure.completedAt).not.toBeNull();

    // The graph's worker is told what to take out and what to copy again.
    const [told] = await db.eventLogEntry.findMany({
      where: { aggregateId: id },
      include: { outbox: true },
    });
    expect(told).toMatchObject({
      eventType: 'org.witness.knowledge.assertions.erased.v1',
      outbox: { status: 'pending', destination: 'graph-projector' },
    });
    const payload = told?.payload as Record<string, string[]>;
    expect(payload['assertionIds']?.sort()).toEqual([gone, alsoGone, shared].sort());
    expect(payload['entityIds']?.sort()).toEqual([water, onlyHere].sort());
  });

  it('erases a record and where it came from, unless another came from there too', async () => {
    const [first, second, sourceId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.source.create({
      data: { id: sourceId, kind: 'meeting', label: 'Origin', occurredAt: old },
    });
    for (const id of [first, second]) {
      await db.record.create({
        data: {
          id,
          workspaceId,
          title: secret,
          body: secret,
          reviewState: 'confirmed',
          sourceId,
          capturedById: admin.id,
          capturedAt: old,
        },
      });
      await said('record', id);
    }
    await confirm('record', first);
    expect(await db.record.count({ where: { id: { in: [first, second] } } })).toBe(1);
    expect(await db.source.count({ where: { id: sourceId } })).toBe(1);

    await confirm('record', second);
    expect(await db.source.count({ where: { id: sourceId } })).toBe(0);
    expect(await whereIs(secret)).toEqual([]);
    expect(await actionsOf(second)).toEqual(['report.revised', 'record.erased']);
  });

  it('refuses what is on hold, not due, still open, or in another program', async () => {
    const held = await session();
    await retention.setHold(workspaceId, 'co_design_session', held, 'Under appeal', principal);
    const cases = [
      [workspaceId, held, 409, 'ITEM_ON_HOLD'],
      [workspaceId, await session({ closedAt: new Date() }), 409, 'ITEM_NOT_DUE'],
      [workspaceId, await session({ closedAt: null }), 409, 'ITEM_NOT_DUE'],
      [elsewhere, await session(), 404, 'ITEM_NOT_FOUND'],
    ] as const;
    for (const [place, id, status, code] of cases) {
      const refusal = { status, response: { error: { code } } };
      const item = [place, 'co_design_session', id] as const;
      await expect(service.preview(...item, principal)).rejects.toMatchObject(refusal);
      await expect(service.erase(...item, 'x', principal)).rejects.toMatchObject(refusal);
      expect(await db.coDesignSession.count({ where: { id } })).toBe(1);
    }
  });

  it('refuses where a community has restricted what was drawn from it', async () => {
    const id = await session();
    const here = await evidence(id);
    const community = await entity('Community');
    const refusal = { status: 409, response: { error: { code: 'COMMUNITY_RESTRICTED' } } };

    const tagged = await assertion([here], await entity('Open'), 'Said');
    await db.knowledgeAssertion.update({
      where: { id: tagged },
      data: { perspectiveTags: ['community_restricted'] },
    });
    await expect(confirm('co_design_session', id)).rejects.toMatchObject(refusal);

    await db.knowledgeAssertion.update({ where: { id: tagged }, data: { perspectiveTags: [] } });
    // Only proposed so far, about something restricted.
    await db.knowledgeCandidateAssertion.create({
      data: {
        ...scope,
        id: randomUUID(),
        assertionType: 'entity_attribute',
        payload: { entityId: await entity('Sacred', community) },
        sourceEvidenceIds: [here],
        extractionMethod: 'human',
        proposedById: admin.id,
      },
    });
    await expect(confirm('co_design_session', id)).rejects.toMatchObject(refusal);
    expect(await db.evidence.count({ where: { id: here } })).toBe(1);
  });

  it('refuses where an expression from the session belongs to something restricted', async () => {
    const refusal = { status: 409, response: { error: { code: 'COMMUNITY_RESTRICTED' } } };
    const community = await entity('Community of the alias');
    const restricted = await entity('Restricted', community);
    const [merged, tagged] = [await entity('Merged into it'), await entity('Tagged')];
    await db.knowledgeEntity.update({
      where: { id: merged },
      data: { status: 'merged', mergedIntoId: restricted },
    });
    const elsewhereEvidence = await evidence(await session({ closedAt: new Date() }));
    const about = await assertion([elsewhereEvidence], tagged, 'Said elsewhere');
    await db.knowledgeAssertion.update({
      where: { id: about },
      data: { perspectiveTags: ['community_restricted'] },
    });
    for (const entityId of [restricted, merged, tagged]) {
      const id = await session();
      const sourceEvidenceId = await evidence(id);
      await db.entityAlias.create({
        data: {
          id: randomUUID(),
          entityId,
          aliasText: 'What they call it',
          sourceEvidenceId,
          contributedById: admin.id,
        },
      });
      await expect(confirm('co_design_session', id)).rejects.toMatchObject(refusal);
      expect(await db.entityAlias.count({ where: { sourceEvidenceId } })).toBe(1);
    }
  });

  it('deletes only what was reviewed, by someone who still may', async () => {
    const id = await session();
    const { plan } = await service.preview(workspaceId, 'co_design_session', id, principal);
    const erase = (who = principal) =>
      service.erase(workspaceId, 'co_design_session', id, plan, who);
    const refusal = (code: string) => ({ response: { error: { code } } });
    const months = (retentionMonths: number) =>
      db.workspace.update({ where: { id: workspaceId }, data: { retentionMonths } });

    // Added since.
    const added = await evidence(id);
    await expect(erase()).rejects.toMatchObject(refusal('PLAN_CHANGED'));
    await db.evidence.delete({ where: { id: added } });
    // The policy changed since, though this is past it either way.
    await months(24);
    await expect(erase()).rejects.toMatchObject(refusal('PLAN_CHANGED'));
    await months(1200);
    await expect(erase()).rejects.toMatchObject(refusal('ITEM_NOT_DUE'));
    await months(12);
    // Put on hold since.
    await retention.setHold(workspaceId, 'co_design_session', id, 'Under appeal', principal);
    await expect(erase()).rejects.toMatchObject(refusal('ITEM_ON_HOLD'));
    await retention.setHold(workspaceId, 'co_design_session', id, null, principal);
    // Reviewed by someone else.
    await expect(erase({ ...principal, subject: `user:${randomUUID()}` })).rejects.toMatchObject(
      refusal('PLAN_CHANGED'),
    );
    // No longer an administrator, or no longer here at all.
    await db.roleAssignment.updateMany({ where: { organisationId }, data: { role: 'viewer' } });
    await expect(erase()).rejects.toMatchObject(refusal('FORBIDDEN'));
    await db.roleAssignment.updateMany({
      where: { organisationId },
      data: { role: 'admin' },
    });
    await db.user.update({ where: { id: user.id }, data: { accountState: 'suspended' } });
    await expect(erase()).rejects.toMatchObject(refusal('FORBIDDEN'));
    await db.user.update({ where: { id: user.id }, data: { accountState: 'active' } });
    expect(await db.coDesignSession.count({ where: { id } })).toBe(1);

    await erase();
    expect(await db.coDesignSession.count({ where: { id } })).toBe(0);
  });

  it('keeps trying a file that could not be deleted, and is complete only once it is gone', async () => {
    const id = await session();
    const [first, second] = [await upload(id), await upload(id)];
    const nowhere = new ErasureService(db, null, policy, cleanup);
    await expect(confirm('co_design_session', id, nowhere)).rejects.toMatchObject({ status: 503 });
    expect(await actionsOf(id)).toEqual([]);

    stuck.add(second);
    await confirm('co_design_session', id);
    // Erased here, and one file with it. The other is known to be left.
    expect(await db.coDesignSession.count({ where: { id } })).toBe(0);
    expect([...files]).toEqual([second]);
    const after = await erasureOf(id);
    expect(after).toMatchObject({ completedAt: null, attempts: 1 });
    expect(after.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(await actionsOf(after.id)).toEqual(['erasure.confirmed']);
    expect((await retention.view(workspaceId)).unfinished).toMatchObject([
      { id: after.id, type: 'co_design_session', filesLeft: 1 },
    ]);

    await tryAgain(after.id);
    expect(await erasureOf(id)).toMatchObject({ completedAt: null, attempts: 2 });

    stuck.clear();
    await tryAgain(after.id);
    expect(files.size).toBe(0);
    // The one that was already gone was not asked for again.
    expect(deletedFiles).toEqual([first, second]);
    expect((await erasureOf(id)).completedAt).not.toBeNull();
    expect(await actionsOf(after.id)).toEqual(['erasure.confirmed', 'erasure.completed']);
    expect((await retention.view(workspaceId)).unfinished).toEqual([]);
  });

  it('does not take a storage service at its word that a file is gone', async () => {
    const id = await session();
    const key = await upload(id);
    const lying = { ...storage, delete: () => Promise.resolve() } as unknown as StoragePort;
    const trusting = new ErasureCleanupService(db, lying, graph, openGate);
    await confirm('co_design_session', id, new ErasureService(db, storage, policy, trusting));
    expect(await erasureOf(id)).toMatchObject({ completedAt: null, files: [{ removedAt: null }] });
    expect(files.has(key)).toBe(true);
    await tryAgain((await erasureOf(id)).id);
    expect((await erasureOf(id)).completedAt).not.toBeNull();
  });

  it('deletes what a recovery says was erased, also without a record, and nothing else', async () => {
    const name = () => `${randomUUID()}/evidence-attachment/${randomUUID()}`;
    const [erased, unclaimed, failing] = [name(), name(), name()];
    const recorded = await upload(await session());
    for (const key of [erased, unclaimed, failing]) files.add(key);
    stuck.add(failing);
    const keys = [erased, failing, recorded];
    await db.erasedFile.createMany({
      data: keys.map((storageKey) => ({ storageKey, erasureId: randomUUID() })),
    });
    await cleanup.runDue();
    // One is not gone, and a record speaks of the other: neither passes for done.
    expect([...files].sort()).toEqual([unclaimed, failing, recorded].sort());
    const left = async () =>
      (await db.erasedFile.findMany({ where: { storageKey: { in: keys }, removedAt: null } })).map(
        ({ storageKey }) => storageKey,
      );
    expect((await left()).sort()).toEqual([failing, recorded].sort());
    stuck.clear();
    await cleanup.runDue();
    expect(await left()).toEqual([recorded]);
    expect([...files].sort()).toEqual([unclaimed, recorded].sort());
    await db.erasedFile.deleteMany({ where: { storageKey: { in: keys } } });
  });

  it('touches no file unless the database has committed', async () => {
    const id = await session();
    const key = await upload(id);
    // Whatever stops the transaction at its very end.
    const $transaction = (work: (tx: unknown) => Promise<unknown>, options: object) =>
      db.$transaction(async (tx) => {
        await work(tx);
        if ((await tx.erasure.count({ where: { itemId: id } })) > 0) throw new Error('commit');
      }, options);
    const { plan } = await service.preview(workspaceId, 'co_design_session', id, principal);
    await expect(
      new ErasureService(dbWith({ $transaction }), storage, policy, cleanup).erase(
        workspaceId,
        'co_design_session',
        id,
        plan,
        principal,
      ),
    ).rejects.toThrow('commit');
    expect(deletedFiles).toEqual([]);
    expect(files.has(key)).toBe(true);
    expect(await db.coDesignSession.count({ where: { id } })).toBe(1);
    expect(await db.erasure.count({ where: { itemId: id } })).toBe(0);
    await confirm('co_design_session', id);
    expect(files.size).toBe(0);
  });

  it('recovers when the database fails after files have been deleted', async () => {
    const id = await session();
    const keys = [await upload(id), await upload(id)];
    // The database goes away once the first file is gone, before that is noted.
    const down = dbWith({
      erasureFile: {
        findMany: (query: object) => db.erasureFile.findMany(query),
        update: () => Promise.reject(new Error('connection lost')),
      },
    });
    const interrupted = new ErasureCleanupService(down, storage, graph, openGate);
    await confirm('co_design_session', id, new ErasureService(db, storage, policy, interrupted));
    expect(files.size).toBe(0);
    const between = await erasureOf(id);
    expect(between.completedAt).toBeNull();
    expect(between.files.map(({ removedAt }) => removedAt)).toEqual([null, null]);

    // Then only the last step fails. It is not half recorded.
    const last = dbWith({ $transaction: () => Promise.reject(new Error('connection lost')) });
    await db.erasure.update({ where: { id: between.id }, data: { nextAttemptAt: old } });
    await new ErasureCleanupService(last, storage, graph, openGate).attempt(between.id);
    expect((await erasureOf(id)).completedAt).toBeNull();

    await tryAgain(between.id);
    expect((await erasureOf(id)).completedAt).not.toBeNull();
    expect(deletedFiles.sort()).toEqual([...keys, ...keys].sort());
    expect(await actionsOf(between.id)).toEqual(['erasure.confirmed', 'erasure.completed']);
  });

  it('waits for the graph, and until then shows nothing of what was erased', async () => {
    const id = await session();
    const here = await evidence(id);
    const there = await evidence(await session({ closedAt: new Date() }));
    const [kept, gone] = [await entity('Kept'), await entity('Gone')];
    const erased = await assertion([here], gone, 'x');
    const mixed = await assertion([here, there], kept, 'x');
    const fine = await assertion([there], kept, 'x');
    const node = (nodeId: string) => ({ id: nodeId });
    const edge = (assertionId: string, toEntityId: string) => ({
      assertionId,
      fromEntityId: kept,
      toEntityId,
    });
    const other = await entity('Reached only through what is hidden');
    const close = await entity('Close by');
    const stale = {
      neighbourhood: () =>
        Promise.resolve({
          nodes: [kept, gone, other, close].map(node),
          edges: [edge(erased, gone), edge(mixed, other), edge(fine, close)],
        }),
      search: () => Promise.resolve([node(kept), node(gone)]),
      provenanceForNode: () =>
        Promise.resolve(
          [erased, mixed, fine].map((assertionId) => ({
            assertionId,
            provenanceChainId: randomUUID(),
            sourceEvidenceIds: [here, there],
          })),
        ),
    };
    const reads = new KnowledgeGraphQueryService(db);
    Object.assign(reads, { repository: stale });
    const inUse = { isConfigured: () => true } as KnowledgeGraphQueryService;
    const waiting = new ErasureCleanupService(db, storage, inUse, openGate);
    await confirm('co_design_session', id, new ErasureService(db, storage, policy, waiting));

    const shown = await reads.neighbourhood(organisationId, workspaceId, kept, true);
    expect(shown.nodes.map((row) => row.id)).toEqual([kept, close]);
    expect(shown.edges.map((row) => row.assertionId)).toEqual([fine]);
    expect(await reads.search(organisationId, workspaceId, 'x')).toEqual([node(kept)]);
    expect(await reads.provenanceForNode(organisationId, workspaceId, kept)).toMatchObject([
      { assertionId: fine, sourceEvidenceIds: [there] },
    ]);
    await expect(
      reads.neighbourhood(organisationId, workspaceId, gone, true),
    ).rejects.toMatchObject({ status: 404 });

    // Complete only once the graph's worker has been.
    const erasure = await erasureOf(id);
    expect(erasure).toMatchObject({ completedAt: null, attempts: 0 });
    await db.outbox.update({
      where: { eventId: erasure.graphEventId ?? '' },
      data: { status: 'dispatched' },
    });
    await db.erasure.update({ where: { id: erasure.id }, data: { nextAttemptAt: old } });
    await waiting.runDue();
    expect((await erasureOf(id)).completedAt).not.toBeNull();
  });

  it('shows knowledge that lost a source again only once a reviewer confirms it', async () => {
    const id = await session();
    const here = await evidence(id);
    const there = await evidence(await session({ closedAt: new Date() }));
    const about = await entity('Reviewed again');
    const [supported, unsupported] = [
      await assertion([here, there], about, 'Still true'),
      await assertion([here, there], about, 'No longer true'),
    ];
    const candidateOf = async (assertionId: string) =>
      (await db.knowledgeAssertion.findUniqueOrThrow({ where: { id: assertionId } }))
        .candidateId as string;
    // A reviewer had corrected what this one says.
    await db.knowledgeReviewDecision.create({
      data: {
        id: randomUUID(),
        candidateId: await candidateOf(supported),
        reviewerActorId: admin.id,
        decision: 'approved',
        correctedPayload: { text: 'Corrected', entityId: about },
        decidedAt: old,
        reviewDurationMs: 1,
      },
    });
    await confirm('co_design_session', id);

    const review = async (assertionId: string, decision: 'approved' | 'rejected', more = {}) =>
      candidates.review(
        organisationId,
        workspaceId,
        await candidateOf(assertionId),
        { decision, reviewStartedAt: new Date().toISOString(), ...more },
        principal,
      );
    const waiting = (await candidates.list(workspaceId, 'pending')).filter(
      ({ evidenceErased }) => evidenceErased,
    );
    expect(waiting.find((row) => row.payload['text'] === 'Corrected')).toMatchObject({
      sourceEvidenceIds: [there],
    });
    await expect(
      review(supported, 'approved', { sensitivityClass: 'public' }),
    ).rejects.toMatchObject({ response: { error: { code: 'CONFIRM_AS_IT_IS' } } });

    await review(supported, 'approved');
    await review(unsupported, 'rejected', { rationale: 'Nothing left says so' });
    const after = (assertionId: string) =>
      db.knowledgeAssertion.findUniqueOrThrow({ where: { id: assertionId } });
    expect(await after(supported)).toMatchObject({ quarantinedAt: null, retractedAt: null });
    const refused = await after(unsupported);
    // Only the one confirmed on what is left may be exported again.
    const erasedAt = async (assertionId: string) => {
      const where = { id: await candidateOf(assertionId) };
      return (await db.knowledgeCandidateAssertion.findUniqueOrThrow({ where })).evidenceErasedAt;
    };
    expect(await erasedAt(supported)).toBeNull();
    expect(await erasedAt(unsupported)).not.toBeNull();
    expect(refused.quarantinedAt).not.toBeNull();
    expect(refused.retractedAt).not.toBeNull();
    expect(await actionsOf(supported)).toEqual([
      'knowledge_assertion.quarantined',
      'knowledge_assertion.revalidated',
    ]);
    // The same assertion, not another one like it, and the graph is told.
    expect(
      await db.knowledgeAssertion.count({ where: { candidateId: await candidateOf(supported) } }),
    ).toBe(1);
    expect(await db.eventLogEntry.count({ where: { aggregateId: supported } })).toBe(1);
  });

  it.each([
    ['rejected', 'rejected', true],
    ['clarification_requested', 'needs_clarification', true],
    ['approved', 'confirmed', false],
  ] as const)(
    'when a proposal that never became knowledge is %s after a deletion, it is %s and kept from exports: %s',
    async (decision, status, kept) => {
      const [id, other] = [await session(), await session({ closedAt: new Date() })];
      const [here, there] = [await evidence(id), await evidence(other)];
      const payload = {
        assertionType: 'entity_attribute',
        entityId: await entity(`Proposed about ${randomUUID()}`),
        attributeKey: 'note',
        attributeValue: 'Proposed',
      };
      const candidateId = randomUUID();
      await db.knowledgeCandidateAssertion.create({
        data: {
          ...scope,
          id: candidateId,
          assertionType: 'entity_attribute',
          payload,
          sourceEvidenceIds: [here, there],
          extractionMethod: 'human_manual',
          proposedById: admin.id,
        },
      });
      await confirm('co_design_session', id);
      const review = (more = {}) =>
        candidates.review(
          organisationId,
          workspaceId,
          candidateId,
          {
            decision,
            rationale: 'Because',
            reviewStartedAt: new Date().toISOString(),
            ...more,
          } as never,
          principal,
        );

      // Confirming other words would not say that the original ones hold.
      const correctedPayload = { ...payload, attributeValue: 'Corrected' };
      await expect(review({ correctedPayload })).rejects.toMatchObject({
        response: { error: { code: 'CONFIRM_AS_IT_IS' } },
      });
      await review();

      const row = await db.knowledgeCandidateAssertion.findUniqueOrThrow({
        where: { id: candidateId },
      });
      expect(row).toMatchObject({ status, payload, sourceEvidenceIds: [there] });
      expect(row.evidenceErasedAt !== null).toBe(kept);
    },
  );

  it('says how many uploads were removed before their session was recorded', async () => {
    const id = await session();
    const metadata = { workspaceId };
    await db.coDesignSession.update({ where: { id }, data: { createdAt: old } });
    await said('resource', randomUUID(), { action: 'resource.removed', metadata });
    const preview = await service.preview(workspaceId, 'co_design_session', id, principal);
    expect(preview.untraceableUploads).toBe(1);
  });

  it('lets nothing but a recorded erasure change an audit event, and only its detail', async () => {
    const id = await session();
    await said('co_design_session', id);
    const event = await db.auditEvent.findFirstOrThrow({ where: { subjectId: id } });
    await confirm('co_design_session', id);
    const erasureId = (await erasureOf(id)).id;
    const intact = await session();
    await said('co_design_session', intact);
    const other = await db.auditEvent.findFirstOrThrow({ where: { subjectId: intact } });
    const changes = [
      [other.id, { metadata: {} }],
      [other.id, { action: 'report.approved' }],
      [other.id, { metadata: {}, erasureId, hash: 'x' }],
      [other.id, { metadata: { reason: 'Something else' }, erasureId }],
      [event.id, { metadata: { reason: 'Put back' }, erasureId: null }],
    ] as const;
    for (const [where, data] of changes) {
      await expect(db.auditEvent.update({ where: { id: where }, data })).rejects.toThrow();
    }
    expect(await db.auditEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({
      hash: event.hash,
      previousHash: event.previousHash,
      action: event.action,
      actorId: event.actorId,
    });
  });

  it('takes no new knowledge from evidence that is being erased', async () => {
    const id = await session();
    const here = await evidence(id);
    const about = await entity('Named meanwhile');
    const { plan } = await service.preview(workspaceId, 'co_design_session', id, principal);
    const alias = new KnowledgeEntitiesService(db).addAlias(
      workspaceId,
      about,
      { aliasText: secret, sourceEvidenceId: here } as never,
      principal,
    );
    const erase = service.erase(workspaceId, 'co_design_session', id, plan, principal);
    const [added, erased] = await Promise.allSettled([alias, erase]);
    // Either order is right. Both succeeding is not.
    expect([added.status, erased.status].sort()).toEqual(['fulfilled', 'rejected']);
  });

  /** Every way the deletion could stop being allowed while it is under way. */
  const membership = () => ({ organisationId_userId: { organisationId, userId: user.id } });
  const changes: [string, string, (tx: Tx) => Promise<unknown>, () => Promise<unknown>][] = [
    [
      'a longer retention period',
      'ITEM_NOT_DUE',
      (tx) => tx.workspace.update({ where: { id: workspaceId }, data: { retentionMonths: 1200 } }),
      () => db.workspace.update({ where: { id: workspaceId }, data: { retentionMonths: 12 } }),
    ],
    [
      'no retention period',
      'ITEM_NOT_DUE',
      (tx) => tx.workspace.update({ where: { id: workspaceId }, data: { retentionMonths: null } }),
      () => db.workspace.update({ where: { id: workspaceId }, data: { retentionMonths: 12 } }),
    ],
    [
      'a lesser role',
      'FORBIDDEN',
      (tx) => tx.roleAssignment.updateMany({ where: { organisationId }, data: { role: 'reader' } }),
      () => db.roleAssignment.updateMany({ where: { organisationId }, data: { role: 'admin' } }),
    ],
    [
      'no role',
      'FORBIDDEN',
      (tx) => tx.roleAssignment.deleteMany({ where: { organisationId } }),
      () =>
        db.roleAssignment.create({
          data: {
            id: randomUUID(),
            scopeType: 'organisation',
            organisationId,
            userId: user.id,
            role: 'admin',
          },
        }),
    ],
    [
      'a suspended organisation membership',
      'FORBIDDEN',
      (tx) =>
        tx.organisationMembership.update({ where: membership(), data: { state: 'suspended' } }),
      () => db.organisationMembership.update({ where: membership(), data: { state: 'active' } }),
    ],
    [
      'a suspended membership of the program, which there was none of before',
      'FORBIDDEN',
      (tx) =>
        tx.workspaceMembership.create({
          data: { id: randomUUID(), workspaceId, userId: user.id, state: 'suspended' },
        }),
      () => db.workspaceMembership.deleteMany({ where: { workspaceId } }),
    ],
    [
      'a suspended account',
      'FORBIDDEN',
      (tx) => tx.user.update({ where: { id: user.id }, data: { accountState: 'suspended' } }),
      () => db.user.update({ where: { id: user.id }, data: { accountState: 'active' } }),
    ],
  ];
  const gate = () => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  };
  const isWaiting = async (work: Promise<unknown>) =>
    Promise.race([
      work.then(
        () => false,
        () => false,
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 300)),
    ]);

  it.each(changes)('waits for %s already under way, and is then refused', async (...change) => {
    const [, code, make, undo] = change;
    const id = await session();
    const { plan } = await service.preview(workspaceId, 'co_design_session', id, principal);
    const [made, finish] = [gate(), gate()];
    const changing = db.$transaction(async (tx) => {
      await make(tx);
      made.open();
      await finish.opened;
    });
    await made.opened;
    const erase = service.erase(workspaceId, 'co_design_session', id, plan, principal);
    const settled = Promise.allSettled([erase]);
    try {
      expect(await isWaiting(erase)).toBe(true);
      finish.open();
      await changing;
      expect(await settled).toMatchObject([
        { status: 'rejected', reason: { response: { error: { code } } } },
      ]);
      expect(await db.coDesignSession.count({ where: { id } })).toBe(1);
    } finally {
      finish.open();
      await Promise.allSettled([changing, settled]);
      await undo();
    }
  });

  it.each(changes)('makes %s wait until a deletion already allowed is done', async (...change) => {
    const [, , make, undo] = change;
    const id = await session();
    const { plan } = await service.preview(workspaceId, 'co_design_session', id, principal);
    const [allowed, finish] = [gate(), gate()];
    // Stops once the deletion has been allowed, and before anything is deleted.
    const pausing = {
      within: (tx: Tx) => ({
        decide: async (...asked: Parameters<PolicyEnforcementService['decide']>) => {
          const decision = await policy.within(tx).decide(...asked);
          allowed.open();
          await finish.opened;
          return decision;
        },
      }),
    } as unknown as PolicyEnforcementService;
    const erase = new ErasureService(db, storage, pausing, cleanup).erase(
      workspaceId,
      'co_design_session',
      id,
      plan,
      principal,
    );
    const settled = Promise.allSettled([erase]);
    await Promise.race([allowed.opened, settled]);
    const changing = db.$transaction((tx) => make(tx));
    const changed = Promise.allSettled([changing]);
    try {
      expect(await isWaiting(changing)).toBe(true);
      finish.open();
      expect(await settled).toMatchObject([{ status: 'fulfilled' }]);
      expect(await changed).toMatchObject([{ status: 'fulfilled' }]);
      expect(await db.coDesignSession.count({ where: { id } })).toBe(0);
    } finally {
      finish.open();
      await Promise.allSettled([settled, changed]);
      await undo();
    }
  });

  it('lets an owner erase from their own workspace at any time, once it is not in use', async () => {
    await new PersonalWorkspacesService(db).ensure(user);
    const own = await db.workspace.findFirstOrThrow({
      where: { organisation: { personalOwnerId: user.id } },
    });
    const place = { ownerId: user.id };
    const mine = { organisationId: own.organisationId, workspaceId: own.id };
    try {
      const id = await session({ ...mine, status: 'open', closedAt: null });
      const erase = () => confirm('co_design_session', id, service, place);
      await expect(erase()).rejects.toMatchObject({
        response: { error: { code: 'SESSION_OPEN' } },
      });
      await db.coDesignSession.update({
        where: { id },
        data: { status: 'closed', closedAt: new Date() },
      });

      const [institutional, x] = [await session(), 'x'];
      const refusal = { status: 404 };
      await expect(
        service.erase(place, 'co_design_session', institutional, x, principal),
      ).rejects.toMatchObject(refusal);
      await expect(
        service.erase(own.id, 'co_design_session', id, x, principal),
      ).rejects.toMatchObject(refusal);

      // The same safeguards as for an institution.
      const { plan } = await service.preview(place, 'co_design_session', id, principal);
      const here = await evidence(id, null, mine);
      await expect(
        service.erase(place, 'co_design_session', id, plan, principal),
      ).rejects.toMatchObject({ response: { error: { code: 'PLAN_CHANGED' } } });
      const restricted = randomUUID();
      await db.knowledgeEntity.create({
        data: {
          ...mine,
          ...by,
          id: restricted,
          entityType: 'topic',
          canonicalLabel: 'Restricted',
          ontologyVersion: '1',
          communityRestrictionId: randomUUID(),
        },
      });
      await db.entityAlias.create({
        data: {
          id: randomUUID(),
          entityId: restricted,
          aliasText: 'What they call it',
          sourceEvidenceId: here,
          contributedById: admin.id,
        },
      });
      await expect(erase()).rejects.toMatchObject({
        response: { error: { code: 'COMMUNITY_RESTRICTED' } },
      });
      await db.entityAlias.deleteMany({ where: { sourceEvidenceId: here } });
      const key = await upload(id, mine);
      stuck.add(key);

      await erase();
      expect(await db.coDesignSession.count({ where: { id } })).toBe(0);
      const [event] = await db.auditEvent.findMany({ where: { subjectId: id } });
      expect(event).toMatchObject({
        action: 'co_design_session.erased',
        metadata: { workspaceId: own.id },
      });
      expect((await retention.view(place)).unfinished).toMatchObject([{ filesLeft: 1 }]);
      stuck.clear();
      await tryAgain((await erasureOf(id)).id);
      expect(files.has(key)).toBe(false);
      expect((await retention.view(place)).unfinished).toEqual([]);
    } finally {
      const inside = { organisationId: own.organisationId };
      const erasures = await db.erasure.findMany({ where: inside, select: { id: true } });
      const erasureId = { in: erasures.map(({ id }) => id) };
      await db.auditEvent.deleteMany({ where: { OR: [{ erasureId }, { subjectId: erasureId }] } });
      await db.erasure.deleteMany({ where: inside });
      await db.knowledgeEntity.deleteMany({ where: inside });
      await db.resource.deleteMany({ where: { workspaceId: own.id } });
      await db.coDesignSession.deleteMany({ where: inside });
      await db.roleAssignment.deleteMany({
        where: { OR: [inside, { workspaceId: own.id }] },
      });
      await db.workspaceMembership.deleteMany({ where: { workspaceId: own.id } });
      await db.organisationMembership.deleteMany({ where: inside });
      await db.workspace.deleteMany({ where: { id: own.id } });
      await db.subscription.deleteMany({ where: inside });
      await db.billingAccount.deleteMany({ where: inside });
      await db.organisation.deleteMany({ where: { id: own.organisationId } });
    }
  });

  it('happens once, however many people confirm it', async () => {
    const id = await session();
    const { plan } = await service.preview(workspaceId, 'co_design_session', id, principal);
    const results = await Promise.allSettled(
      [1, 2].map(() => service.erase(workspaceId, 'co_design_session', id, plan, principal)),
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await actionsOf(id)).toEqual(['co_design_session.erased']);
  });
});
