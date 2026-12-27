/**
 * Real-PostgreSQL proof of what a person's own export holds, and of what it
 * must never hold: anything of an institution's, or of anyone else's.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { createHash, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';

import type { Prisma } from '@prisma/client';
import {
  canonicalise,
  toActorId,
  type Actor,
  type AuditAction,
  type AuditSubjectType,
} from '@witness/domain';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ConsentPolicyService } from '../consent/consent-policy.service.js';
import { ExportsService } from '../exports/exports.service.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { KnowledgeCandidatesService } from '../knowledge/knowledge-candidates.service.js';
import type { StoragePort } from '../storage/storage.port.js';
import { PersonalExportService } from './personal-export.service.js';
import { PersonalWorkspacesService } from './personal-workspaces.service.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[personal-export.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[personal-export.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

type Json = Record<string, unknown>;

describe.skipIf(prisma === null)('personal data export (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const stored = new Map<string, Buffer>();
  const storage = {
    get: (key: string) => {
      const content = stored.get(key);
      return Promise.resolve(content === undefined ? null : { content, contentType: 'x/y' });
    },
  } as unknown as StoragePort;
  const service = new PersonalExportService(db, new ExportsService(db, storage));

  const person = (displayName: string) => {
    const id = randomUUID();
    return { id, displayName, email: `${id}@test.example` };
  };
  const owner = person('Owner');
  const colleague = person('Colleague Name');
  const employerId = randomUUID();
  const employerWorkspaceId = randomUUID();
  const sourceId = randomUUID();
  /** In everything the export must leave out. */
  const foreign = `foreign-${randomUUID()}`;
  const withheld = `withheld-${randomUUID()}`;
  const users = [owner, colleague];
  const containers: string[] = [];
  const participantSubjects: string[] = [];
  const historicalActors: string[] = [];

  const personal = async (userId: string) => {
    const container = await db.organisation.findUniqueOrThrow({
      where: { personalOwnerId: userId },
      include: { workspaces: true },
    });
    return { organisationId: container.id, workspaceId: container.workspaces[0]!.id };
  };
  const actorOf = (user: { id: string; displayName: string }) =>
    resolveActor(db, { subject: `user:${user.id}`, displayName: user.displayName, kind: 'human' });
  const record = async (workspaceId: string, title: string, by: typeof owner) => {
    const id = randomUUID();
    const actor = await actorOf(by);
    await db.record.create({
      data: {
        id,
        workspaceId,
        title,
        body: title,
        reviewState: 'draft',
        sourceId,
        capturedById: actor.id,
        capturedAt: new Date(),
      },
    });
    await db.$transaction((tx) =>
      appendAuditEvent(
        tx,
        'record',
        id,
        { action: 'record.created', actor, metadata: { title } },
        new Date(),
      ),
    );
    return id;
  };
  const download = async (user: typeof owner) => {
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (chunk: Buffer) => chunks.push(chunk));
    const ended = new Promise((resolve) => out.on('end', resolve));
    await service.write(user, () => out);
    await ended;
    const files = unzipSync(Buffer.concat(chunks));
    const read = <T = Json[]>(path: string) =>
      JSON.parse(Buffer.from(files[path] ?? []).toString('utf8')) as T;
    const raw = Object.entries(files)
      .map(([path, content]) => `${path}\n${Buffer.from(content).toString('utf8')}`)
      .join('\n');
    return { files, read, raw };
  };

  const session = async () => {
    const id = randomUUID();
    await db.coDesignSession.create({
      data: {
        ...(await personal(owner.id)),
        id,
        title: 'Listening session',
        purpose: 'Listening',
        sessionType: 'interview',
        deliveryMode: 'in_person',
        status: 'open',
        participantVisibility: 'visible',
        primaryFacilitatorId: owner.id,
      },
    });
    return id;
  };
  /** Every use a participant is asked about that an export depends on. */
  const everyUse = [
    'participation',
    'internal_use',
    'attributed_quotation',
    'audio_recording',
    'evidence_submission',
    'transcription',
    'ai_processing',
    'knowledge_graph_inclusion',
  ];
  const participant = async (
    sessionId: string,
    allows: readonly string[],
    details: Partial<Prisma.SessionParticipantUncheckedCreateInput> = {},
    consent: Partial<Prisma.ParticipantConsentRecordUncheckedCreateInput> = {},
  ) => {
    const mine = await personal(owner.id);
    const id = randomUUID();
    await db.sessionParticipant.create({
      data: {
        ...mine,
        id,
        sessionId,
        displayName: 'Named participant',
        participantType: 'community_member',
        participationMode: 'in_person',
        identityMode: 'named',
        identityVisibility: 'visible_to_all_participants',
        invitationStatus: 'accepted',
        attendanceStatus: 'present',
        ...details,
      },
    });
    const templateId = randomUUID();
    await db.consentTemplate.create({
      data: {
        ...mine,
        id: templateId,
        familyId: templateId,
        name: 'Consent',
        purpose: 'Asking',
        version: 1,
        status: 'active',
        plainLanguageSummary: 'What we ask',
        categories: everyUse.map((category) => ({ category, required: false })),
      },
    });
    await db.participantConsentRecord.create({
      data: {
        ...mine,
        id: randomUUID(),
        sessionId,
        participantId: id,
        consentTemplateId: templateId,
        templateVersion: 1,
        categoryDecisions: everyUse.map((category) => ({
          category,
          granted: allows.includes(category),
        })),
        captureMethod: 'verbal',
        capturedAt: new Date(),
        ...consent,
      },
    });
    return id;
  };
  const evidence = async (
    sessionId: string,
    sourceParticipantId: string | null,
    details: Partial<Prisma.EvidenceUncheckedCreateInput> = {},
  ) => {
    const id = randomUUID();
    await db.evidence.create({
      data: {
        ...(await personal(owner.id)),
        id,
        sessionId,
        evidenceType: 'statement',
        title: 'Statement',
        content: 'What was said',
        capturedAt: new Date(),
        sourceParticipantId,
        attributionMode: 'attributed',
        identityVisibility: 'visible_to_all_participants',
        ...details,
      },
    });
    return id;
  };
  /** A recording of it, with a transcript. */
  const recording = async (evidenceId: string, spoken: string) => {
    const attachmentId = randomUUID();
    await db.evidenceAttachment.create({
      data: {
        id: attachmentId,
        evidenceId,
        kind: 'audio',
        originalFilename: `${spoken}.webm`,
        contentType: 'audio/webm',
        sizeBytes: Buffer.byteLength(spoken),
        checksumSha256: sha256(spoken),
        content: Buffer.from(spoken),
      },
    });
    const transcriptId = randomUUID();
    await db.transcript.create({
      data: { id: transcriptId, evidenceId, attachmentId, status: 'ready', generatedText: spoken },
    });
    return { attachmentId, transcriptId };
  };
  const audit = (
    subjectType: AuditSubjectType,
    subjectId: string,
    action: AuditAction,
    actor: Actor,
    metadata: Record<string, string> = {},
  ) =>
    db.$transaction((tx) =>
      appendAuditEvent(tx, subjectType, subjectId, { action, actor, metadata }, new Date()),
    );
  /** Everything that can be drawn from a piece of evidence, however far removed. */
  const drawFrom = async (sessionId: string, evidenceId: string, secret: string) => {
    const mine = await personal(owner.id);
    const { transcriptId } = await recording(evidenceId, secret);
    const me = await actorOf(owner);
    await audit('evidence', evidenceId, 'evidence.captured', me, { title: secret });

    await db.sessionSummary.create({
      data: {
        id: randomUUID(),
        sessionId,
        status: 'ready',
        sourceEvidenceIds: [evidenceId],
        generatedText: secret,
      },
    });
    const report = { ...mine, sessionId, createdById: me.id };
    await db.report.create({
      data: {
        ...report,
        id: randomUUID(),
        title: secret,
        facilitatorSynthesis: secret,
        sources: {
          create: {
            ...mine,
            id: randomUUID(),
            sessionId,
            sourceType: 'transcript',
            sourceId: transcriptId,
            sourceVersion: 1,
            sourceStatus: 'ready',
            includedById: me.id,
            includedAt: new Date(),
          },
        },
      },
    });
    await db.knowledgeCandidateAssertion.create({
      data: {
        ...mine,
        id: randomUUID(),
        assertionType: 'claim',
        payload: { text: secret },
        sourceEvidenceIds: [evidenceId],
        extractionMethod: 'human',
        proposedById: me.id,
      },
    });
    const entityId = randomUUID();
    await db.knowledgeEntity.create({
      data: {
        ...mine,
        id: entityId,
        entityType: 'topic',
        canonicalLabel: `Topic of ${evidenceId.slice(0, 8)}`,
        ontologyVersion: '1',
        createdById: me.id,
        aliases: {
          create: {
            id: randomUUID(),
            aliasText: secret,
            sourceEvidenceId: evidenceId,
            contributedById: me.id,
          },
        },
      },
    });
    // An item that stays, whose history mentions what does not.
    await audit('knowledge_entity', entityId, 'knowledge_entity.created', me, {
      from: `x,${evidenceId}`,
      note: secret,
    });
  };
  /** Nothing of it is exported, and the manifest counts each kind without naming any. */
  const expectLeftOut = async (evidenceId: string, secret: string) => {
    const copy = await download(owner);
    expect(copy.raw).not.toContain(secret);
    expect(copy.raw).not.toContain(evidenceId);
    expect(copy.read('workspace/knowledge-entity.json')).toContainEqual(
      expect.objectContaining({
        canonicalLabel: `Topic of ${evidenceId.slice(0, 8)}`,
        aliases: [],
      }),
    );
    const { withheld: counts } = copy.read<{ withheld: Record<string, number> }>('manifest.json');
    for (const model of [
      'Evidence',
      'EvidenceAttachment',
      'Transcript',
      'SessionSummary',
      'Report',
      'ReportSource',
      'KnowledgeCandidateAssertion',
      'EntityAlias',
    ]) {
      expect(counts[model], model).toBeGreaterThan(0);
    }
    return copy;
  };

  beforeAll(async () => {
    await db.source.create({
      data: { id: sourceId, kind: 'meeting', label: 'Where it came from', occurredAt: new Date() },
    });
    for (const user of users) {
      await db.user.create({ data: { ...user, accountState: 'active' } });
      await new PersonalWorkspacesService(db).ensure(user);
      containers.push((await personal(user.id)).organisationId);
    }
    await db.organisation.create({ data: { id: employerId, name: `Employer ${employerId}` } });
    await db.workspace.create({
      data: {
        id: employerWorkspaceId,
        organisationId: employerId,
        name: 'Employer workspace',
        status: 'active',
      },
    });
    await db.organisationMembership.create({
      data: {
        id: randomUUID(),
        organisationId: employerId,
        userId: owner.id,
        state: 'revoked',
      },
    });
    await db.workspaceMembership.create({
      data: {
        id: randomUUID(),
        workspaceId: employerWorkspaceId,
        userId: owner.id,
        state: 'active',
      },
    });
    await db.workspaceProfile.create({
      data: {
        id: randomUUID(),
        workspaceId: employerWorkspaceId,
        userId: owner.id,
        title: 'My own title',
      },
    });
    await db.workspaceProfile.create({
      data: {
        id: randomUUID(),
        workspaceId: employerWorkspaceId,
        userId: colleague.id,
        title: foreign,
      },
    });
  });

  afterAll(async () => {
    const organisations = { in: [employerId, ...containers] };
    const userId = { in: users.map((user) => user.id) };
    const subject = {
      in: [...users.map((user) => `user:${user.id}`), ...participantSubjects],
    };
    const actors = { OR: [{ subject }, { id: { in: historicalActors } }] };
    await db.auditEvent.deleteMany({ where: { actor: actors } });
    await db.record.deleteMany({ where: { sourceId } });
    await db.source.deleteMany({ where: { id: sourceId } });
    const inside = { where: { organisationId: organisations } };
    await db.knowledgeEntityAttribute.deleteMany({
      where: { entity: { organisationId: organisations } },
    });
    await db.knowledgeAssertion.deleteMany(inside);
    await db.knowledgeProvenanceChain.deleteMany({ where: { confirmedBy: { subject } } });
    await db.knowledgeReviewDecision.deleteMany({ where: { candidate: inside.where } });
    await db.knowledgeCandidateAssertion.deleteMany(inside);
    await db.entityAlias.deleteMany({ where: { entity: { organisationId: organisations } } });
    await db.knowledgeEntity.deleteMany(inside);
    await db.coDesignSession.deleteMany(inside);
    await db.consentTemplate.deleteMany(inside);
    await db.resource.deleteMany({ where: { workspace: { organisationId: organisations } } });
    await db.workspaceProfile.deleteMany({ where: { userId } });
    await db.roleAssignment.deleteMany({ where: { userId } });
    await db.workspaceMembership.deleteMany({ where: { userId } });
    await db.organisationMembership.deleteMany({ where: { userId } });
    await db.subscription.deleteMany({ where: { organisationId: organisations } });
    await db.billingAccount.deleteMany({ where: { organisationId: organisations } });
    await db.workspace.deleteMany({ where: { organisationId: organisations } });
    await db.organisation.deleteMany({ where: { id: organisations } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.actor.deleteMany({ where: actors });
    await db.$disconnect();
  });

  it('holds the person’s own content with its origin and history, and nobody else’s', async () => {
    const mine = await personal(owner.id);
    const theirs = await personal(colleague.id);
    const recordId = await record(mine.workspaceId, 'My own words', owner);
    await record(theirs.workspaceId, foreign, colleague);
    // Written by the owner, for the employer: the employer's.
    await record(employerWorkspaceId, foreign, owner);

    const { files, read, raw } = await download(owner);

    expect(read('workspace/record.json')).toMatchObject([
      { id: recordId, title: 'My own words', source: { label: 'Where it came from' } },
    ]);
    const history = read('workspace/history.json');
    const event = await db.auditEvent.findFirstOrThrow({ where: { subjectId: recordId } });
    expect(history).toContainEqual(
      expect.objectContaining({
        action: 'record.created',
        subjectId: recordId,
        hash: event.hash,
        actor: expect.objectContaining({ displayName: 'Owner' }) as unknown,
      }),
    );
    expect(history.map((entry) => entry['action'])).toContain('workspace.created');

    const account = read<Record<string, Json[]>>('account.json');
    expect(account['account']).toMatchObject({ id: owner.id, email: owner.email });
    expect(account['organisations']).toMatchObject([{ state: 'revoked' }]);
    expect(account['workspaces']).toMatchObject([{ workspace: 'Employer workspace' }]);
    expect(account['profiles']).toMatchObject([{ title: 'My own title' }]);
    expect(read('account-history.json').at(-1)).toMatchObject({ action: 'user.data_exported' });

    expect(read<Json>('manifest.json')['notIncluded']).toContain('deleted_items');

    expect(raw).not.toContain(foreign);
    expect(raw).not.toContain(colleague.id);
    expect(raw).not.toContain(theirs.workspaceId);

    const manifest = read<{ files: { path: string; sha256: string }[] }>('manifest.json');
    expect(manifest.files.map((file) => file.path).sort()).toEqual(
      Object.keys(files)
        .filter((path) => path !== 'manifest.json')
        .sort(),
    );
    for (const { path, sha256 } of manifest.files) {
      expect(createHash('sha256').update(files[path]!).digest('hex')).toBe(sha256);
    }
  });

  it('withholds what other people were promised, and every credential', async () => {
    const sessionId = await session();
    const participantId = await participant(sessionId, everyUse, {
      displayName: withheld,
      preferredName: withheld,
      affiliation: withheld,
      accessibilityRequirements: withheld,
      facilitatorNotes: withheld,
      identityVisibility: 'facilitators_only',
    });
    await db.participantCaptureToken.create({
      data: { id: randomUUID(), participantId, tokenHash: withheld, expiresAt: new Date() },
    });

    const { read, raw } = await download(owner);

    expect(read('workspace/session-participant.json')).toContainEqual(
      expect.objectContaining({
        id: participantId,
        displayName: 'Restricted participant',
        accessibilityRequirements: null,
      }),
    );
    expect(raw).not.toContain(withheld);
  });

  it.each([
    ['named', 'visible_to_all_participants', true],
    ['named', 'facilitators_only', false],
    ['pseudonymous', 'visible_to_all_participants', false],
    ['pseudonymous', 'facilitators_only', false],
    ['anonymous', 'visible_to_all_participants', false],
    ['anonymous', 'facilitators_only', false],
  ])('shows the account of a %s, %s participant: %s', async (mode, visibility, shown) => {
    const other = person(`Other ${randomUUID()}`);
    users.push(other);
    await db.user.create({ data: { ...other, accountState: 'active' } });
    const other_ = await actorOf(other);
    const sessionId = await session();
    const participantId = await participant(sessionId, everyUse, {
      displayName: 'Called this',
      identityMode: mode,
      identityVisibility: visibility,
      // The database refuses a link for an anonymous participant.
      linkedUserId: mode === 'anonymous' ? null : other.id,
    });
    await audit(
      'session_participant',
      participantId,
      'session_participant.linked_user_changed',
      other_,
      { from: '', to: other.id },
    );
    // What they did themselves, signed in, must not give them away either.
    const decisionId = randomUUID();
    await db.decision.create({
      data: {
        ...(await personal(owner.id)),
        id: decisionId,
        sessionId,
        title: 'Decision',
        statement: 'Decided',
        proposedAt: new Date(),
        status: 'proposed',
        proposedById: other_.id,
      },
    });

    const { read, raw } = await download(owner);

    const row = read('workspace/session-participant.json').find((r) => r['id'] === participantId)!;
    expect(row['displayName']).toBe(
      visibility === 'facilitators_only' ? 'Restricted participant' : 'Called this',
    );
    expect(row['linkedUserId'] ?? null).toBe(shown ? other.id : null);
    expect(read('workspace/history.json')).toContainEqual(
      expect.objectContaining({
        subjectId: participantId,
        metadata: {},
        redacted: true,
        actor: { kind: 'human', displayName: 'Another person' },
      }),
    );
    expect(read('workspace/decision.json')).toContainEqual(
      expect.objectContaining({ id: decisionId, proposedById: null }),
    );
    expect(raw).not.toContain(other_.id);
    expect(raw).not.toContain(other.displayName);
    if (!shown) expect(raw).not.toContain(other.id);
  });

  it('says who gave evidence only where they agreed to that', async () => {
    const sessionId = await session();
    const agreed = await participant(sessionId, everyUse);
    const notQuoted = await participant(
      sessionId,
      everyUse.filter((use) => use !== 'attributed_quotation'),
    );
    const restricted = await participant(sessionId, everyUse, {
      identityVisibility: 'facilitators_only',
    });
    const attributed = await evidence(sessionId, agreed);
    const hidden = {
      anonymous: await evidence(sessionId, agreed, {
        attributionMode: 'anonymous',
        withdrawalReason: withheld,
        consentBasis: [withheld],
      }),
      'restricted evidence': await evidence(sessionId, agreed, {
        identityVisibility: 'facilitators_only',
      }),
      'no longer agrees to be named': await evidence(sessionId, notQuoted),
      'restricted participant': await evidence(sessionId, restricted),
    };
    const subject = `participant_capture:${agreed}`;
    const actor = await resolveActor(db, { subject, displayName: 'Named', kind: 'human' });
    participantSubjects.push(subject);
    for (const action of ['evidence.captured', 'evidence.withdrawn'] as const) {
      await audit('evidence', hidden.anonymous, action, actor, {
        sourceParticipantId: agreed,
        ...(action === 'evidence.withdrawn' ? { reason: withheld } : {}),
      });
    }

    const { read, raw } = await download(owner);

    const rows = new Map(read('workspace/evidence.json').map((row) => [row['id'], row]));
    expect(rows.get(attributed)).toMatchObject({ sourceParticipantId: agreed });
    for (const [why, id] of Object.entries(hidden)) {
      expect(rows.get(id), why).toMatchObject({ content: 'What was said' });
      expect(rows.get(id), why).not.toHaveProperty('sourceParticipantId');
    }
    const events = read('workspace/history.json').filter(
      (e) => e['subjectId'] === hidden.anonymous,
    );
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event).toMatchObject({
        actor: { kind: 'human', displayName: 'A participant' },
        redacted: true,
      });
    }
    expect(JSON.stringify(events)).not.toContain(agreed);
    expect(raw).not.toContain(actor.id);
    expect(raw).not.toContain(withheld);
  });

  it.each<
    [
      string,
      readonly string[],
      Partial<Prisma.SessionParticipantUncheckedCreateInput>,
      Partial<Prisma.ParticipantConsentRecordUncheckedCreateInput>,
    ]
  >([
    ['withdrew consent', everyUse, {}, { withdrawnAt: new Date() }],
    ['withdrew from the session', everyUse, { withdrawnAt: new Date() }, {}],
    ['let consent expire', everyUse, {}, { expiresAt: new Date(Date.now() - 1000) }],
    ['refused internal use', everyUse.filter((use) => use !== 'internal_use'), {}, {}],
    ['refused to participate', everyUse.filter((use) => use !== 'participation'), {}, {}],
  ])('leaves out everything from a participant who %s', async (_why, allows, details, consent) => {
    const secret = `secret-${randomUUID()}`;
    const sessionId = await session();
    const participantId = await participant(
      sessionId,
      allows,
      { displayName: secret, ...details },
      consent,
    );
    const evidenceId = await evidence(sessionId, participantId, { title: secret, content: secret });
    await drawFrom(sessionId, evidenceId, secret);

    const { read } = await expectLeftOut(evidenceId, secret);

    expect(read('workspace/session-participant.json')).toContainEqual(
      expect.objectContaining({ id: participantId, displayName: 'Restricted participant' }),
    );
  });

  it('leaves out evidence that was itself withdrawn, though its participant still consents', async () => {
    const secret = `secret-${randomUUID()}`;
    const sessionId = await session();
    const participantId = await participant(sessionId, everyUse);
    const withdrawn = await evidence(sessionId, participantId, {
      content: secret,
      reviewStatus: 'withdrawn',
      withdrawnAt: new Date(),
    });
    await drawFrom(sessionId, withdrawn, secret);
    const kept = await evidence(sessionId, participantId);
    // Evidence nobody is recorded as giving can be withdrawn too.
    const observation = await evidence(sessionId, null, {
      attributionMode: 'facilitator_observation',
      content: secret,
      withdrawnAt: new Date(),
    });

    const { read, raw } = await expectLeftOut(withdrawn, secret);

    expect(raw).not.toContain(observation);
    expect(read('workspace/evidence.json')).toContainEqual(
      expect.objectContaining({ id: kept, sourceParticipantId: participantId }),
    );
    expect(read('workspace/session-participant.json')).toContainEqual(
      expect.objectContaining({ id: participantId, displayName: 'Named participant' }),
    );
  });

  it.each([
    ['its capture', 'evidence.captured', (from: string) => ({ sourceParticipantId: from })],
    ['a correction', 'evidence.corrected', () => ({ changedFields: 'title,sourceParticipantId' })],
  ] as const)(
    'leaves out evidence that lost its participant, by %s, and keeps what never had one',
    async (_where, action, metadata) => {
      const secret = `secret-${randomUUID()}`;
      const sessionId = await session();
      const participantId = await participant(sessionId, everyUse);
      const lost = await evidence(sessionId, participantId, { content: secret });
      await drawFrom(sessionId, lost, secret);
      const me = await actorOf(owner);
      await audit('evidence', lost, action, me, metadata(participantId));
      await db.evidence.update({
        where: { id: lost },
        data: { sourceParticipantId: null, attributionMode: 'unattributed' },
      });
      const sourceless: string[] = [];
      for (const attributionMode of [
        'facilitator_observation',
        'institutional_source',
        'unattributed',
      ]) {
        const id = await evidence(sessionId, null, { attributionMode });
        await audit('evidence', id, 'evidence.captured', me, { sourceParticipantId: '' });
        await audit('evidence', id, 'evidence.corrected', me, { changedFields: 'title' });
        sourceless.push(id);
      }

      const { read } = await expectLeftOut(lost, secret);

      expect(read('workspace/evidence.json').map((row) => row['id'])).toEqual(
        expect.arrayContaining(sourceless),
      );
    },
  );

  it('leaves out only the uses a participant did not agree to', async () => {
    const mine = await personal(owner.id);
    const me = await actorOf(owner);
    const spoken = (use: string) => `${use}-${sourceId}`;
    const without = async (use: string) => {
      const sessionId = await session();
      const from = await participant(
        sessionId,
        everyUse.filter((other) => other !== use),
      );
      const evidenceId = await evidence(sessionId, from, { content: `kept-${use}` });
      const { attachmentId } = await recording(evidenceId, spoken(use));
      await db.sessionSummary.create({
        data: {
          id: randomUUID(),
          sessionId,
          status: 'ready',
          sourceEvidenceIds: [evidenceId],
          generatedText: `summary-${use}`,
        },
      });
      for (const extractionMethod of ['human', 'ai_model']) {
        await db.knowledgeCandidateAssertion.create({
          data: {
            ...mine,
            id: randomUUID(),
            assertionType: 'claim',
            payload: { text: `${extractionMethod}-${use}` },
            sourceEvidenceIds: [evidenceId],
            extractionMethod,
            ...(extractionMethod === 'ai_model'
              ? { extractionModel: 'm', extractionModelVersion: '1', promptVersion: '1' }
              : {}),
            proposedById: me.id,
          },
        });
      }
      return { evidenceId, attachmentId };
    };
    const cases = {
      audio_recording: await without('audio_recording'),
      transcription: await without('transcription'),
      ai_processing: await without('ai_processing'),
      knowledge_graph_inclusion: await without('knowledge_graph_inclusion'),
      // Neither needed for a copy of one's own, nor implied by it.
      publication: await without('publication'),
    };

    const { files, read, raw } = await download(owner);

    const rows = new Map(read('workspace/evidence.json').map((row) => [row['id'], row]));
    const holds = Object.entries(cases).map(([use, { evidenceId, attachmentId }]) => {
      const row = rows.get(evidenceId)!;
      expect(row['content']).toBe(`kept-${use}`);
      const held = {
        recording: row['attachment'] !== null,
        transcript: row['transcript'] !== null,
        summary: raw.includes(`summary-${use}`),
        byAi: raw.includes(`ai_model-${use}`),
        byPerson: raw.includes(`human-${use}`),
      };
      expect(Object.keys(files).some((path) => path.includes(attachmentId))).toBe(held.recording);
      expect(raw.includes(spoken(use))).toBe(held.recording || held.transcript);
      return [use, Object.entries(held).flatMap(([what, is]) => (is ? [what] : []))];
    });
    expect(Object.fromEntries(holds)).toEqual({
      audio_recording: ['summary', 'byAi', 'byPerson'],
      transcription: ['recording', 'summary', 'byAi', 'byPerson'],
      ai_processing: ['recording', 'transcript', 'byPerson'],
      knowledge_graph_inclusion: ['recording', 'transcript', 'summary'],
      publication: ['recording', 'transcript', 'summary', 'byAi', 'byPerson'],
    });
  });

  it('neither names nor identifies an actor from before accounts were identified', async () => {
    const sessionId = await session();
    const from = await participant(sessionId, everyUse, { identityMode: 'pseudonymous' });
    const evidenceId = await evidence(sessionId, from, { attributionMode: 'anonymous' });
    // Perhaps the participant. Only its name says so, and nothing proves it.
    const historical = await db.actor.create({
      data: { id: randomUUID(), kind: 'human', displayName: withheld, subject: null },
    });
    historicalActors.push(historical.id);
    const actor = { id: toActorId(historical.id), kind: 'human', displayName: withheld } as const;
    await audit('session_participant', from, 'session_participant.added', actor);
    await audit('evidence', evidenceId, 'evidence.captured', actor);

    const { read, raw } = await download(owner);

    expect(raw).not.toContain(withheld);
    expect(raw).not.toContain(historical.id);
    const events = read('workspace/history.json').filter((event) =>
      [from, evidenceId].includes(event['subjectId'] as string),
    );
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event).toMatchObject({
        actor: { kind: 'human', displayName: 'Another person' },
        redacted: true,
      });
    }
  });

  it.each(['community restriction', 'community tag', 'sensitivity'])(
    'leaves out knowledge under a %s, with the evidence it was drawn from',
    async (kind) => {
      const mine = await personal(owner.id);
      const me = await actorOf(owner);
      const secret = `secret-${randomUUID()}`;
      const sessionId = await session();
      const from = await participant(sessionId, everyUse);
      const knowledge = async (text: string, restricted: boolean) => {
        const evidenceId = await evidence(sessionId, from, { content: text });
        const entityId = randomUUID();
        await db.knowledgeEntity.create({
          data: {
            ...mine,
            id: entityId,
            entityType: 'topic',
            canonicalLabel: text,
            ontologyVersion: '1',
            createdById: me.id,
            communityRestrictionId:
              restricted && kind === 'community restriction' ? randomUUID() : null,
          },
        });
        const drawn = { sourceEvidenceIds: [evidenceId], extractionMethod: 'human' };
        const candidateId = randomUUID();
        await db.knowledgeCandidateAssertion.create({
          data: {
            ...mine,
            ...drawn,
            id: candidateId,
            assertionType: 'attribute',
            // Names the entity in words only: nothing here refers to it.
            payload: { text },
            proposedById: me.id,
          },
        });
        const assertionId = randomUUID();
        await db.knowledgeAssertion.create({
          data: {
            organisation: { connect: { id: mine.organisationId } },
            workspace: { connect: { id: mine.workspaceId } },
            candidate: { connect: { id: candidateId } },
            createdBy: { connect: { id: me.id } },
            id: assertionId,
            assertionType: 'attribute',
            confidence: 1,
            validFrom: new Date(),
            perspectiveTags: restricted && kind === 'community tag' ? ['community_restricted'] : [],
            sensitivityClass: restricted && kind === 'sensitivity' ? 'restricted' : 'internal',
            provenanceChain: {
              create: {
                ...drawn,
                id: randomUUID(),
                candidateId,
                consentBasis: [],
                confirmedByActorId: me.id,
                confirmedAt: new Date(),
              },
            },
          },
        });
        await db.knowledgeEntityAttribute.create({
          data: {
            id: randomUUID(),
            entityId,
            attributeKey: 'note',
            attributeValue: kind === 'community restriction' || !restricted ? text : secret,
            assertionId,
            validFrom: new Date(),
            createdById: me.id,
          },
        });
        // Tied to the entity by nothing but the name that came from it.
        const namedIn = await evidence(sessionId, from, { content: text });
        await db.entityAlias.create({
          data: {
            id: randomUUID(),
            entityId,
            aliasText: text,
            sourceEvidenceId: namedIn,
            contributedById: me.id,
          },
        });
        return { evidenceId, assertionId, entityId, namedIn };
      };
      const open = await knowledge('Known openly', false);
      const closed = await knowledge(kind === 'community restriction' ? secret : 'Label', true);
      await db.evidence.update({ where: { id: closed.evidenceId }, data: { content: secret } });
      await db.knowledgeCandidateAssertion.updateMany({
        where: { sourceEvidenceIds: { has: closed.evidenceId } },
        data: { payload: { text: secret } },
      });

      const { read, raw } = await download(owner);

      expect(raw).not.toContain(secret);
      expect(raw).not.toContain(closed.evidenceId);
      expect(raw).not.toContain(closed.assertionId);
      // A community withholds the entity itself. The other two withhold one statement about it.
      if (kind === 'community restriction') expect(raw).not.toContain(closed.namedIn);
      else expect(raw).toContain(closed.namedIn);
      expect(read('workspace/evidence.json').map((row) => row['id'])).toEqual(
        expect.arrayContaining([open.evidenceId, open.namedIn]),
      );
      expect(read('workspace/knowledge-assertion.json').map((row) => row['id'])).toContain(
        open.assertionId,
      );
    },
  );

  it('leaves out a proposal that lost evidence to a deletion, even once it is rejected', async () => {
    const [waiting, rejected, intact] = ['waiting', 'rejected', 'intact'].map(
      (what) => `${what}-${randomUUID()}`,
    ) as [string, string, string];
    const mine = await personal(owner.id);
    const sessionId = await session();
    const from = await evidence(sessionId, await participant(sessionId, everyUse));
    for (const text of [waiting, rejected, intact]) {
      const id = randomUUID();
      await db.knowledgeCandidateAssertion.create({
        data: {
          ...mine,
          id,
          assertionType: 'claim',
          payload: { text },
          sourceEvidenceIds: [from],
          extractionMethod: 'human',
          proposedById: (await actorOf(owner)).id,
          evidenceErasedAt: text === intact ? null : new Date(),
        },
      });
      if (text !== rejected) continue;
      await new KnowledgeCandidatesService(db, new ConsentPolicyService(db)).review(
        mine.organisationId,
        mine.workspaceId,
        id,
        { decision: 'rejected', rationale: rejected, reviewStartedAt: new Date().toISOString() },
        { subject: `user:${owner.id}`, displayName: owner.displayName, kind: 'human', roles: [] },
      );
    }

    const { read, raw } = await download(owner);

    expect(raw).not.toContain(waiting);
    expect(raw).not.toContain(rejected);
    expect(JSON.stringify(read('workspace/knowledge-candidate-assertion.json'))).toContain(intact);
    expect(raw).toContain(from);
  });

  it('exports history only for items of the workspace, and says which hashes can be checked', async () => {
    const mine = await personal(owner.id);
    const me = await actorOf(owner);
    const elsewhere = randomUUID();
    await audit('record', elsewhere, 'record.created', me, { title: foreign });
    const them = await actorOf(colleague);
    const sessionId = await session();
    const from = await participant(sessionId, everyUse);
    const evidenceId = await evidence(sessionId, from, { attributionMode: 'anonymous' });
    await audit('evidence', evidenceId, 'evidence.captured', me, { sourceParticipantId: from });
    // The same id as another kind of item, and ids that only look like references.
    await audit('record', evidenceId, 'record.created', me, { title: foreign });
    await db.knowledgeCandidateAssertion.create({
      data: {
        ...mine,
        id: randomUUID(),
        assertionType: 'claim',
        payload: { id: elsewhere, createdById: them.id, nested: [{ id: elsewhere }] },
        sourceEvidenceIds: [evidenceId],
        extractionMethod: 'human',
        proposedById: me.id,
      },
    });

    const { read, raw } = await download(owner);

    const history =
      read<(Json & { redacted: boolean; actor: Actor; metadata: Record<string, string> })[]>(
        'workspace/history.json',
      );
    expect(history.map((event) => event['subjectId'])).not.toContain(elsewhere);
    expect(raw).not.toContain(foreign);
    expect(read('workspace/people.json').map((actor) => actor['id'])).not.toContain(them.id);

    expect(history.some((event) => !event.redacted)).toBe(true);
    for (const event of history) {
      if (event.redacted) {
        // With its id, the hash would confirm a guess at what was removed.
        expect(event).not.toHaveProperty('id');
        continue;
      }
      const recomputed = sha256(
        canonicalise({
          ...(event as unknown as Parameters<typeof canonicalise>[0]),
          actorId: event.actor.id,
          occurredAt: new Date(event['occurredAt'] as string),
        }),
      );
      expect(recomputed).toBe(event['hash']);
    }
    const redacted = history.find((event) => event['subjectId'] === evidenceId)!;
    expect(redacted).toMatchObject({ redacted: true, metadata: {} });
    const stored = await db.auditEvent.findFirstOrThrow({
      where: { subjectType: 'evidence', subjectId: evidenceId },
    });
    expect(redacted['hash']).toBe(stored.hash);
    expect(stored.metadata).toEqual({ sourceParticipantId: from });
    expect(read<Json>('manifest.json')).toMatchObject({
      checksumsCover: 'files_in_this_archive',
      auditHashesCover: 'original_records',
    });
  });

  it('includes uploads wherever they are kept, and says when one cannot be read', async () => {
    const mine = await personal(owner.id);
    const upload = async (filename: string, where: { content?: Buffer; storageKey?: string }) => {
      const id = randomUUID();
      const storageKey =
        where.storageKey === undefined ? null : `${mine.organisationId}/resource/${id}`;
      if (storageKey !== null && where.storageKey === 'kept') {
        stored.set(storageKey, Buffer.from('from storage'));
      } else if (storageKey !== null && where.storageKey === 'altered') {
        // As long as what was stored.
        stored.set(storageKey, Buffer.from('FROM storage'));
      }
      await db.resource.create({
        data: {
          id,
          workspaceId: mine.workspaceId,
          title: filename,
          resourceType: 'file',
          originalFilename: filename,
          contentType: 'text/plain',
          sizeBytes: (where.content ?? Buffer.from('from storage')).length,
          checksumSha256: sha256((where.content ?? 'from storage').toString()),
          content: where.content ?? null,
          storageKey,
          uploadedById: owner.id,
        },
      });
      return id;
    };
    const inDatabase = await upload('../../Tālofa.txt', { content: Buffer.from('from database') });
    const inStorage = await upload('b.txt', { storageKey: 'kept' });
    const lost = await upload('c.txt', { storageKey: 'lost' });
    const altered = await upload('d.txt', { storageKey: 'altered' });

    const { files, read, raw } = await download(owner);

    const names = Object.keys(files).filter((path) => path.startsWith('workspace/files/'));
    expect(names.every((path) => !path.split('/').includes('..'))).toBe(true);
    const text = (id: string) =>
      Buffer.from(files[names.find((path) => path.includes(id)) ?? ''] ?? []).toString('utf8');
    expect(text(inDatabase)).toBe('from database');
    expect(text(inStorage)).toBe('from storage');
    const { unreadable } = read<{ unreadable: Json[] }>('manifest.json');
    expect(unreadable).toHaveLength(2);
    expect(unreadable).toEqual(
      expect.arrayContaining([
        { path: `workspace/files/${lost}/c.txt` },
        { path: `workspace/files/${altered}/d.txt` },
      ]),
    );
    expect(raw).not.toContain('FROM storage');
    expect(raw).not.toContain(`${mine.organisationId}/resource/`);
  });

  it('refuses a second copy while one is being made, and allows the next', async () => {
    const [first, second] = await Promise.allSettled([download(owner), download(owner)]);
    expect([first.status, second.status].sort()).toEqual(['fulfilled', 'rejected']);
    await expect(download(owner)).resolves.toBeDefined();
  });

  it('breaks off rather than passing a partial copy for a whole one', async () => {
    const out = new PassThrough({ highWaterMark: 1 });
    out.on('error', () => undefined);
    const writing = service.write(owner, () => out);
    setTimeout(() => out.destroy(), 200);
    await writing;
    expect(out.destroyed).toBe(true);
    expect(out.writableFinished).toBe(false);
    await expect(download(owner)).resolves.toBeDefined();
  });
});
