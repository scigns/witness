/**
 * Real-PostgreSQL proof of what a person's own export holds, and of what it
 * must never hold: anything of an institution's, or of anyone else's.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { createHash, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';

import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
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
  const service = new PersonalExportService(db, storage);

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
    return { files, read, raw: Buffer.concat(chunks).toString('latin1') };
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
    await db.auditEvent.deleteMany({ where: { actor: { subject } } });
    await db.record.deleteMany({ where: { sourceId } });
    await db.source.deleteMany({ where: { id: sourceId } });
    await db.coDesignSession.deleteMany({ where: { organisationId: organisations } });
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
    await db.actor.deleteMany({ where: { subject } });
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

    expect(read<Json>('manifest.json')['notIncluded']).toContain('history_of_deleted_items');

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
    const mine = await personal(owner.id);
    const sessionId = randomUUID();
    const participantId = randomUUID();
    const now = new Date();
    await db.coDesignSession.create({
      data: {
        ...mine,
        id: sessionId,
        title: 'My session',
        purpose: 'Listening',
        sessionType: 'interview',
        deliveryMode: 'in_person',
        status: 'open',
        participantVisibility: 'visible',
        primaryFacilitatorId: owner.id,
      },
    });
    await db.sessionParticipant.create({
      data: {
        ...mine,
        id: participantId,
        sessionId,
        linkedUserId: colleague.id,
        displayName: withheld,
        preferredName: withheld,
        affiliation: withheld,
        accessibilityRequirements: withheld,
        facilitatorNotes: withheld,
        participantType: 'community_member',
        participationMode: 'in_person',
        identityMode: 'pseudonymous',
        identityVisibility: 'facilitators_only',
        invitationStatus: 'accepted',
        attendanceStatus: 'present',
      },
    });
    await db.participantCaptureToken.create({
      data: { id: randomUUID(), participantId, tokenHash: withheld, expiresAt: now },
    });
    const linker = await actorOf(colleague);
    await db.$transaction((tx) =>
      appendAuditEvent(
        tx,
        'session_participant',
        participantId,
        {
          action: 'session_participant.linked_user_changed',
          actor: linker,
          metadata: { from: '', to: colleague.id },
        },
        now,
      ),
    );

    const { read, raw } = await download(owner);

    expect(read('workspace/session-participant.json')).toMatchObject([
      { id: participantId, displayName: 'Restricted participant', accessibilityRequirements: null },
    ]);
    expect(read('workspace/history.json')).toContainEqual(
      expect.objectContaining({
        subjectId: participantId,
        metadata: {},
        actor: expect.objectContaining({ displayName: 'Another person' }) as unknown,
      }),
    );
    expect(raw).not.toContain(withheld);
    expect(raw).not.toContain(colleague.id);
    expect(raw).not.toContain(colleague.displayName);
  });

  it('does not say who gave evidence that is not attributed to them', async () => {
    const mine = await personal(owner.id);
    const sessionId = randomUUID();
    const participantId = randomUUID();
    const now = new Date();
    await db.coDesignSession.create({
      data: {
        ...mine,
        id: sessionId,
        title: 'Listening session',
        purpose: 'Listening',
        sessionType: 'interview',
        deliveryMode: 'in_person',
        status: 'open',
        participantVisibility: 'visible',
        primaryFacilitatorId: owner.id,
      },
    });
    await db.sessionParticipant.create({
      data: {
        ...mine,
        id: participantId,
        sessionId,
        displayName: 'Named participant',
        participantType: 'community_member',
        participationMode: 'in_person',
        identityMode: 'named',
        identityVisibility: 'visible',
        invitationStatus: 'accepted',
        attendanceStatus: 'present',
      },
    });
    const subject = `participant_capture:${participantId}`;
    const actor = await resolveActor(db, {
      subject,
      displayName: 'Named participant',
      kind: 'human',
    });
    participantSubjects.push(subject);
    const capture = async (attributionMode: string) => {
      const id = randomUUID();
      await db.evidence.create({
        data: {
          ...mine,
          id,
          sessionId,
          evidenceType: 'statement',
          title: attributionMode,
          content: 'What was said',
          capturedAt: now,
          sourceParticipantId: participantId,
          attributionMode,
          identityVisibility: 'visible',
          consentBasis: [attributionMode],
          withdrawalReason: withheld,
        },
      });
      for (const action of ['evidence.captured', 'evidence.withdrawn'] as const) {
        await db.$transaction((tx) =>
          appendAuditEvent(
            tx,
            'evidence',
            id,
            {
              action,
              actor,
              metadata: {
                sourceParticipantId: participantId,
                ...(action === 'evidence.withdrawn' ? { reason: withheld } : {}),
              },
            },
            now,
          ),
        );
      }
      return id;
    };
    const anonymous = await capture('anonymous');
    const attributed = await capture('attributed');

    const { read, raw } = await download(owner);

    const evidence = new Map(read('workspace/evidence.json').map((row) => [row['id'], row]));
    expect(evidence.get(attributed)).toMatchObject({ sourceParticipantId: participantId });
    expect(evidence.get(anonymous)).toMatchObject({ content: 'What was said' });
    expect(JSON.stringify(evidence.get(anonymous))).not.toContain(participantId);
    const events = read('workspace/history.json').filter((e) => e['subjectId'] === anonymous);
    expect(events.map((event) => event['actor'])).toEqual([
      { kind: 'human', displayName: 'A participant' },
      { kind: 'human', displayName: 'A participant' },
    ]);
    expect(JSON.stringify(events)).not.toContain(participantId);
    expect(raw).not.toContain(actor.id);
    expect(raw).not.toContain(withheld);
  });

  it('includes uploads wherever they are kept, and says when one cannot be read', async () => {
    const mine = await personal(owner.id);
    const upload = async (filename: string, where: { content?: Buffer; storageKey?: string }) => {
      const id = randomUUID();
      const storageKey =
        where.storageKey === undefined ? null : `${mine.organisationId}/resource/${id}`;
      if (storageKey !== null && where.storageKey === 'kept') {
        stored.set(storageKey, Buffer.from('from storage'));
      }
      await db.resource.create({
        data: {
          id,
          workspaceId: mine.workspaceId,
          title: filename,
          resourceType: 'file',
          originalFilename: filename,
          contentType: 'text/plain',
          sizeBytes: 1,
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

    const { files, read, raw } = await download(owner);

    const names = Object.keys(files).filter((path) => path.startsWith('workspace/files/'));
    expect(names.every((path) => !path.split('/').includes('..'))).toBe(true);
    const text = (id: string) =>
      Buffer.from(files[names.find((path) => path.includes(id)) ?? ''] ?? []).toString('utf8');
    expect(text(inDatabase)).toBe('from database');
    expect(text(inStorage)).toBe('from storage');
    expect(read<Json>('manifest.json')['unreadable']).toEqual([
      { path: `workspace/files/${lost}/c.txt` },
    ]);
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
