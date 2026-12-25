/**
 * Real-PostgreSQL proof of what an institution's export holds, and of what it
 * leaves out: other institutions, personal workspaces, workspaces its
 * administrator is barred from, and words nobody may use any longer.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';
import { PassThrough, type Writable } from 'node:stream';

import {
  excludeReportSource,
  removeEvidenceLink,
  removeOutcomeSupport,
  removeResource,
  removeRoleAssignment,
  toActorId,
  type AuditAction,
  type AuditSubjectType,
  type PendingAuditEvent,
} from '@witness/domain';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Principal } from '../authz/authorization.port.js';
import { PolicyEnforcementService } from '../authz/policy-enforcement.service.js';
import { PolicyEngineService } from '../authz/policy-engine.service.js';
import { RoleResolutionService } from '../authz/role-resolution.service.js';
import { ConsentPolicyService } from '../consent/consent-policy.service.js';
import { KnowledgeCandidatesService } from '../knowledge/knowledge-candidates.service.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { endSignIns, liveSession } from '../../test/live-session.js';
import { PersonalWorkspacesService } from '../personal-workspaces/personal-workspaces.service.js';
import { ExportsService } from './exports.service.js';
import { InstitutionalExportService } from './institutional-export.service.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[institutional-export.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[institutional-export.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

type Json = Record<string, unknown>;

describe.skipIf(prisma === null)('institutional data export (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const policy = new PolicyEnforcementService(
    // Only for callers without a session, of whom there are none here.
    null as never,
    new RoleResolutionService(db),
    new PolicyEngineService(),
  );
  const service = new InstitutionalExportService(db, new ExportsService(db, null), policy);

  const [orgA, orgB, workspace, second, barred, foreignWorkspace, sessionId, sourceId] = Array.from(
    { length: 8 },
    () => randomUUID(),
  ) as [string, string, string, string, string, string, string, string];
  const admin = { id: randomUUID(), displayName: 'Admin Person' };
  const colleague = { id: randomUUID(), displayName: 'Colleague Person' };
  const former = { id: randomUUID(), displayName: 'Former Account' };
  const replacement = { id: randomUUID(), displayName: 'Replacement Account' };
  const users = [admin, colleague, former, replacement];
  let principal: Principal = {
    subject: `user:${admin.id}`,
    displayName: admin.displayName,
    kind: 'human',
    roles: [],
  };
  const scope = { organisationId: orgA, workspaceId: workspace };
  const now = new Date();
  /** In everything that must never leave. */
  const secret = `secret-${randomUUID()}`;
  let container = '';
  const historicalActor = randomUUID();

  const download = async (write: (begin: () => Writable) => Promise<void>) => {
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (chunk: Buffer) => chunks.push(chunk));
    const ended = new Promise((resolve, reject) => out.on('end', resolve).on('error', reject));
    await write(() => out);
    await ended;
    const files = unzipSync(Buffer.concat(chunks));
    const read = <T = Json[]>(path: string) =>
      JSON.parse(Buffer.from(files[path] ?? []).toString('utf8')) as T;
    return { files, read, raw: Buffer.concat(chunks).toString('latin1') };
  };
  const exportWorkspace = (id = workspace) =>
    download((begin) => service.writeWorkspace(id, principal, begin));
  const exportOrganisation = () =>
    download((begin) => service.writeOrganisation(orgA, principal, begin));

  const actorOf = (user: typeof admin) =>
    resolveActor(db, { subject: `user:${user.id}`, displayName: user.displayName, kind: 'human' });
  const record = async (workspaceId: string, title: string) => {
    const id = randomUUID();
    const actor = await actorOf(colleague);
    await db.record.create({
      data: {
        id,
        workspaceId,
        title,
        body: title,
        reviewState: 'draft',
        sourceId,
        capturedById: actor.id,
        capturedAt: now,
      },
    });
    await db.$transaction((tx) =>
      appendAuditEvent(
        tx,
        'record',
        id,
        { action: 'record.created', actor, metadata: { title } },
        now,
      ),
    );
    return id;
  };
  const participant = async (
    fields: { agreed: boolean; withdrawn?: boolean } & Partial<{
      displayName: string;
      linkedUserId: string;
      identityMode: string;
    }>,
  ) => {
    const { agreed, withdrawn = false, ...row } = fields;
    const id = randomUUID();
    await db.sessionParticipant.create({
      data: {
        ...scope,
        id,
        sessionId,
        displayName: 'Someone',
        participantType: 'community_member',
        participationMode: 'in_person',
        identityMode: 'named',
        identityVisibility: 'visible_to_all_participants',
        invitationStatus: 'accepted',
        attendanceStatus: 'present',
        withdrawnAt: withdrawn ? now : null,
        ...row,
      },
    });
    await db.participantConsentRecord.create({
      data: {
        ...scope,
        id: randomUUID(),
        sessionId,
        participantId: id,
        consentTemplateId: templateId,
        templateVersion: 1,
        captureMethod: 'verbal',
        capturedAt: now,
        categoryDecisions: [
          'participation',
          'internal_use',
          'transcription',
          'evidence_submission',
          'ai_processing',
          'knowledge_graph_inclusion',
          'attributed_quotation',
        ].map((category) => ({ category, granted: category === 'participation' || agreed })),
      },
    });
    return id;
  };
  const evidence = async (sourceParticipantId: string | null, text: string) => {
    const id = randomUUID();
    await db.evidence.create({
      data: {
        ...scope,
        id,
        sessionId,
        evidenceType: 'statement',
        title: text,
        content: text,
        capturedAt: now,
        sourceParticipantId,
        attributionMode: sourceParticipantId === null ? 'facilitator_observation' : 'attributed',
        identityVisibility: 'visible_to_all_participants',
        transcript: {
          create: { id: randomUUID(), attachmentId: randomUUID(), generatedText: text },
        },
      },
    });
    return id;
  };
  const templateId = randomUUID();

  beforeAll(async () => {
    for (const user of users) {
      await db.user.create({
        data: { ...user, email: `${user.id}@test.example`, accountState: 'active' },
      });
    }
    const signedIn = await liveSession(db, admin.id, { personal: true });
    principal = { ...principal, sessionId: signedIn.sessionId };
    await new PersonalWorkspacesService(db).ensure({ ...admin, email: '' } as never);
    const own = await db.organisation.findUniqueOrThrow({
      where: { personalOwnerId: admin.id },
      include: { workspaces: true },
    });
    container = own.id;
    await db.source.create({
      data: { id: sourceId, kind: 'meeting', label: 'Origin', occurredAt: now },
    });
    for (const id of [orgA, orgB])
      await db.organisation.create({ data: { id, name: `Org ${id}` } });
    for (const [id, organisationId, name] of [
      [workspace, orgA, 'First'],
      [second, orgA, 'Second'],
      [barred, orgA, secret],
      [foreignWorkspace, orgB, secret],
    ] as const) {
      await db.workspace.create({ data: { id, organisationId, name, status: 'active' } });
    }
    for (const id of [barred, foreignWorkspace, own.workspaces[0]!.id]) await record(id, secret);

    await db.organisationMembership.create({
      data: { id: randomUUID(), organisationId: orgA, userId: admin.id, state: 'active' },
    });
    await db.roleAssignment.create({
      data: {
        id: randomUUID(),
        scopeType: 'organisation',
        organisationId: orgA,
        userId: admin.id,
        role: 'admin',
      },
    });
    await db.workspaceMembership.create({
      data: { id: randomUUID(), workspaceId: barred, userId: admin.id, state: 'suspended' },
    });
    await db.workspaceMembership.create({
      data: { id: randomUUID(), workspaceId: workspace, userId: colleague.id, state: 'active' },
    });
    await db.coDesignSession.create({
      data: {
        ...scope,
        id: sessionId,
        title: 'Listening session',
        purpose: 'Listening',
        sessionType: 'interview',
        deliveryMode: 'in_person',
        status: 'open',
        participantVisibility: 'visible',
        primaryFacilitatorId: colleague.id,
      },
    });
    // The organisation's own template, which this session relies on.
    await db.consentTemplate.create({
      data: {
        id: templateId,
        familyId: templateId,
        organisationId: orgA,
        name: 'Shared template',
        purpose: 'Consent',
        version: 1,
        status: 'active',
        plainLanguageSummary: 'What we ask',
        categories: [],
      },
    });
    await db.sessionConsentConfiguration.create({
      data: {
        ...scope,
        id: randomUUID(),
        sessionId,
        consentTemplateId: templateId,
        templateVersion: 1,
        requiredCategories: [],
        effectiveDate: now,
        status: 'active',
      },
    });
  });

  afterAll(async () => {
    const organisationId = { in: [orgA, orgB, container] };
    const userId = { in: users.map(({ id }) => id) };
    const subject = { in: users.map(({ id }) => `user:${id}`) };
    const inside = { workspace: { organisationId } };
    const actors = { OR: [{ subject }, { id: historicalActor }] };
    await db.auditEvent.deleteMany({ where: { actor: actors } });
    await db.erasure.deleteMany({ where: { organisationId } });
    await db.knowledgeRelationship.deleteMany({ where: inside });
    await db.knowledgeEntityAttribute.deleteMany({ where: { entity: inside } });
    await db.knowledgeAssertion.deleteMany({ where: inside });
    await db.knowledgeProvenanceChain.deleteMany({ where: { confirmedBy: { subject } } });
    await db.knowledgeReviewDecision.deleteMany({ where: { candidate: inside } });
    await db.knowledgeCandidateAssertion.deleteMany({ where: inside });
    await db.entityAlias.deleteMany({ where: { entity: inside } });
    await db.knowledgeEntity.deleteMany({ where: inside });
    await db.report.deleteMany({ where: inside });
    await db.decision.deleteMany({ where: inside });
    await db.coDesignSession.deleteMany({ where: { organisationId } });
    await db.consentTemplate.deleteMany({ where: { organisationId } });
    await db.record.deleteMany({ where: { sourceId } });
    await db.source.deleteMany({ where: { id: sourceId } });
    await db.roleAssignment.deleteMany({ where: { userId } });
    await db.workspaceMembership.deleteMany({ where: { userId } });
    await db.organisationMembership.deleteMany({ where: { userId } });
    await db.subscription.deleteMany({ where: { organisationId } });
    await db.billingAccount.deleteMany({ where: { organisationId } });
    await db.workspace.deleteMany({ where: { organisationId } });
    await db.organisation.deleteMany({ where: { id: organisationId } });
    await endSignIns(db, [admin.id]);
    await db.user.deleteMany({ where: { id: userId } });
    await db.actor.deleteMany({ where: actors });
    await db.$disconnect();
  });

  it('holds the workspace with its origins, people and history, and nothing from elsewhere', async () => {
    const id = await record(workspace, 'Institutional words');

    const { read, raw } = await exportWorkspace();

    expect(read('workspace/record.json')).toMatchObject([
      { id, title: 'Institutional words', source: { label: 'Origin' } },
    ]);
    expect(read('workspace/members.json')).toMatchObject([
      { userId: colleague.id, displayName: colleague.displayName, state: 'active' },
    ]);
    expect(read('workspace/consent-template.json')).toMatchObject([{ name: 'Shared template' }]);
    const event = await db.auditEvent.findFirstOrThrow({ where: { subjectId: id } });
    expect(read('workspace/history.json')).toContainEqual(
      expect.objectContaining({
        subjectId: id,
        hash: event.hash,
        actor: expect.objectContaining({ displayName: colleague.displayName }) as unknown,
      }),
    );
    // The copy contains the record of its own making.
    expect(read('workspace/history.json')).toContainEqual(
      expect.objectContaining({ action: 'workspace.data_exported', subjectId: workspace }),
    );
    expect(read<Json>('manifest.json')['notIncluded']).toContain('deleted_items');
    expect(raw).not.toContain(secret);
  });

  it('leaves out words nobody may use any longer, and everything drawn from them', async () => {
    const agreed = await evidence(await participant({ agreed: true }), 'Agreed words');
    const observed = await evidence(null, 'Seen by the facilitator');
    // Its participant agreed. The community did not.
    const sacred = await evidence(await participant({ agreed: true }), secret);
    const tagged = await evidence(null, secret);
    const refused = await evidence(await participant({ agreed: false }), secret);
    const gone = await evidence(await participant({ agreed: true, withdrawn: true }), secret);

    const actor = await actorOf(colleague);
    const by = { createdById: actor.id };
    const transcripts = await db.transcript.findMany({ where: { evidenceId: refused } });
    await db.sessionSummary.create({
      data: { id: randomUUID(), sessionId, generatedText: secret, sourceEvidenceIds: [refused] },
    });
    const report = async (title: string, sources: { type: string; id: string }[]) => {
      const id = randomUUID();
      await db.report.create({
        data: {
          ...scope,
          ...by,
          id,
          sessionId,
          title,
          sources: {
            create: sources.map((source) => ({
              ...scope,
              id: randomUUID(),
              sessionId,
              sourceType: source.type,
              sourceId: source.id,
              sourceVersion: 1,
              sourceStatus: 'validated',
              includedById: actor.id,
              includedAt: now,
            })),
          },
        },
      });
      return id;
    };
    const open = await report('Report', [{ type: 'evidence', id: agreed }]);
    await report(secret, [
      { type: 'evidence', id: agreed },
      { type: 'transcript', id: transcripts[0]!.id },
    ]);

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
    const water = await entity('Water');
    const restricted = await entity(secret, water);
    /** An assertion drawn from evidence, saying something about an entity. */
    const assertion = async (from: string, about: string, text: string) => {
      const [id, candidateId, provenanceChainId] = [randomUUID(), randomUUID(), randomUUID()];
      await db.knowledgeCandidateAssertion.create({
        data: {
          ...scope,
          id: candidateId,
          assertionType: 'attribute',
          payload: { text, entityId: about },
          sourceEvidenceIds: [from],
          extractionMethod: 'human',
          proposedById: actor.id,
        },
      });
      await db.knowledgeProvenanceChain.create({
        data: {
          id: provenanceChainId,
          candidateId,
          sourceEvidenceIds: [from],
          extractionMethod: 'human',
          consentBasis: [],
          confirmedByActorId: actor.id,
          confirmedAt: now,
        },
      });
      await db.knowledgeAssertion.create({
        data: {
          ...scope,
          ...by,
          id,
          candidateId,
          provenanceChainId,
          assertionType: 'attribute',
          confidence: 1,
          validFrom: now,
        },
      });
      await db.knowledgeEntityAttribute.create({
        data: {
          ...by,
          id: randomUUID(),
          entityId: about,
          attributeKey: 'note',
          attributeValue: text,
          assertionId: id,
          validFrom: now,
        },
      });
      return id;
    };
    const kept = await assertion(agreed, water, 'Known openly');
    await assertion(gone, water, secret);
    await assertion(sacred, restricted, secret);
    const curated = await assertion(tagged, water, secret);
    await db.knowledgeAssertion.update({
      where: { id: curated },
      data: { perspectiveTags: ['community_restricted'] },
    });
    // The same, and only ever proposed.
    const proposed = async (text: string, evidenceErasedAt: Date | null) => {
      const id = randomUUID();
      await db.knowledgeCandidateAssertion.create({
        data: {
          ...scope,
          id,
          assertionType: 'attribute',
          payload: { text, entityId: water },
          sourceEvidenceIds: [agreed],
          extractionMethod: 'human',
          proposedById: actor.id,
          evidenceErasedAt,
        },
      });
      return id;
    };
    const waiting = await proposed(secret, now);
    const decided = await proposed('Still only proposed', null);
    // Lost some of its evidence to a deletion. What is left is not withheld with it.
    const quarantined = await assertion(agreed, water, secret);
    await db.knowledgeAssertion.update({
      where: { id: quarantined },
      data: { quarantinedAt: now },
    });
    // The institution's own administrator marked this one, and may not lift it here either.
    for (const sensitivityClass of ['confidential', 'restricted']) {
      const id = await entity(secret);
      await db.knowledgeEntity.update({ where: { id }, data: { sensitivityClass } });
    }
    const alias = (entityId: string, aliasText: string, sourceEvidenceId: string) =>
      db.entityAlias.create({
        data: {
          id: randomUUID(),
          entityId,
          aliasText,
          sourceEvidenceId,
          contributedById: actor.id,
        },
      });
    // Nothing ties these to what is withheld except the name that came from them.
    const aliased: string[] = [];
    for (const how of ['community', 'confidential', 'restricted', 'merged']) {
      const id = await entity(secret, how === 'community' ? water : null);
      await db.knowledgeEntity.update({
        where: { id },
        data:
          how === 'merged'
            ? { mergedIntoId: restricted, status: 'merged' }
            : how === 'community'
              ? {}
              : { sensitivityClass: how },
      });
      const from = await evidence(await participant({ agreed: true }), secret);
      await alias(id, secret, from);
      await assertion(from, water, secret);
      await report(secret, [{ type: 'evidence', id: from }]);
      aliased.push(id, from);
    }
    await alias(water, 'Wai', agreed);
    // Withdrawn on its own: its participant still agrees to everything else.
    const retracted = await evidence(await participant({ agreed: true }), secret);
    await db.evidence.update({ where: { id: retracted }, data: { withdrawnAt: now } });

    const { read, raw } = await exportWorkspace();

    expect(raw).not.toContain(secret);
    for (const id of [
      refused,
      gone,
      sacred,
      tagged,
      restricted,
      curated,
      quarantined,
      retracted,
      waiting,
      ...aliased,
    ])
      expect(raw).not.toContain(id);
    const ids = (path: string) => read(path).map((row) => row['id']);
    expect(ids('workspace/evidence.json').sort()).toEqual([agreed, observed].sort());
    expect(ids('workspace/knowledge-assertion.json')).toContain(kept);
    expect(ids('workspace/knowledge-candidate-assertion.json')).toContain(decided);
    expect(read('workspace/knowledge-entity.json')).toMatchObject([
      {
        id: water,
        attributes: [{ attributeValue: 'Known openly' }],
        aliases: [{ aliasText: 'Wai', sourceEvidenceId: agreed }],
      },
    ]);
    expect(read('workspace/report.json')).toMatchObject([
      { id: open, sources: [{ sourceId: agreed }] },
    ]);
    const { withheld } = read<{ withheld: Record<string, Json> }>('manifest.json');
    expect(withheld[workspace]).toMatchObject({
      Evidence: 9,
      SessionSummary: 1,
      Report: 5,
      KnowledgeEntity: 7,
      KnowledgeAssertion: 8,
    });
  });

  it('leaves out what a proposal said if it was rejected after losing evidence to a deletion', async () => {
    const said = `rejected-${randomUUID()}`;
    const [erasedSince, intact] = [randomUUID(), randomUUID()];
    const sourceEvidenceIds = [await evidence(null, 'Evidence that is left')];
    for (const id of [erasedSince, intact]) {
      await db.knowledgeCandidateAssertion.create({
        data: {
          ...scope,
          id,
          assertionType: 'entity_attribute',
          payload: { text: id === intact ? 'Rejected in the ordinary way' : said },
          sourceEvidenceIds,
          extractionMethod: 'human_manual',
          proposedById: (await actorOf(colleague)).id,
          evidenceErasedAt: id === intact ? null : now,
        },
      });
      await new KnowledgeCandidatesService(db, new ConsentPolicyService(db)).review(
        orgA,
        workspace,
        id,
        {
          decision: 'rejected',
          rationale: id === intact ? 'Not so' : said,
          reviewStartedAt: now.toISOString(),
        },
        principal,
      );
    }

    for (const { raw } of [await exportWorkspace(), await exportOrganisation()]) {
      expect(raw).not.toContain(said);
      expect(raw).not.toContain(erasedSince);
      expect(raw).toContain(intact);
    }
  });

  it('does not name a colleague who took part under a pseudonym', async () => {
    const id = await participant({
      agreed: true,
      identityMode: 'pseudonymous',
      displayName: 'Pseudonym',
      linkedUserId: colleague.id,
    });
    const actor = await actorOf(colleague);
    await db.$transaction((tx) =>
      appendAuditEvent(
        tx,
        'session_participant',
        id,
        { action: 'session_participant.added', actor, metadata: { sessionId } },
        now,
      ),
    );

    // Captured by their own account, which would say whose words these are.
    const said = await evidence(id, 'Said under a pseudonym');
    await db.$transaction((tx) =>
      appendAuditEvent(
        tx,
        'evidence',
        said,
        { action: 'evidence.captured', actor, metadata: { sourceParticipantId: id } },
        now,
      ),
    );

    const { read } = await exportWorkspace();

    const rows = read('workspace/session-participant.json').filter((row) => row['id'] === id);
    expect(rows).toMatchObject([{ displayName: 'Pseudonym' }]);
    const events = read('workspace/history.json').filter((row) =>
      [id, said].includes(row['subjectId'] as string),
    );
    for (const value of [...rows, ...events]) {
      const text = JSON.stringify(value);
      expect(text).not.toContain(colleague.id);
      expect(text).not.toContain(colleague.displayName);
      expect(text).not.toContain(actor.id);
    }
    expect(events).toHaveLength(2);
  });

  it.each([
    ['unlinked', null],
    ['reassigned', replacement],
  ])('names no account a participant had once they are %s', async (_what, next) => {
    const id = await participant({
      agreed: true,
      identityMode: 'pseudonymous',
      displayName: 'Pseudonym',
      ...(next === null ? {} : { linkedUserId: next.id }),
    });
    const staff = await actorOf(admin);
    const theirs = [await actorOf(former), ...(next === null ? [] : [await actorOf(next)])];
    const said = await evidence(id, 'Said under a pseudonym');
    const assignmentId = randomUUID();
    await db.reviewAssignment.create({
      data: {
        ...scope,
        id: assignmentId,
        sessionId,
        evidenceId: said,
        reviewerUserId: admin.id,
        assignedById: staff.id,
        status: 'in_progress',
        assignedAt: now,
      },
    });
    const about: string[] = [id, said];
    const did = (
      type: 'session_participant' | 'evidence' | 'clarification',
      subjectId: string,
      action: AuditAction,
      actor: typeof staff,
      metadata: Record<string, string> = {},
    ) =>
      db.$transaction((tx) =>
        appendAuditEvent(tx, type, subjectId, { action, actor, metadata }, now),
      );
    await did('session_participant', id, 'session_participant.linked_user_changed', staff, {
      from: former.id,
      to: next?.id ?? '',
    });
    for (const actor of theirs) {
      await did('session_participant', id, 'session_participant.added', actor);
      await did('evidence', said, 'evidence.captured', actor);
      const answered = randomUUID();
      await db.clarification.create({
        data: {
          ...scope,
          id: answered,
          sessionId,
          evidenceId: said,
          reviewAssignmentId: assignmentId,
          question: 'What did you mean?',
          requestedById: staff.id,
          requestedAt: now,
          response: 'This.',
          respondedById: actor.id,
          respondedAt: now,
          status: 'answered',
        },
      });
      await did('clarification', answered, 'clarification.responded', actor);
      about.push(answered);
    }

    const one = await exportWorkspace();
    const all = await exportOrganisation();
    for (const { read, raw, folder } of [
      { ...one, folder: 'workspace' },
      { ...all, folder: `workspaces/${workspace}` },
    ]) {
      expect(raw).toContain(said);
      for (const { id: actorId } of theirs) expect(raw).not.toContain(actorId);
      for (const account of [former, replacement]) {
        expect(raw).not.toContain(account.id);
        expect(raw).not.toContain(account.displayName);
      }
      const events = read(`${folder}/history.json`).filter((row) =>
        about.includes(row['subjectId'] as string),
      );
      expect(events).toHaveLength(1 + theirs.length * 3);
      // Changing the link was a colleague's work, and they answer for it by name.
      for (const event of events) {
        expect(event).toMatchObject({ redacted: true });
        expect(event).not.toHaveProperty('id');
      }
      expect(
        events.find((event) => event['action'] === 'session_participant.linked_user_changed'),
      ).toMatchObject({ actor: { id: staff.id, displayName: admin.displayName }, metadata: {} });
      expect(read(`${folder}/people.json`)).toContainEqual(
        expect.objectContaining({ id: staff.id, displayName: admin.displayName }),
      );
      expect(read(`${folder}/clarification.json`)).toContainEqual(
        expect.objectContaining({ requestedById: staff.id, respondedById: null }),
      );
    }
  });

  it('neither names nor identifies an actor from before accounts were identified', async () => {
    const from = await participant({ agreed: true, identityMode: 'pseudonymous' });
    const said = await evidence(from, 'Said long ago');
    // Perhaps the participant. Only its name says so, and nothing proves it.
    const name = `historical-${randomUUID()}`;
    const { id: historical } = await db.actor.create({
      data: { id: historicalActor, kind: 'human', displayName: name, subject: null },
    });
    const actor = { id: toActorId(historical), kind: 'human', displayName: name } as const;
    for (const [type, id, action] of [
      ['session_participant', from, 'session_participant.added'],
      ['evidence', said, 'evidence.captured'],
    ] as const) {
      await db.$transaction((tx) =>
        appendAuditEvent(tx, type, id, { action, actor, metadata: {} }, now),
      );
    }

    for (const { raw } of [await exportWorkspace(), await exportOrganisation()]) {
      expect(raw).toContain(said);
      expect(raw).not.toContain(name);
      expect(raw).not.toContain(historical);
    }
  });

  it('holds the history of what was deleted, from here and from nowhere else', async () => {
    const actor = await actorOf(colleague);
    const by = { createdById: actor.id };
    const withheld = await evidence(await participant({ agreed: false }), secret);
    const agreed = await evidence(await participant({ agreed: true }), 'Still agreed');
    const [reportId, withheldReportId, decisionId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.report.create({
      data: { ...scope, ...by, id: reportId, sessionId, title: 'Kept report' },
    });
    await db.report.create({
      data: {
        ...scope,
        ...by,
        id: withheldReportId,
        sessionId,
        title: secret,
        sources: {
          create: {
            ...scope,
            id: randomUUID(),
            sessionId,
            sourceType: 'evidence',
            sourceId: withheld,
            sourceVersion: 1,
            sourceStatus: 'validated',
            includedById: actor.id,
            includedAt: now,
          },
        },
      },
    });
    await db.decision.create({
      data: {
        ...scope,

        id: decisionId,
        sessionId,
        title: 'Chosen',
        statement: 'Chosen',
        proposedAt: now,
        proposedById: actor.id,
      },
    });

    /** What the services leave behind: no row, and the item's events. */
    const deleted = async (type: AuditSubjectType, event: PendingAuditEvent) => {
      const id = randomUUID();
      const created = { ...event, action: `${type}.created`, metadata: {} } as PendingAuditEvent;
      for (const pending of [created, event])
        await db.$transaction((tx) => appendAuditEvent(tx, type, id, pending, now));
      return id;
    };
    const link = (fromEvidenceId: string) =>
      removeEvidenceLink({ sessionId, fromEvidenceId, toEvidenceId: agreed } as never, actor);
    const source = (report: string) =>
      excludeReportSource({ reportId: report, sourceId: agreed } as never, actor);
    const resource = (workspaceId: string, title: string) =>
      removeResource({ workspaceId, title } as never, actor);
    const role = (place: object) =>
      removeRoleAssignment(
        { userId: colleague.id, role: 'reviewer', scope: place } as never,
        actor,
      );

    const here = [
      await deleted('evidence_link', link(agreed)),
      await deleted(
        'outcome_support',
        removeOutcomeSupport({ outcomeId: decisionId } as never, actor),
      ),
      await deleted('report_source', source(reportId)),
      await deleted('resource', resource(workspace, 'Old agenda')),
      await deleted('role_assignment', role({ type: 'workspace', workspaceId: workspace })),
    ];
    const linkedToWithheld = await deleted('evidence_link', link(withheld));
    const inOrganisation = await deleted(
      'role_assignment',
      role({ type: 'organisation', organisationId: orgA }),
    );
    const elsewhere = [
      await deleted('report_source', source(withheldReportId)),
      await deleted('resource', resource(barred, secret)),
      await deleted('resource', resource(foreignWorkspace, secret)),
      await deleted('role_assignment', role({ type: 'organisation', organisationId: orgB })),
    ];

    // In a session that was erased, so no event of its own says where it was.
    const erasureId = randomUUID();
    const erased = await deleted('agenda_item', removeResource({} as never, actor));
    await db.erasure.create({
      data: {
        ...scope,
        id: erasureId,
        itemType: 'co_design_session',
        itemId: randomUUID(),
        planDigest: 'x',
        confirmedById: actor.id,
        confirmedAt: now,
        nextAttemptAt: now,
        completedAt: now,
      },
    });
    // Its participants are gone too, and with them whose accounts were theirs.
    const aboutParticipants = [
      await deleted('session_participant', removeResource({} as never, actor)),
      await deleted('evidence', removeResource({} as never, actor)),
      await deleted('clarification', removeResource({} as never, actor)),
    ];
    await db.auditEvent.updateMany({
      where: { subjectId: { in: [erased, ...aboutParticipants] } },
      data: { metadata: {}, erasureId },
    });

    const one = await exportWorkspace();
    const history = one.read('workspace/history.json');
    // Gone from Witness, which is not the same as left out of this copy.
    const emptied = history.filter((event) => event['subjectId'] === erased);
    expect(emptied).toHaveLength(2);
    for (const event of emptied) {
      expect(event).toMatchObject({ erased: true, erasureId, redacted: false, metadata: {} });
      expect(event).not.toHaveProperty('id');
    }
    const unnamed = history.filter((event) =>
      aboutParticipants.includes(event['subjectId'] as string),
    );
    expect(unnamed).toHaveLength(6);
    for (const event of unnamed) {
      expect(event).toMatchObject({ erased: true, redacted: true });
      expect(event['actor']).toEqual({
        kind: 'human',
        displayName: 'A participant or colleague',
      });
    }
    // A colleague's work on the session itself is still theirs.
    expect(emptied[0]).toMatchObject({ actor: { id: actor.id } });
    for (const id of here) {
      const events = history.filter((event) => event['subjectId'] === id);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({ redacted: false, previousHash: events[0]!['hash'] });
    }
    expect(one.raw).not.toContain(inOrganisation);
    // That a link was removed is said. What it linked is not.
    expect(history.filter((event) => event['subjectId'] === linkedToWithheld)[1]).toMatchObject({
      redacted: true,
      erased: false,
      metadata: {},
    });

    const all = await exportOrganisation();
    expect(all.read('history.json').map((event) => event['subjectId'])).toContain(inOrganisation);
    for (const { raw } of [one, all]) {
      expect(raw).not.toContain(secret);
      for (const id of [...elsewhere, withheld, withheldReportId]) expect(raw).not.toContain(id);
    }
  });

  it('covers the organisation, and says how many workspaces its administrator is barred from', async () => {
    await record(second, 'From the second workspace');

    const { files, read, raw } = await exportOrganisation();

    expect(read<Json>('organisation.json')).toMatchObject({ id: orgA });
    expect(read('members.json')).toMatchObject([{ userId: admin.id, roles: [{ role: 'admin' }] }]);
    expect(read('consent-templates.json')).toMatchObject([{ id: templateId }]);
    expect(read(`workspaces/${second}/record.json`)).toMatchObject([
      { title: 'From the second workspace' },
    ]);
    const folders = new Set(
      Object.keys(files).flatMap((path) => /^workspaces\/([^/]+)\//u.exec(path)?.[1] ?? []),
    );
    expect([...folders].sort()).toEqual([workspace, second].sort());
    expect(read<Json>('manifest.json')['workspacesNotIncluded']).toBe(1);
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(barred);
    expect(raw).not.toContain(container);
  });

  it('has no way to reach a personal workspace, whoever asks', async () => {
    const own = await db.workspace.findFirstOrThrow({ where: { organisationId: container } });
    await expect(exportWorkspace(own.id)).rejects.toMatchObject({ status: 404 });
    await expect(
      download((begin) => service.writeOrganisation(container, principal, begin)),
    ).rejects.toMatchObject({ status: 404 });
  });
});
