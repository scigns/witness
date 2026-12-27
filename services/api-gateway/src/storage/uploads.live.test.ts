/**
 * Files as people upload them: the built API as its own process, called over
 * HTTP with real forms and a real PostgreSQL, for a facilitator with a session
 * and a participant with nothing but a link. What is downloaded again has to be
 * what was sent. Tests of the services alone never saw the form that was refused.
 *
 * Runs against `dist/`: build first (`pnpm --filter @witness/api build`). Skips
 * itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaClient } from '@prisma/client';

import { FREE_PLAN_ID } from '@witness/domain';

import { SessionService } from '../authn/session.service.js';

const url = process.env['DATABASE_URL'] ?? '';
const reachable = async () => {
  if (url === '') return false;
  const db = new PrismaClient({ log: [] });
  return db
    .$connect()
    .then(
      () => true,
      () => false,
    )
    .finally(() => db.$disconnect());
};

const PACKAGE = fileURLToPath(new URL('../../', import.meta.url));
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(300_000)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(5_000)]);
const CATEGORIES = [
  'participation',
  'evidence_submission',
  'audio_recording',
  'anonymous_quotation',
];

describe.skipIf(!(await reachable()))('uploads over HTTP (live PostgreSQL)', () => {
  const name = `witness_uploads_${randomUUID().replaceAll('-', '')}`;
  const organisationId = randomUUID();
  const workspaceId = randomUUID();
  const sessionId = randomUUID();
  const inSession = `/workspaces/${workspaceId}/sessions/${sessionId}`;
  let api: ChildProcess;
  let output = '';
  let base = '';
  let facilitator: Record<string, string>;

  const onServer = async (statement: string) => {
    const db = new PrismaClient({ log: [] });
    await db.$executeRawUnsafe(statement).finally(() => db.$disconnect());
  };

  const call = (
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: unknown,
  ): Promise<Response> =>
    fetch(`${base}/api/v1${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined || body instanceof FormData
          ? {}
          : { 'content-type': 'application/json' }),
      },
      ...(body === undefined
        ? {}
        : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    });
  /** What it answers, which has to be a success. */
  async function done<T>(...args: Parameters<typeof call>): Promise<T> {
    const response = await call(...args);
    const text = await response.text();
    expect([args[1], response.status, response.ok ? '' : text]).toEqual([
      args[1],
      response.status,
      '',
    ]);
    return JSON.parse(text) as T;
  }
  function formOf(content: Buffer, type: string, filename: string): FormData {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(content)], { type }), filename);
    return form;
  }
  async function bytesOf(path: string): Promise<Buffer> {
    const response = await call('GET', path, facilitator);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  }

  beforeAll(async () => {
    await onServer(`CREATE DATABASE "${name}"`);
    const at = new URL(url);
    at.pathname = `/${name}`;
    const env = { ...process.env, DATABASE_URL: at.toString() };
    const migrated = spawnSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      cwd: PACKAGE,
      env,
      encoding: 'utf8',
    });
    if (migrated.status !== 0) throw new Error(migrated.stderr);

    const db = new PrismaClient({ datasourceUrl: at.toString(), log: [] });
    const account = randomUUID();
    await db.organisation.create({ data: { id: organisationId, name: 'Uploads' } });
    await db.billingAccount.create({ data: { id: account, organisationId } });
    await db.subscription.create({
      data: {
        ...{ id: randomUUID(), organisationId, billingAccountId: account, planId: FREE_PLAN_ID },
        ...{ status: 'FREE', currentPeriodStart: new Date() },
      },
    });
    await db.workspace.create({ data: { id: workspaceId, organisationId, name: 'Uploads' } });
    const person = async (role: string) => {
      const userId = randomUUID();
      await db.user.create({
        data: {
          ...{ id: userId, email: `${role}@uploads.example`, displayName: role },
          accountState: 'active',
        },
      });
      await db.organisationMembership.create({
        data: { id: randomUUID(), organisationId, userId, state: 'active' },
      });
      await db.roleAssignment.create({
        data: { id: randomUUID(), scopeType: 'organisation', organisationId, userId, role },
      });
      const { token } = await new SessionService(db as never).issue(userId, 30);
      return { userId, signedIn: { authorization: `Bearer ${token}` } };
    };
    const administrator = (await person('admin')).signedIn;
    const { userId, signedIn } = await person('facilitator');
    facilitator = signedIn;
    await db.coDesignSession.create({
      data: {
        ...{ id: sessionId, organisationId, workspaceId, title: 'Uploads', purpose: 'Uploads' },
        ...{ sessionType: 'co_design_workshop', deliveryMode: 'in_person', status: 'draft' },
        ...{ primaryFacilitatorId: userId, participantVisibility: 'facilitators_only' },
      },
    });

    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    base = `http://127.0.0.1:${port}`;
    api = spawn(process.execPath, ['dist/main.js'], {
      cwd: PACKAGE,
      env: { ...env, WITNESS_API_PORT: `${port}`, WITNESS_DEPLOYMENT_PROFILE: 'development' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    api.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    api.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    let up = false;
    for (let attempt = 0; attempt < 150 && !up && api.exitCode === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      up = await fetch(`${base}/health`).then(
        ({ ok }) => ok,
        () => false,
      );
    }
    if (!up) throw new Error(`The built API did not start. Build it first. Output:\n${output}`);

    const template = await done<{ id: string; revision: number }>(
      'POST',
      `/organisations/${organisationId}/consent-templates`,
      administrator,
      {
        ...{ name: 'Uploads', purpose: 'Uploads', supportedLanguages: ['en'] },
        plainLanguageSummary: 'We keep what you record.',
        categories: CATEGORIES.map((category) => ({
          ...{ category, required: category !== 'anonymous_quotation' },
        })),
      },
    );
    await done(
      'POST',
      `/organisations/${organisationId}/consent-templates/${template.id}/actions`,
      administrator,
      { action: 'activate', expectedRevision: template.revision },
    );
    await done('POST', `${inSession}/consent-configuration`, administrator, {
      consentTemplateId: template.id,
      requiredCategories: ['participation', 'evidence_submission', 'audio_recording'],
      optionalCategories: ['anonymous_quotation'],
    });
    await db.coDesignSession.update({ where: { id: sessionId }, data: { status: 'open' } });
    await db.$disconnect();
  }, 120_000);

  afterAll(async () => {
    if (api !== undefined && api.exitCode === null) {
      const ended = new Promise((resolve) => api.once('exit', resolve));
      api.kill();
      await ended;
    }
    await onServer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  });

  it('keeps a file that a facilitator adds to evidence, whatever it is', async () => {
    for (const [content, type, filename, kind] of [
      [WEBM, 'audio/webm', 'interview.webm', 'audio'],
      [PDF, 'application/pdf', 'notes.pdf', 'document'],
    ] as const) {
      const { id } = await done<{ id: string }>('POST', `${inSession}/evidence`, facilitator, {
        ...{ evidenceType: 'audio_note', title: filename, content: 'See the file.' },
        attributionMode: 'facilitator_observation',
      });
      const attachment = `${inSession}/evidence/${id}/attachment`;
      const sent = await done<{ kind: string }>(
        'POST',
        attachment,
        facilitator,
        formOf(content, type, filename),
      );
      expect(sent.kind).toBe(kind);
      expect((await bytesOf(`${attachment}/content`)).equals(content)).toBe(true);
    }
  });

  it('keeps what a participant records who has only a link', async () => {
    const link = await done<{ token: string }>('POST', `${inSession}/join-links`, facilitator, {
      governanceMode: 'anonymous',
      expiresInMinutes: 60,
    });
    const { captureToken } = await done<{ captureToken: string }>(
      'POST',
      `/session-join/${link.token}/join`,
      {},
      { clientRequestId: randomUUID() },
    );
    const participant = { 'x-witness-capture-token': captureToken };
    await done('POST', '/participant-capture/consent', participant, {
      categoryDecisions: CATEGORIES.map((category) => ({ category, granted: true })),
    });
    const { evidenceId } = await done<{ evidenceId: string }>(
      'POST',
      '/participant-capture/evidence',
      participant,
      {
        ...{ evidenceType: 'audio_note', title: 'Mine', content: 'See the file.' },
        clientRequestId: randomUUID(),
      },
    );
    const path = `/participant-capture/evidence/${evidenceId}/attachment`;
    const refused = await call('POST', path, {}, formOf(WEBM, 'audio/webm', 'mine.webm'));
    expect(refused.status).toBe(401);
    await done('POST', path, participant, formOf(WEBM, 'audio/webm', 'mine.webm'));
    const kept = await bytesOf(`${inSession}/evidence/${evidenceId}/attachment/content`);
    expect(kept.equals(WEBM)).toBe(true);
  });

  it('keeps a resource with a title alone, and one with every field', async () => {
    const resources = `/workspaces/${workspaceId}/resources`;
    const { id: agendaItemId } = await done<{ id: string }>(
      'POST',
      `/workspaces/${workspaceId}/agenda-items`,
      facilitator,
      { title: 'Opening', sessionId },
    );
    for (const fields of [
      { title: 'Paper' },
      { title: 'Paper', description: 'Handed out', sessionId, agendaItemId },
    ]) {
      const form = formOf(PDF, 'application/pdf', 'paper.pdf');
      for (const [field, value] of Object.entries(fields)) form.append(field, value);
      const { id } = await done<{ id: string }>('POST', `${resources}/file`, facilitator, form);
      expect((await bytesOf(`${resources}/${id}/content`)).equals(PDF)).toBe(true);
    }
  });
});
