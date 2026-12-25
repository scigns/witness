/**
 * Real-PostgreSQL proof of what confirming a deletion erases, what it must
 * leave alone, and when it is refused.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import { type Actor } from '@witness/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Principal } from '../authz/authorization.port.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import type { StoragePort } from '../storage/storage.port.js';
import { ErasureService } from './erasure.service.js';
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
  const deletedFiles: string[] = [];
  let storageWorks = true;
  const storage = {
    delete: (key: string) => {
      if (!storageWorks) return Promise.reject(new Error('unreachable'));
      deletedFiles.push(key);
      return Promise.resolve();
    },
  } as unknown as StoragePort;
  const service = new ErasureService(db, storage);
  const retention = new RetentionService(db);

  const organisationId = randomUUID();
  const workspaceId = randomUUID();
  const elsewhere = randomUUID();
  const scope = { organisationId, workspaceId };
  const user = { id: randomUUID(), displayName: 'Admin Person' };
  const principal: Principal = {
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
    await db.organisation.create({ data: { id: organisationId, name: `Org ${organisationId}` } });
    for (const id of [workspaceId, elsewhere]) {
      await db.workspace.create({
        data: { id, organisationId, name: 'Program', status: 'active', retentionMonths: 12 },
      });
    }
    admin = await resolveActor(db, principal);
    by = { createdById: admin.id };
  });
  beforeEach(() => {
    secret = `secret-${randomUUID()}`;
    storageWorks = true;
    deletedFiles.length = 0;
  });

  afterAll(async () => {
    const inside = { organisationId };
    const actors = { id: { in: [admin.id, ...participantActors] } };
    await db.auditEvent.deleteMany({ where: { actorId: actors.id } });
    await db.outbox.deleteMany({ where: { event: inside } });
    await db.eventLogEntry.deleteMany({ where: inside });
    await db.knowledgeRelationship.deleteMany({ where: { workspaceId } });
    await db.knowledgeEntityAttribute.deleteMany({ where: { entity: { workspaceId } } });
    await db.knowledgeAssertion.deleteMany({ where: { workspaceId } });
    await db.knowledgeProvenanceChain.deleteMany({ where: { confirmedByActorId: admin.id } });
    await db.knowledgeCandidateAssertion.deleteMany({ where: { workspaceId } });
    await db.entityAlias.deleteMany({ where: { entity: { workspaceId } } });
    await db.knowledgeEntity.deleteMany({ where: { workspaceId } });
    await db.resource.deleteMany({ where: { workspace: inside } });
    await db.outcomeSupport.deleteMany({ where: inside });
    await db.coDesignSession.deleteMany({ where: inside });
    const records = await db.record.findMany({ where: { workspaceId } });
    await db.record.deleteMany({ where: { workspaceId } });
    await db.source.deleteMany({ where: { id: { in: records.map((row) => row.sourceId) } } });
    await db.workspace.deleteMany({ where: inside });
    await db.organisation.deleteMany({ where: { id: organisationId } });
    await db.user.deleteMany({ where: { id: user.id } });
    await db.actor.deleteMany({ where: actors });
    await db.$disconnect();
  });

  const session = async (fields: { closedAt?: Date | null; workspaceId?: string } = {}) => {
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
  const evidence = async (sessionId: string, sourceParticipantId: string | null = null) => {
    const id = randomUUID();
    await db.evidence.create({
      data: {
        ...scope,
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
  const said = (type: 'co_design_session' | 'report' | 'record', id: string, actor = admin) =>
    db.$transaction((tx) =>
      appendAuditEvent(
        tx,
        type,
        id,
        { action: 'report.revised', actor, metadata: { reason: secret } },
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
    await said('report', report, participant);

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

    const preview = await service.preview(workspaceId, 'co_design_session', id);
    expect(preview).toMatchObject({
      erased: { Evidence: 1, Transcript: 1, Resource: 2, Report: 1, KnowledgeAssertion: 2 },
      keptKnowledge: 1,
    });
    expect(deletedFiles).toEqual([]);

    await service.erase(workspaceId, 'co_design_session', id, principal);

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
    expect(kept.candidate?.sourceEvidenceIds).toEqual([there]);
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
        detailErasedAt: null,
        previousHash: events[0]?.hash,
      },
    ]);
    expect(events[0]?.detailErasedAt).not.toBeNull();
    expect(events[1]?.detailErasedAt).not.toBeNull();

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
    expect(payload['assertionIds']?.sort()).toEqual([gone, alsoGone].sort());
    expect(payload['entityIds']?.sort()).toEqual([water, onlyHere].sort());
    expect(payload['changedAssertionIds']).toEqual([shared]);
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
    await service.erase(workspaceId, 'record', first, principal);
    expect(await db.record.count({ where: { id: { in: [first, second] } } })).toBe(1);
    expect(await db.source.count({ where: { id: sourceId } })).toBe(1);

    await service.erase(workspaceId, 'record', second, principal);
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
      await expect(service.preview(place, 'co_design_session', id)).rejects.toMatchObject(refusal);
      await expect(service.erase(place, 'co_design_session', id, principal)).rejects.toMatchObject(
        refusal,
      );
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
    await expect(
      service.erase(workspaceId, 'co_design_session', id, principal),
    ).rejects.toMatchObject(refusal);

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
    await expect(
      service.erase(workspaceId, 'co_design_session', id, principal),
    ).rejects.toMatchObject(refusal);
    expect(await db.evidence.count({ where: { id: here } })).toBe(1);
  });

  it('erases nothing if the files cannot be deleted, and can then be tried again', async () => {
    const id = await session();
    const resourceId = randomUUID();
    await db.resource.create({
      data: {
        id: resourceId,
        workspaceId,
        sessionId: id,
        title: secret,
        resourceType: 'file',
        storageKey: `${organisationId}/resource/${resourceId}`,
        uploadedById: user.id,
      },
    });
    const erase = (using = service) => using.erase(workspaceId, 'co_design_session', id, principal);

    storageWorks = false;
    await expect(erase()).rejects.toThrow();
    await expect(erase(new ErasureService(db, null))).rejects.toMatchObject({ status: 503 });
    expect(await db.resource.count({ where: { id: resourceId } })).toBe(1);
    expect(await actionsOf(id)).toEqual([]);

    storageWorks = true;
    await erase();
    expect(await db.coDesignSession.count({ where: { id } })).toBe(0);
    expect(deletedFiles).toEqual([`${organisationId}/resource/${resourceId}`]);
  });

  it('happens once, however many people confirm it', async () => {
    const id = await session();
    const results = await Promise.allSettled(
      [1, 2].map(() => service.erase(workspaceId, 'co_design_session', id, principal)),
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await actionsOf(id)).toEqual(['co_design_session.erased']);
  });
});
