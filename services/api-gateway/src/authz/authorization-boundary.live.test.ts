/**
 * The authorisation boundary as a client meets it: the built API runs as its
 * own process and is called over HTTP with real session tokens, so every
 * answer below has passed through the real middleware, guard, policy engine,
 * controller, service and PostgreSQL (ADR-0035).
 *
 * Runs against `dist/`, because Nest's injection needs the decorator metadata
 * only `tsc` emits: build first (`pnpm --filter @witness/api build`). Skips
 * itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type {
  CurrentUserView,
  OperatorHealthView,
  OrganisationInvitationView,
  SignInsView,
  WitnessRole,
  WorkspaceMembershipView,
  WorkspaceProfileView,
} from '@witness/contracts';

import { toActorId } from '@witness/domain';

import { AuthenticationService } from '../authn/authentication.service.js';
import { SessionService } from '../authn/session.service.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { PersonalWorkspacesService } from '../personal-workspaces/personal-workspaces.service.js';
import { liveSession, type LiveSession } from '../../test/live-session.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[authorization-boundary.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[authorization-boundary.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/**
 * Every route, read from the controllers themselves so that one added later is
 * covered without anyone remembering to add it here.
 */
function allRoutes(): { method: string; path: string }[] {
  const root = new URL('../', import.meta.url);
  const routes: { method: string; path: string }[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.controller.ts')) continue;
    const source = readFileSync(new URL(file, root), 'utf8');
    for (const section of source.split(/^@Controller\(/mu).slice(1)) {
      const prefix = /^\s*'([^']*)'/u.exec(section)?.[1] ?? '';
      for (const [, verb, sub] of section.matchAll(
        /^\s+@(Get|Post|Put|Patch|Delete)\((?:'([^']*)')?\)/gmu,
      )) {
        const path = `/${prefix}${sub === undefined ? '' : `/${sub}`}`.replace('/api/v1', '');
        routes.push({ method: verb!.toUpperCase(), path });
      }
    }
  }
  return routes;
}

/** Those that name an organisation or workspace. Operator routes are checked by what they return. */
const scopedRoutes = () =>
  allRoutes().filter(
    ({ path }) => /:(?:organisationId|workspaceId)/u.test(path) && !path.startsWith('/operator/'),
  );

/** Those that take no identifier, so may answer with anything from anywhere. */
const openReads = () =>
  allRoutes().filter(({ method, path }) => method === 'GET' && !path.includes(':'));

const prisma = await connect();

const RECORD = {
  title: 'Boundary check',
  body: 'Synthetic.',
  source: { kind: 'meeting', label: 'Synthetic meeting', occurredAt: '2026-03-14T09:00:00Z' },
};

const PAST = () => new Date(Date.now() - 1_000);

describe.skipIf(prisma === null)('authorisation boundary over HTTP (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const sessions = new SessionService(db);

  const run = randomUUID();
  const orgA = randomUUID();
  const orgB = randomUUID();
  const workspaceA1 = randomUUID();
  const workspaceA2 = randomUUID();
  const workspaceB = randomUUID();
  const workspaceIds = [workspaceA1, workspaceA2, workspaceB];

  const tokens = new Map<string, string>();
  const userIds: string[] = [];
  const personalContainers: string[] = [];
  let api: ChildProcess;
  let output = '';
  let base = '';

  /** Organisation administrator of A, never added to any workspace. */
  let orgAdmin = '';
  /** Second organisation administrator of A. */
  let otherOrgAdmin = '';
  /** Holds an organisation-wide role in A *and* a direct membership of A1. */
  let both = '';
  /** Administrator of A1 only, from outside organisation A. */
  let workspaceAdmin = '';
  /** Knowledge steward of A1 only, from outside organisation A. */
  let steward = '';
  /** Administrator of the unrelated organisation B. */
  let outsider = '';

  async function user(name: string): Promise<string> {
    const id = randomUUID();
    userIds.push(id);
    await db.user.create({
      data: {
        id,
        email: `${name}-${id}@test.example`,
        displayName: `${name} ${id}`,
        accountState: 'active',
      },
    });
    tokens.set(id, (await sessions.issue(id, 30)).token);
    return id;
  }

  /** From here on they are signed in with one of their own. */
  async function personalSignIn(userId: string): Promise<LiveSession> {
    const session = await liveSession(db, userId, {
      email: `personal-${userId}@test.example`,
      personal: true,
    });
    tokens.set(userId, session.token);
    return session;
  }

  async function organisationRole(
    userId: string,
    organisationId: string,
    role: WitnessRole,
    identityLinkId: string | null = null,
  ) {
    await db.organisationMembership.create({
      data: { id: randomUUID(), organisationId, userId, state: 'active', identityLinkId },
    });
    await db.roleAssignment.create({
      data: { id: randomUUID(), scopeType: 'organisation', organisationId, userId, role },
    });
  }

  async function workspaceRole(
    userId: string,
    workspaceId: string,
    role: WitnessRole,
    affiliationType: string | null = null,
  ) {
    await db.workspaceMembership.create({
      data: { id: randomUUID(), workspaceId, userId, state: 'active', affiliationType },
    });
    await db.roleAssignment.create({
      data: { id: randomUUID(), scopeType: 'workspace', workspaceId, userId, role },
    });
  }

  async function membershipId(userId: string, workspaceId: string): Promise<string> {
    const row = await db.workspaceMembership.findUniqueOrThrow({
      where: { workspaceId_userId: { workspaceId, userId } },
    });
    return row.id;
  }

  async function call(userId: string | null, method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: {
        ...(userId === null ? {} : { authorization: `Bearer ${tokens.get(userId)}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as never };
  }
  const status = async (...args: Parameters<typeof call>) => (await call(...args)).status;

  /** Every place a person's workspaces are listed for them. */
  async function visibleWorkspaces(userId: string): Promise<{ me: string[]; list: string[] }> {
    const me = (await call(userId, 'GET', '/me')).body as CurrentUserView;
    const list = (await call(userId, 'GET', '/workspaces')).body as {
      workspaces: { id: string }[];
    };
    return { me: me.workspaces.map((w) => w.id), list: list.workspaces.map((w) => w.id) };
  }

  beforeAll(async () => {
    await db.organisation.createMany({
      data: [
        { id: orgA, name: `Boundary A ${run}` },
        { id: orgB, name: `Boundary B ${run}` },
      ],
    });
    await db.workspace.createMany({
      data: [
        { id: workspaceA1, name: 'A1', organisationId: orgA },
        { id: workspaceA2, name: 'A2', organisationId: orgA },
        { id: workspaceB, name: 'B', organisationId: orgB },
      ],
    });

    orgAdmin = await user('org-admin');
    otherOrgAdmin = await user('other-org-admin');
    both = await user('both');
    workspaceAdmin = await user('workspace-admin');
    steward = await user('steward');
    outsider = await user('outsider');

    await organisationRole(orgAdmin, orgA, 'admin');
    await organisationRole(otherOrgAdmin, orgA, 'admin');
    await organisationRole(both, orgA, 'facilitator');
    await organisationRole(outsider, orgB, 'admin');
    await workspaceRole(both, workspaceA1, 'reviewer');
    await workspaceRole(workspaceAdmin, workspaceA1, 'admin', 'independent');
    await workspaceRole(steward, workspaceA1, 'steward', 'independent');

    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    api = spawn(process.execPath, [fileURLToPath(new URL('../../dist/main.js', import.meta.url))], {
      env: {
        ...process.env,
        WITNESS_API_PORT: String(port),
        WITNESS_DEPLOYMENT_PROFILE: 'development',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    api.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    api.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (api.exitCode !== null) break;
      const ready = await fetch(`${base}/health`).then(
        (r) => r.ok,
        () => false,
      );
      if (ready) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`The built API did not start. Build it first. Output:\n${output}`);
  });

  afterAll(async () => {
    api?.kill();
    const records = await db.record.findMany({ where: { workspaceId: { in: workspaceIds } } });
    const memberships = await db.workspaceMembership.findMany({
      where: { workspaceId: { in: workspaceIds } },
    });
    const actors = { subject: { in: userIds.map((id) => `user:${id}`) } };
    await db.auditEvent.deleteMany({ where: { actor: actors } });
    await db.invitationNotification.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceInvitation.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
    await db.identityLink.deleteMany({ where: { userId: { in: userIds } } });
    await db.auditEvent.deleteMany({
      where: { subjectId: { in: [...records, ...memberships].map((row) => row.id) } },
    });
    const inside = { workspaceId: { in: workspaceIds } };
    const erasures = await db.erasure.findMany({ where: inside, select: { id: true } });
    const erasureId = { in: erasures.map(({ id }) => id) };
    await db.auditEvent.deleteMany({ where: { OR: [{ erasureId }, { subjectId: erasureId }] } });
    await db.erasure.deleteMany({ where: inside });
    await db.coDesignSession.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
    await db.record.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
    await db.source.deleteMany({ where: { id: { in: records.map((r) => r.sourceId) } } });
    await db.roleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspaceMembership.deleteMany({ where: { workspaceId: { in: workspaceIds } } });
    await db.organisationMembership.deleteMany({ where: { userId: { in: userIds } } });
    await db.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    const containers = { organisationId: { in: personalContainers } };
    await db.subscription.deleteMany({ where: containers });
    await db.billingAccount.deleteMany({ where: containers });
    await db.organisation.deleteMany({
      where: { id: { in: [orgA, orgB, ...personalContainers] } },
    });
    await db.authSession.deleteMany({ where: { userId: { in: userIds } } });
    await db.identityLink.deleteMany({ where: { userId: { in: userIds } } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.workspaceMembership.updateMany({
      where: { workspaceId: { in: workspaceIds } },
      data: { state: 'active', expiresAt: null },
    });
    await db.workspaceMembership.deleteMany({ where: { userId: { in: [orgAdmin] } } });
  });

  it('refuses a caller with no session, and the retired unscoped records route', async () => {
    expect(await status(null, 'GET', `/workspaces/${workspaceA1}/records`)).toBe(401);
    expect(await status(orgAdmin, 'GET', '/records')).toBe(404);
    expect(await status(orgAdmin, 'POST', '/records', RECORD)).toBe(404);
  });

  it('ATTACK — an administrator of another organisation reaches nothing', async () => {
    for (const [method, path, body] of [
      ['GET', `/workspaces/${workspaceA1}`, undefined],
      ['GET', `/workspaces/${workspaceA1}/records`, undefined],
      ['POST', `/workspaces/${workspaceA1}/records`, RECORD],
      ['GET', `/workspaces/${workspaceA1}/memberships`, undefined],
      ['GET', `/workspaces/${workspaceA1}/sessions`, undefined],
      ['GET', `/organisations/${orgA}/memberships`, undefined],
    ] as const) {
      expect([path, await status(outsider, method, path, body)]).toEqual([path, 403]);
    }
    expect(await visibleWorkspaces(outsider)).toEqual({ me: [workspaceB], list: [workspaceB] });
  });

  it('ATTACK — naming your own organisation beside another organisation’s workspace grants nothing', async () => {
    for (const resource of ['domains', 'entities', 'candidates', 'graph/search?q=a']) {
      const path = `/organisations/${orgB}/workspaces/${workspaceA1}/knowledge/${resource}`;
      expect([path, await status(outsider, 'GET', path)]).toEqual([path, 403]);
    }
    const own = `/organisations/${orgB}/workspaces/${workspaceB}/knowledge/domains`;
    expect(await status(outsider, 'GET', own)).toBe(200);
  });

  it('a workspace steward from outside the organisation works in that workspace’s knowledge only', async () => {
    const path = (workspaceId: string) =>
      `/organisations/${orgA}/workspaces/${workspaceId}/knowledge/domains`;
    expect(await status(steward, 'GET', path(workspaceA1))).toBe(200);
    expect(await status(steward, 'GET', path(workspaceA2))).toBe(403);
    expect(await status(steward, 'GET', `/organisations/${orgA}/memberships`)).toBe(403);
  });

  it('ATTACK — provenance is not reachable through a workspace the item is not in', async () => {
    const base = `/organisations/${orgA}/workspaces/${workspaceA1}/knowledge/graph`;
    for (const path of [
      `${base}/entities/${randomUUID()}/provenance`,
      `${base}/entities/${randomUUID()}/neighbourhood`,
      `${base}/relationships/${randomUUID()}/provenance`,
    ]) {
      expect([path, await status(steward, 'GET', path)]).toEqual([path, 404]);
    }
  });

  it('ATTACK — signing in through one organisation opens nothing in another whose invitation is on hold', async () => {
    const invitee = await user('invitee');
    await organisationRole(invitee, orgB, 'reader');
    await organisationRole(invitee, orgA, 'admin');
    await workspaceRole(invitee, workspaceA2, 'admin');
    const membership = { organisationId_userId: { organisationId: orgA, userId: invitee } };
    await db.organisationMembership.update({ where: membership, data: { state: 'on_hold' } });

    for (const path of [
      `/organisations/${orgA}/memberships`,
      `/organisations/${orgA}/users/pending`,
      `/workspaces/${workspaceA1}`,
      `/workspaces/${workspaceA1}/records`,
      `/workspaces/${workspaceA2}`,
      `/workspaces/${workspaceA2}/records`,
      `/workspaces/${workspaceA2}/memberships`,
      `/organisations/${orgA}/workspaces/${workspaceA1}/knowledge/domains`,
      `/organisations/${orgA}/workspaces/${workspaceA1}/knowledge/graph/search?q=a`,
    ]) {
      expect([path, await status(invitee, 'GET', path)]).toEqual([path, 403]);
    }
    const { id } = await db.organisationMembership.findUniqueOrThrow({ where: membership });
    expect(
      await status(invitee, 'POST', `/organisations/${orgA}/memberships/${id}/status`, {
        action: 'activate',
      }),
    ).toBe(403);

    // Everything about the organisation that does stand works, and only that.
    expect(await status(invitee, 'GET', `/workspaces/${workspaceB}`)).toBe(200);
    expect(await visibleWorkspaces(invitee)).toEqual({ me: [workspaceB], list: [workspaceB] });
    const me = (await call(invitee, 'GET', '/me')).body as CurrentUserView;
    expect(JSON.stringify(me)).not.toContain(orgA);
    const organisations = (await call(invitee, 'GET', '/organisations')).body as {
      organisations: { id: string }[];
    };
    expect(organisations.organisations.map((o) => o.id)).toEqual([orgB]);
  });

  it('ATTACK — nobody but its owner reaches a personal workspace, by any route there is', async () => {
    const owner = await user('owner');
    await personalSignIn(owner);
    await organisationRole(owner, orgA, 'reader');
    const platformAdmin = await user('platform-admin');
    await db.roleAssignment.create({
      data: { id: randomUUID(), scopeType: 'platform', userId: platformAdmin, role: 'admin' },
    });
    expect((await call(owner, 'POST', '/me/personal-workspace')).status).toBeLessThan(300);
    const container = await db.organisation.findUniqueOrThrow({
      where: { personalOwnerId: owner },
      include: { workspaces: true },
    });
    const personal = container.workspaces[0]!.id;
    personalContainers.push(container.id);
    workspaceIds.push(personal);
    const own = await call(owner, 'POST', `/workspaces/${personal}/records`, RECORD);
    expect(own.status).toBe(201);

    // Failed background work, which the operator's health page reports on.
    const secret = `private-${randomUUID()}`;
    const placed = { organisationId: container.id, workspaceId: personal };
    const { id: sessionId } = await db.coDesignSession.create({
      data: {
        ...placed,
        id: randomUUID(),
        title: secret,
        purpose: secret,
        sessionType: 'interview',
        deliveryMode: 'in_person',
        status: 'open',
        participantVisibility: 'visible',
        primaryFacilitatorId: owner,
      },
    });
    const { id: evidenceId } = await db.evidence.create({
      data: {
        ...placed,
        id: randomUUID(),
        sessionId,
        evidenceType: 'audio',
        title: secret,
        content: secret,
        capturedAt: new Date(),
        attributionMode: 'unattributed',
        identityVisibility: 'hidden',
      },
    });
    const failed = { status: 'failed', failureReason: secret };
    await db.transcript.create({
      data: { ...failed, id: randomUUID(), evidenceId, attachmentId: randomUUID() },
    });
    await db.sessionSummary.create({ data: { ...failed, id: randomUUID(), sessionId } });
    const { id: recordId } = own.body as { id: string };
    const actor = await db.actor.findFirstOrThrow({
      where: { capturedRecords: { some: { id: recordId } } },
    });
    const { id: reportId } = await db.report.create({
      data: {
        ...placed,
        id: randomUUID(),
        sessionId,
        title: secret,
        purpose: secret,
        createdById: actor.id,
      },
    });

    const routes = scopedRoutes().map(({ method, path }) => ({
      method,
      path: path
        .replace(':organisationId', container.id)
        .replace(':workspaceId', personal)
        .replace(/:\w+/gu, () => randomUUID()),
    }));
    // Search, graph, evidence and attachments, reports, consent and the rest.
    expect(routes.length).toBeGreaterThan(150);

    // Billing and storage limits are the platform's to run, and hold no content.
    const platformOnly = /^\/organisations\/[^/]+\/(?:invoices\/|storage-quota$)/u;
    const everyoneElse = { employer: orgAdmin, otherInstitution: outsider, platformAdmin };

    // The same private things, asked for through a workspace the caller runs.
    const borrowed: Record<string, string> = { sessionId, evidenceId, reportId, recordId };
    const through = scopedRoutes().flatMap(({ method, path }) => {
      const names = [...path.matchAll(/:(\w+)/gu)].map(([, name]) => name!);
      if (path.includes('/records/:id')) names.push('recordId');
      if (!names.some((name) => name in borrowed)) return [];
      return [
        {
          method,
          path: path
            .replace('/records/:id', `/records/${recordId}`)
            .replace(':organisationId', orgB)
            .replace(':workspaceId', workspaceB)
            .replace(/:(\w+)/gu, (_all, name: string) => borrowed[name] ?? randomUUID()),
        },
      ];
    });
    expect(through.length).toBeGreaterThan(80);
    const sweep = async () => {
      const reached: string[] = [];
      for (const [who, id] of Object.entries(everyoneElse)) {
        for (const { method, path } of routes) {
          if (id === platformAdmin && platformOnly.test(path)) continue;
          const code = await status(id, method, path, method === 'GET' ? undefined : {});
          if (code !== 403) reached.push(`${who} ${method} ${path} ${code}`);
        }
        for (const { path } of openReads()) {
          const response = await fetch(`${base}/api/v1${path}`, {
            headers: { authorization: `Bearer ${tokens.get(id)}` },
            redirect: 'manual',
          });
          const text = await response.text();
          for (const trace of [secret, container.id, personal, sessionId]) {
            if (text.includes(trace)) reached.push(`${who} GET ${path} shows ${trace}`);
          }
        }
      }
      for (const { method, path } of through) {
        const { status: code, body } = await call(
          outsider,
          method,
          path,
          method === 'GET' ? undefined : {},
        );
        if (method !== 'GET' && code < 300) reached.push(`borrowed ${method} ${path} ${code}`);
        if (JSON.stringify(body).includes(secret)) reached.push(`borrowed ${method} ${path}`);
      }
      // Nor does any of it reach the logs.
      if (output.includes(secret)) reached.push('server log');
      return reached;
    };
    expect(await sweep()).toEqual([]);
    // The operator still learns that something failed, only not whose or what.
    expect(openReads().map(({ path }) => path)).toContain('/operator/health');
    const health = (await call(platformAdmin, 'GET', '/operator/health'))
      .body as OperatorHealthView;
    expect(health.transcription.count).toBeGreaterThan(0);
    expect(health.summaries.count).toBeGreaterThan(0);

    // The employer lets them go: nothing here changes, for them or for it.
    const { id: membership } = await db.organisationMembership.findUniqueOrThrow({
      where: { organisationId_userId: { organisationId: orgA, userId: owner } },
    });
    expect(
      await status(orgAdmin, 'POST', `/organisations/${orgA}/memberships/${membership}/status`, {
        action: 'revoke',
      }),
    ).toBeLessThan(300);
    expect(await sweep()).toEqual([]);
    expect(await status(owner, 'GET', `/workspaces/${personal}/records/${recordId}`)).toBe(200);
    expect(await status(owner, 'GET', `/workspaces/${personal}/search?q=synthetic`)).toBe(200);
    expect(await status(owner, 'GET', `/workspaces/${workspaceA1}/records/${recordId}`)).toBe(403);
    expect(await visibleWorkspaces(owner)).toEqual({ me: [personal], list: [personal] });
  }, 60_000);

  it.each([
    ['named', 'visible_to_all_participants', true],
    ['named', 'facilitators_only', false],
    ['pseudonymous', 'visible_to_all_participants', false],
    ['pseudonymous', 'facilitators_only', false],
    ['anonymous', 'visible_to_all_participants', false],
    ['anonymous', 'facilitators_only', false],
  ])(
    'a %s participant, %s: a reader learns their account (%s) from neither item nor history',
    async (identityMode, identityVisibility, mayKnow) => {
      const reader = await user('history-reader');
      await organisationRole(reader, orgA, 'reader');
      const [sessionId, participantId, evidenceId] = [randomUUID(), randomUUID(), randomUUID()];
      const scope = { organisationId: orgA, workspaceId: workspaceA1 };
      const account = `account-${randomUUID()}`;
      // The database refuses an account for an anonymous participant.
      const linkedUserId = identityMode === 'anonymous' ? null : outsider;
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
          primaryFacilitatorId: orgAdmin,
        },
      });
      await db.sessionParticipant.create({
        data: {
          ...scope,
          id: participantId,
          sessionId,
          linkedUserId,
          displayName: 'Shown name',
          participantType: 'community_member',
          participationMode: 'in_person',
          identityMode,
          identityVisibility,
          invitationStatus: 'accepted',
          attendanceStatus: 'present',
        },
      });
      await db.evidence.create({
        data: {
          ...scope,
          id: evidenceId,
          sessionId,
          evidenceType: 'statement',
          title: 'Said in confidence',
          content: 'What was said',
          capturedAt: new Date(),
          sourceParticipantId: participantId,
          attributionMode: 'anonymous',
          identityVisibility: 'visible',
        },
      });
      const self = await db.actor.upsert({
        where: { subject: `user:${outsider}` },
        create: {
          id: randomUUID(),
          subject: `user:${outsider}`,
          kind: 'human',
          displayName: account,
        },
        update: { displayName: account },
      });
      const actor = { id: toActorId(self.id), kind: 'human', displayName: account } as const;
      const stored = await db.$transaction(async (tx) => {
        const at = new Date();
        const metadata = { sourceParticipantId: participantId };
        await appendAuditEvent(
          tx,
          'evidence',
          evidenceId,
          { action: 'evidence.captured', actor, metadata },
          at,
        );
        if (linkedUserId !== null) {
          await appendAuditEvent(
            tx,
            'session_participant',
            participantId,
            {
              action: 'session_participant.linked_user_changed',
              actor,
              metadata: { from: '', to: linkedUserId },
            },
            at,
          );
        }
        return tx.auditEvent.findMany({
          where: { subjectId: { in: [evidenceId, participantId] } },
          orderBy: { sequence: 'asc' },
        });
      });

      const session = `/workspaces/${workspaceA1}/sessions/${sessionId}`;
      const read = async (who: string, path: string) => {
        const { status: code, body } = await call(who, 'GET', `${session}${path}`);
        expect(code).toBe(200);
        return JSON.stringify(body);
      };
      const evidence = `/evidence/${evidenceId}`;
      const participant = `/participants/${participantId}`;

      // Not even a facilitator learns from it who gave anonymous evidence.
      for (const who of [reader, orgAdmin]) {
        for (const path of [evidence, `${evidence}/history`]) {
          expect(await read(who, path)).not.toContain(participantId);
        }
      }
      expect((await read(reader, participant)).includes(outsider)).toBe(mayKnow);
      const history = await read(reader, `${participant}/history`);
      expect(history).not.toContain(outsider);
      if (!mayKnow) {
        expect(history).not.toContain(account);
        expect(history).not.toContain(self.id);
      }
      // Those who manage participants still see which account it is.
      if (linkedUserId !== null) {
        expect(await read(orgAdmin, `${participant}/history`)).toContain(outsider);
      }
      // What is stored, and what its hash covers, is untouched.
      expect(
        await db.auditEvent.findMany({
          where: { subjectId: { in: [evidenceId, participantId] } },
          orderBy: { sequence: 'asc' },
        }),
      ).toEqual(stored);
    },
  );

  it('only an administrator takes away a workspace or an organisation, and only their own', async () => {
    const [workspaceAdmin, contributor, reviewer, barred, platformAdmin] = [
      await user('export-workspace-admin'),
      await user('export-contributor'),
      await user('export-reviewer'),
      await user('export-barred'),
      await user('export-platform-admin'),
    ];
    await workspaceRole(workspaceAdmin, workspaceA1, 'admin', 'independent');
    await organisationRole(contributor, orgA, 'contributor');
    await organisationRole(reviewer, orgA, 'reviewer');
    await organisationRole(barred, orgA, 'admin');
    await db.workspaceMembership.create({
      data: { id: randomUUID(), workspaceId: workspaceA1, userId: barred, state: 'revoked' },
    });
    await db.roleAssignment.create({
      data: { id: randomUUID(), scopeType: 'platform', userId: platformAdmin, role: 'admin' },
    });
    const download = async (id: string | null, path: string) => {
      const response = await fetch(`${base}/api/v1${path}/export`, {
        headers: id === null ? {} : { authorization: `Bearer ${tokens.get(id)}` },
      });
      return { response, text: await response.text() };
    };

    const [a1, a2, a] = [
      `/workspaces/${workspaceA1}`,
      `/workspaces/${workspaceA2}`,
      `/organisations/${orgA}`,
    ];
    for (const [who, path, expected] of [
      [workspaceAdmin, a1, 200],
      [orgAdmin, a2, 200],
      [orgAdmin, a, 200],
      [workspaceAdmin, a2, 403],
      [workspaceAdmin, a, 403],
      [contributor, a1, 403],
      [contributor, a, 403],
      [reviewer, a1, 403],
      [reviewer, a, 403],
      [barred, a1, 403],
      [outsider, a1, 403],
      [outsider, a, 403],
      [platformAdmin, a1, 403],
      [platformAdmin, a, 403],
      [null, a1, 401],
      [null, a, 401],
    ] as const) {
      const { response, text } = await download(who, path);
      expect(response.status, `${who} ${path}`).toBe(expected);
      expect(text.startsWith('PK')).toBe(expected === 200);
      if (expected !== 200) continue;
      expect(response.headers.get('content-type')).toBe('application/zip');
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('content-disposition')).toMatch(/^attachment;/u);
      expect(text).not.toContain(workspaceB);
    }

    // Barred from one workspace: the organisation's copy goes without it, and says so.
    const { text } = await download(barred, a);
    expect(text).toContain(workspaceA2);
    expect(text).not.toContain(`workspaces/${workspaceA1}/`);
    expect(text).toContain('"workspacesNotIncluded": 1');
  });

  it('a record is 404 through any workspace but its own, even one the caller may use', async () => {
    const created = await call(both, 'POST', `/workspaces/${workspaceA1}/records`, RECORD);
    expect(created.status).toBe(201);
    const { id } = created.body as { id: string };

    expect(await status(both, 'GET', `/workspaces/${workspaceA1}/records/${id}`)).toBe(200);
    expect(await status(both, 'GET', `/workspaces/${workspaceA2}/records/${id}`)).toBe(404);
    expect(await status(outsider, 'GET', `/workspaces/${workspaceB}/records/${id}`)).toBe(404);
    expect(
      await status(outsider, 'POST', `/workspaces/${workspaceB}/records/${id}/review`, {
        action: 'submit',
      }),
    ).toBe(404);
  });

  it.each([
    ['suspended', () => ({ state: 'suspended' })],
    ['revoked', () => ({ state: 'revoked' })],
    ['expired', () => ({ expiresAt: PAST() })],
  ])(
    'ATTACK — a %s member does not get back in through their organisation role',
    async (_name, change) => {
      expect(await status(both, 'GET', `/workspaces/${workspaceA1}/records`)).toBe(200);
      expect((await visibleWorkspaces(both)).me.sort()).toEqual([workspaceA1, workspaceA2].sort());

      await db.workspaceMembership.update({
        where: { workspaceId_userId: { workspaceId: workspaceA1, userId: both } },
        data: change(),
      });

      for (const path of [
        `/workspaces/${workspaceA1}`,
        `/workspaces/${workspaceA1}/records`,
        `/workspaces/${workspaceA1}/sessions`,
        `/organisations/${orgA}/workspaces/${workspaceA1}/knowledge/domains`,
      ]) {
        expect([path, await status(both, 'GET', path)]).toEqual([path, 403]);
      }

      // Only that workspace closes: the organisation role still works elsewhere.
      expect(await visibleWorkspaces(both)).toEqual({ me: [workspaceA2], list: [workspaceA2] });
      expect(await status(both, 'GET', `/workspaces/${workspaceA2}/records`)).toBe(200);
    },
  );

  it('sign-ins are listed and changed only by the person whose they are', async () => {
    const [owner, other] = [await user('owner'), await user('other')];
    const [kept, spare] = [randomUUID(), randomUUID()];
    await db.identityLink.createMany({
      data: [kept, spare].map((id) => ({
        id,
        userId: owner,
        provider: 'keycloak',
        providerSubject: id,
        email: `${id}@test.example`,
        linkedAt: new Date(),
      })),
    });
    // Signed in from the one kept, but too long ago to change anything.
    const recent = { userId: owner, identityLinkId: null };
    await db.authSession.updateMany({ where: recent, data: { identityLinkId: kept } });
    const ids = async (id: string) =>
      ((await call(id, 'GET', '/me/sign-ins')).body as SignInsView).signIns.map((s) => s.id);
    expect((await ids(owner)).sort()).toEqual([kept, spare].sort());
    const adding = { personal: 'new' };
    expect(await status(owner, 'POST', '/me/sign-ins', adding)).toBe(403);
    const notified = { signInId: spare };
    expect(await status(owner, 'PUT', '/me/sign-ins/notified', notified)).toBe(403);
    expect(await status(owner, 'DELETE', `/me/sign-ins/${spare}`)).toBe(403);

    for (const id of [owner, other, orgAdmin]) {
      await db.authSession.updateMany({
        where: { userId: id },
        data: { authenticatedAt: new Date() },
      });
    }
    // An administrator's own list never has it, and naming it finds nothing.
    for (const id of [other, orgAdmin]) {
      expect(await ids(id)).toEqual([]);
      expect(await status(id, 'DELETE', `/me/sign-ins/${spare}`)).toBe(404);
      expect(await status(id, 'PUT', '/me/sign-ins/notified', notified)).toBe(404);
    }
    // Which one is personal has to be said.
    expect(await status(owner, 'POST', '/me/sign-ins', {})).toBe(400);
    expect(await status(owner, 'POST', '/me/sign-ins', adding)).toBe(200);
    expect(await status(owner, 'DELETE', `/me/sign-ins/${spare}`)).toBe(200);
    expect(await ids(owner)).toEqual([kept]);

    await db.user.update({ where: { id: owner }, data: { accountState: 'suspended' } });
    expect(await status(owner, 'GET', '/me/sign-ins')).toBe(403);
    expect((await fetch(`${base}/api/v1/me/sign-ins`)).status).toBe(401);
  });

  describe('a work sign-in, which an employer may control', () => {
    const code = (body: unknown) => (body as { error?: { code?: string } } | null)?.error?.code;
    /** With a session named outright, since one person has several here. */
    async function using(token: string, method: string, path: string, body?: unknown) {
      const key = `session-${token}`;
      tokens.set(key, token);
      return call(key, method, path, body);
    }
    /**
     * The whole round trip over HTTP, from a page of ours or from the provider's,
     * as whoever the development provider is told it is.
     */
    async function atProvider(from: string, subject: string, email: string, token?: string) {
      const follow = async (url: string) => {
        const response = await fetch(url, {
          redirect: 'manual',
          headers: token === undefined ? {} : { cookie: `witness_session=${token}` },
        });
        return { to: response.headers.get('location')!, headers: response.headers };
      };
      const begun = from.startsWith('/') ? (await follow(`${base}/api/v1${from}`)).to : from;
      const provider = new URL(begun);
      provider.searchParams.set('subject', subject);
      provider.searchParams.set('email', email);
      const { to, headers } = await follow((await follow(provider.toString())).to);
      const cookie = /^witness_session=([^;]+)/u.exec(headers.get('set-cookie') ?? '')?.[1];
      const { pathname, search } = new URL(to);
      return { to: `${pathname}${search}`, cookie: cookie ?? null };
    }
    /** What is private to the account as a whole, and the bodies that would be accepted. */
    const privateRoutes = (recordId: string) =>
      [
        ['POST', '/me/personal-workspace', undefined],
        ['GET', '/me/export', undefined],
        ['GET', '/me/personal-workspace/retention', undefined],
        ['PUT', '/me/personal-workspace/retention', { months: 1 }],
        ['GET', `/me/personal-workspace/items/record/${recordId}/erasure`, undefined],
        [
          'POST',
          `/me/personal-workspace/items/record/${recordId}/erasure`,
          { plan: '0'.repeat(64) },
        ],
      ] as const;
    const accountRoutes = (signInId: string) =>
      [
        ['PATCH', '/me', { bio: 'Written by an employer' }],
        ['POST', '/me/sign-ins', { personal: 'new' }],
        ['PUT', '/me/sign-ins/personal', { controlledByMeAlone: true }],
        ['PUT', '/me/sign-ins/notified', { signInId }],
        ['DELETE', `/me/sign-ins/${signInId}`, undefined],
      ] as const;

    /** Somebody with a personal workspace that already has a record in it. */
    async function withPersonalWorkspace(name: string) {
      const id = await user(name);
      await new PersonalWorkspacesService(db).ensure({ id, displayName: name });
      const container = await db.organisation.findUniqueOrThrow({
        where: { personalOwnerId: id },
        include: { workspaces: true },
      });
      const personal = container.workspaces[0]!.id;
      personalContainers.push(container.id);
      workspaceIds.push(personal);
      const secret = `private-${randomUUID()}`;
      const actor = await db.actor.upsert({
        where: { subject: `user:${id}` },
        create: { id: randomUUID(), subject: `user:${id}`, kind: 'human', displayName: name },
        update: {},
      });
      const { id: sourceId } = await db.source.create({
        data: { id: randomUUID(), kind: 'meeting', label: secret, occurredAt: new Date() },
      });
      const { id: recordId } = await db.record.create({
        data: {
          id: randomUUID(),
          workspaceId: personal,
          title: secret,
          body: secret,
          reviewState: 'draft',
          sourceId,
          capturedById: actor.id,
          capturedAt: new Date(),
        },
      });
      return { id, containerId: container.id, personal, secret, recordId };
    }

    it('ATTACK — reaches nothing private and no other institution, by any route there is', async () => {
      const owner = await withPersonalWorkspace('two-sign-ins');
      const work = await liveSession(db, owner.id, { email: `work-${owner.id}@test.example` });
      // Open before there was a personal one, as an employer's would be.
      const home = await liveSession(db, owner.id, {
        email: `home-${owner.id}@home.example`,
        personal: true,
      });
      await organisationRole(owner.id, orgA, 'admin', work.signInId);
      await organisationRole(owner.id, orgB, 'admin', home.signInId);
      await workspaceRole(owner.id, workspaceB, 'admin');
      await db.roleAssignment.create({
        data: { id: randomUUID(), scopeType: 'platform', userId: owner.id, role: 'admin' },
      });

      // Every scoped route, for the personal workspace and for the other institution.
      const reached: string[] = [];
      for (const [organisationId, workspaceId] of [
        [owner.containerId, owner.personal],
        [orgB, workspaceB],
      ] as const) {
        const routes = scopedRoutes();
        expect(routes.length).toBeGreaterThan(150);
        for (const { method, path } of routes) {
          const named = path
            .replace(':organisationId', organisationId)
            .replace(':workspaceId', workspaceId)
            .replace('/records/:id', `/records/${owner.recordId}`)
            .replace(/:\w+/gu, () => randomUUID());
          const response = await using(
            work.token,
            method,
            named,
            method === 'GET' ? undefined : {},
          );
          if (response.status !== 403) reached.push(`${method} ${named} ${response.status}`);
        }
      }
      // Every route that names nothing, for a trace of either.
      const traces = [owner.secret, owner.containerId, owner.personal, orgB, workspaceB, 'home-'];
      for (const { path } of openReads()) {
        const response = await fetch(`${base}/api/v1${path}`, {
          headers: { authorization: `Bearer ${work.token}` },
          redirect: 'manual',
        });
        const text = await response.text();
        for (const trace of traces) if (text.includes(trace)) reached.push(`${path} has ${trace}`);
      }
      expect(reached).toEqual([]);
      for (const [method, path, body] of [
        ...privateRoutes(owner.recordId),
        ...accountRoutes(home.signInId),
      ]) {
        const response = await using(work.token, method, path, body);
        expect([path, response.status, code(response.body)]).toEqual([
          path,
          403,
          'USE_PERSONAL_SIGN_IN',
        ]);
      }
      expect((await using(work.token, 'GET', '/operator/health')).status).toBe(403);
      expect((await using(work.token, 'GET', '/me')).body).toMatchObject({
        personalAccess: 'use_personal_sign_in',
        operatorAccess: false,
        email: `work-${owner.id}@test.example`,
        addresses: [`work-${owner.id}@test.example`],
      });
      // It is told of no other sign-in, only that it is not enough.
      const list = (await using(work.token, 'GET', '/me/sign-ins')).body as SignInsView;
      expect(list).toMatchObject({ readOnly: true, signIns: [{ id: work.signInId }] });
      expect(list.signIns).toHaveLength(1);

      // The work it was given is untouched.
      for (const path of [
        `/organisations/${orgA}/memberships`,
        `/workspaces/${workspaceA1}/records`,
      ])
        expect([path, (await using(work.token, 'GET', path)).status]).toEqual([path, 200]);

      // The owner's own reaches all of it.
      for (const path of [
        `/workspaces/${owner.personal}/records/${owner.recordId}`,
        `/workspaces/${workspaceB}/records`,
        `/workspaces/${workspaceA1}/records`,
        '/me/export',
        '/operator/health',
      ]) {
        const { status: answer } = await fetch(`${base}/api/v1${path}`, {
          headers: { authorization: `Bearer ${home.token}` },
        });
        expect([path, answer]).toEqual([path, 200]);
      }
      expect((await using(home.token, 'GET', '/me')).body).toMatchObject({
        personalAccess: 'open',
        operatorAccess: true,
      });
      expect(output).not.toContain(owner.secret);
    }, 60_000);

    it('keeps what is private, unopened, until its owner has a sign-in of their own', async () => {
      const owner = await withPersonalWorkspace('work-only');
      const work = await liveSession(db, owner.id, { email: `work-${owner.id}@test.example` });
      await organisationRole(owner.id, orgA, 'reader', work.signInId);
      for (const [method, path, body] of privateRoutes(owner.recordId)) {
        const response = await using(work.token, method, path, body);
        expect([path, response.status, code(response.body)]).toEqual([
          path,
          403,
          'PERSONAL_SIGN_IN_NEEDED',
        ]);
      }
      const inside = `/workspaces/${owner.personal}/records/${owner.recordId}`;
      expect((await using(work.token, 'GET', inside)).status).toBe(403);
      const me = (await using(work.token, 'GET', '/me')).body as CurrentUserView;
      expect(me.personalAccess).toBe('set_up_personal_sign_in');
      expect(JSON.stringify(me)).not.toContain(owner.personal);
      expect((await using(work.token, 'GET', `/workspaces/${workspaceA1}/records`)).status).toBe(
        200,
      );

      // An organisation added them through this one, so saying it is theirs is not enough.
      const personal = '/me/sign-ins/personal';
      expect((await using(work.token, 'GET', '/me/sign-ins')).body).toMatchObject({
        mayConfirmPersonal: false,
      });
      const claimed = await using(work.token, 'PUT', personal, { controlledByMeAlone: true });
      expect([claimed.status, code(claimed.body)]).toEqual([409, 'SEPARATE_SIGN_IN_NEEDED']);

      const home = await liveSession(db, owner.id, {
        email: `home-${owner.id}@home.example`,
        personal: true,
      });
      const kept = await using(home.token, 'GET', inside);
      expect(kept).toMatchObject({ status: 200, body: { title: owner.secret } });
      expect((await using(work.token, 'GET', inside)).status).toBe(403);
    });

    it('may be called personal by someone no organisation added through it, once they say so', async () => {
      const owner = await withPersonalWorkspace('on-their-own');
      const only = await liveSession(db, owner.id, { email: `only-${owner.id}@test.example` });
      const personal = '/me/sign-ins/personal';
      const inside = `/workspaces/${owner.personal}/records/${owner.recordId}`;
      for (const body of [{}, { controlledByMeAlone: false }]) {
        expect((await using(only.token, 'PUT', personal, body)).status).toBe(400);
      }
      expect((await using(only.token, 'GET', inside)).status).toBe(403);
      const said = await using(only.token, 'PUT', personal, { controlledByMeAlone: true });
      expect(said).toMatchObject({ status: 200, body: { signIns: [{ personal: true }] } });
      expect((await using(only.token, 'GET', inside)).status).toBe(200);
      const events = await db.auditEvent.findMany({ where: { subjectId: owner.id } });
      expect(events.map((event) => event.action)).toEqual(['identity_link.marked_personal']);
    });

    it('ATTACK — a personal one that is no longer separate from work opens nothing private', async () => {
      const owner = await withPersonalWorkspace('lapsed');
      const work = await liveSession(db, owner.id, { email: `work-${owner.id}@test.example` });
      const home = await liveSession(db, owner.id, { personal: true });
      await organisationRole(owner.id, orgA, 'reader', work.signInId);
      const inside = `/workspaces/${owner.personal}/records/${owner.recordId}`;
      expect((await using(home.token, 'GET', inside)).status).toBe(200);

      const { providerSubject } = await db.identityLink.findUniqueOrThrow({
        where: { id: home.signInId },
      });
      const other = `another-${owner.id}@test.example`;
      const { cookie } = await atProvider('/auth/login', providerSubject, other);
      for (const token of [home.token, cookie!]) {
        for (const [method, path, body] of [
          ...privateRoutes(owner.recordId),
          ['GET', inside, undefined] as const,
        ]) {
          const answer = await using(token, method, path, body);
          expect([path, answer.status]).toEqual([path, 403]);
          if (path !== inside) expect(code(answer.body)).toBe('PERSONAL_ADDRESS_NEEDED');
        }
        for (const [method, path, body] of accountRoutes(work.signInId)) {
          expect([path, (await using(token, method, path, body)).status]).toEqual([path, 403]);
        }
        expect((await using(token, 'GET', '/me')).body).toMatchObject({
          personalAccess: 'verify_personal_address',
          addresses: [],
        });
        // Nor what was given to the work one.
        expect((await using(token, 'GET', `/workspaces/${workspaceA1}/records`)).status).toBe(403);
      }
      // Work gains nothing by it, and keeps what it was given.
      expect((await using(work.token, 'GET', inside)).status).toBe(403);
      expect((await using(work.token, 'GET', `/workspaces/${workspaceA1}/records`)).status).toBe(
        200,
      );

      await atProvider('/auth/login', providerSubject, `home-${owner.id}@home.example`);
      expect((await using(home.token, 'GET', inside)).status).toBe(200);
    });

    it('ATTACK — an identity taken off an account opens nothing again, invited or not', async () => {
      const owner = await withPersonalWorkspace('retired');
      const address = `work-${owner.id}@test.example`;
      const work = await liveSession(db, owner.id, { email: address });
      const home = await liveSession(db, owner.id, { personal: true });
      const { providerSubject } = await db.identityLink.findUniqueOrThrow({
        where: { id: work.signInId },
      });
      expect((await atProvider('/auth/login', providerSubject, address)).cookie).not.toBeNull();
      expect((await using(home.token, 'DELETE', `/me/sign-ins/${work.signInId}`)).status).toBe(200);
      expect((await using(work.token, 'GET', '/me')).status).toBe(401);
      const refused = { cookie: null, to: '/auth/error?reason=identity_retired' };
      expect(await atProvider('/auth/login', providerSubject, address)).toEqual(refused);

      const invite = () =>
        call(orgAdmin, 'POST', `/organisations/${orgA}/users`, {
          email: address,
          displayName: 'New starter',
          role: 'reader',
        });
      const early = await invite();
      expect([early.status, code(early.body)]).toEqual([409, 'ADDRESS_REMOVED']);
      await db.removedAddress.updateMany({
        where: { addressHash: createHash('sha256').update(address).digest('hex') },
        data: { quarantinedUntil: new Date() },
      });
      expect(await atProvider('/auth/login', providerSubject, address)).toEqual(refused);
      expect((await invite()).status).toBe(201);
      expect(await atProvider('/auth/login', providerSubject, address)).toEqual(refused);

      const fresh = await atProvider('/auth/login', randomUUID(), address);
      const starter = (await using(fresh.cookie!, 'GET', '/me')).body as CurrentUserView;
      userIds.push(starter.id);
      expect(starter.id).not.toBe(owner.id);
      expect(starter).toMatchObject({
        displayName: 'New starter',
        personalAccess: 'set_up_personal_sign_in',
        organisations: [{ id: orgA }],
      });
      expect(JSON.stringify(starter)).not.toContain(owner.personal);
      expect((await using(home.token, 'GET', '/me')).body).toMatchObject({
        id: owner.id,
        personalAccess: 'open',
      });
    });

    it('is not added when an organisation invited it, or it is at work', async () => {
      const owner = await withPersonalWorkspace('separate');
      const work = await liveSession(db, owner.id, { email: `work-${owner.id}@test.example` });
      const wanted = `wanted-${owner.id}@home.example`;
      const guest = await call(orgAdmin, 'POST', `/workspaces/${workspaceA1}/invitations`, {
        invitedEmail: wanted,
        role: 'reader',
        affiliationType: 'independent',
      });
      expect(guest.status).toBe(201);
      for (const [address, result] of [
        [wanted, 'not_separate'],
        [`second-${owner.id}@mail.test.example`, 'not_separate'],
        [`home-${owner.id}@home.example`, 'added'],
      ] as const) {
        const begun = await using(work.token, 'POST', '/me/sign-ins', { personal: 'new' });
        const { redirectUrl } = begun.body as { redirectUrl: string };
        const { to } = await atProvider(redirectUrl, randomUUID(), address, work.token);
        expect([address, to]).toEqual([address, `/profile?signIn=${result}`]);
      }
    });
  });

  it('a personal export goes only to the person signed in, and is never cached', async () => {
    const download = async (id: string | null, query = '') => {
      const response = await fetch(`${base}/api/v1/me/export${query}`, {
        headers: id === null ? {} : { authorization: `Bearer ${tokens.get(id) ?? id}` },
      });
      return { response, text: await response.text() };
    };
    const [first, second] = [await user('first'), await user('second')];
    for (const id of [first, second]) {
      await personalSignIn(id);
      await call(id, 'POST', '/me/personal-workspace');
      const container = await db.organisation.findUniqueOrThrow({
        where: { personalOwnerId: id },
        include: { workspaces: true },
      });
      personalContainers.push(container.id);
      workspaceIds.push(container.workspaces[0]!.id);
    }

    for (const [id, other] of [
      [first, second],
      [second, first],
      // Asking for someone else's changes nothing: nobody can be named.
    ] as const) {
      const { response, text } = await download(id, `?userId=${other}&id=${other}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/zip');
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('content-disposition')).toMatch(/^attachment;/u);
      expect(text).toContain(id);
      expect(text).not.toContain(other);
    }

    for (const nobody of [null, 'not-a-token']) {
      const { response, text } = await download(nobody);
      expect(response.status).toBe(401);
      expect(text).not.toContain('PK');
    }
    await db.user.update({ where: { id: first }, data: { accountState: 'suspended' } });
    expect((await download(first)).response.status).toBe(403);
  });

  it('an owner deletes from their own personal workspace, and nowhere else', async () => {
    const [owner, stranger] = [await user('owner'), await user('stranger')];
    await organisationRole(owner, orgA, 'admin');
    const places: string[] = [];
    for (const id of [owner, stranger]) {
      await personalSignIn(id);
      await call(id, 'POST', '/me/personal-workspace');
      const container = await db.organisation.findUniqueOrThrow({
        where: { personalOwnerId: id },
        include: { workspaces: true },
      });
      personalContainers.push(container.id);
      workspaceIds.push(container.workspaces[0]!.id);
      places.push(container.workspaces[0]!.id);
    }
    const [own, theirs] = places as [string, string];
    const record = async (as: string, place: string) =>
      ((await call(as, 'POST', `/workspaces/${place}/records`, RECORD)).body as { id: string }).id;
    const mine = await record(owner, own);
    const institutional = await record(owner, workspaceA1);
    const strangers = await record(stranger, theirs);
    const erasure = (id: string) => `/me/personal-workspace/items/record/${id}/erasure`;
    const unseen = { plan: '0'.repeat(64) };

    // Not the institution's they administer, not another person's.
    for (const id of [institutional, strangers]) {
      expect(await status(owner, 'GET', erasure(id))).toBe(404);
      expect(await status(owner, 'POST', erasure(id), unseen)).toBe(404);
    }
    expect(await status(stranger, 'POST', erasure(mine), unseen)).toBe(404);
    expect(await status('not-a-token', 'POST', erasure(mine), unseen)).toBe(401);
    // The institutional way in does not reach it either, even for its owner.
    const other = `/workspaces/${own}/retention/record/${mine}/erasure`;
    expect(await status(owner, 'POST', other, unseen)).toBeGreaterThanOrEqual(403);

    // A reminder lists only their own, and nothing captured just now.
    const period = '/me/personal-workspace/retention';
    expect(await status(owner, 'PUT', period, { months: 0 })).toBe(400);
    const set = await call(owner, 'PUT', period, { months: 1 });
    expect(set).toMatchObject({ status: 200, body: { months: 1, items: [] } });
    await db.record.update({ where: { id: mine }, data: { capturedAt: new Date(0) } });
    expect((await call(owner, 'GET', period)).body).toMatchObject({ items: [{ id: mine }] });
    expect((await call(stranger, 'GET', period)).body).toMatchObject({ months: null, items: [] });

    // No period need have ended.
    await db.record.update({ where: { id: mine }, data: { capturedAt: new Date() } });
    // Only what they were shown.
    expect(await status(owner, 'POST', erasure(mine))).toBe(400);
    expect(await status(owner, 'POST', erasure(mine), unseen)).toBe(409);
    const { plan } = (await call(owner, 'GET', erasure(mine))).body as { plan: string };
    expect(await status(owner, 'POST', erasure(mine), { plan })).toBe(200);
    const left = await db.record.findMany({
      where: { id: { in: [mine, institutional, strangers] } },
    });
    expect(left.map(({ id }) => id).sort()).toEqual([institutional, strangers].sort());
  });

  it('an account keeps one audit identity across a rename, organisations and workspaces', async () => {
    const person = await user('renamed');
    await organisationRole(person, orgA, 'contributor');
    await organisationRole(person, orgB, 'contributor');
    const capture = async (workspaceId: string) =>
      (
        (
          await call(person, 'POST', `/workspaces/${workspaceId}/records`, {
            title: 'Identity',
            body: 'Synthetic.',
            source: { kind: 'meeting', label: run, occurredAt: '2026-03-14T09:00:00Z' },
          })
        ).body as { id: string }
      ).id;

    const before = await capture(workspaceA1);
    const otherWorkspace = await capture(workspaceA2);
    await db.user.update({ where: { id: person }, data: { displayName: `Married name ${run}` } });
    const otherOrganisation = await capture(workspaceB);

    const ids = [before, otherWorkspace, otherOrganisation];
    const events = await db.auditEvent.findMany({
      where: { subjectId: { in: ids } },
      include: { actor: true },
    });
    expect(events).toHaveLength(3);
    expect(new Set(events.map((e) => e.actorId)).size).toBe(1);
    expect(events[0]?.actor.subject).toBe(`user:${person}`);

    await db.auditEvent.deleteMany({ where: { subjectId: { in: ids } } });
    await db.record.deleteMany({ where: { id: { in: ids } } });
    await db.source.deleteMany({ where: { label: run } });
  });

  it('a profile belongs to one workspace, is written only by its owner, and grants nothing', async () => {
    const person = await user('profiled');
    await organisationRole(person, orgA, 'reader');
    await organisationRole(person, orgB, 'reader');
    await workspaceRole(person, workspaceA1, 'reader');
    const path = (workspaceId: string) => `/workspaces/${workspaceId}/profile`;

    // Two fields saved at once: neither may be lost.
    const saves = await Promise.all([
      call(person, 'PATCH', path(workspaceA1), { displayName: 'Trustee Ana' }),
      call(person, 'PATCH', path(workspaceA1), { title: 'Administrator' }),
    ]);
    expect(saves.map((s) => s.status)).toEqual([200, 200]);
    const own = (await call(person, 'GET', path(workspaceA1))).body as WorkspaceProfileView;
    expect(own).toMatchObject({ displayName: 'Trustee Ana', title: 'Administrator' });

    // Not carried into the other institution, nor shown to its administrator.
    expect((await call(person, 'GET', path(workspaceB))).body).toMatchObject({
      displayName: null,
      title: null,
    });
    expect(await status(outsider, 'GET', path(workspaceA1))).toBe(403);
    expect(await status(outsider, 'PATCH', path(workspaceA1), { title: 'x' })).toBe(403);
    expect(await status(person, 'PATCH', path(workspaceA1), { userId: orgAdmin })).toBe(400);

    // A title is a description, not authority.
    expect(await status(person, 'GET', `/workspaces/${workspaceA1}/memberships`)).toBe(403);

    // The administrator sees the account name beside the chosen one, and only
    // the fields the lists show.
    const kept = { responsibility: 'kept-a', qualifications: 'kept-b', contact: 'kept-c' };
    expect(await status(person, 'PATCH', path(workspaceA1), kept)).toBe(200);
    const listing = async () => {
      const { body } = await call(orgAdmin, 'GET', `/workspaces/${workspaceA1}/memberships`);
      expect(JSON.stringify(body)).not.toContain('kept-');
      return (body as { memberships: WorkspaceMembershipView[] }).memberships.find(
        (m) => m.userId === person,
      );
    };
    const shown = { displayName: 'Trustee Ana', title: 'Administrator' };
    const listed = await listing();
    expect(listed).toMatchObject({ current: true, userDisplayName: `profiled ${person}` });
    expect(listed?.profile).toEqual({ ...shown, department: null, affiliation: null });

    // Without access, whatever took it away, they are not presented as taking
    // part. The profile is kept, and is theirs again when access returns.
    const here = { workspaceId_userId: { workspaceId: workspaceA1, userId: person } };
    const institution = { organisationId_userId: { organisationId: orgA, userId: person } };
    const barred: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [
        () => db.workspaceMembership.update({ where: here, data: { state: 'suspended' } }),
        () => db.workspaceMembership.update({ where: here, data: { state: 'active' } }),
      ],
      [
        () => db.workspaceMembership.update({ where: here, data: { state: 'revoked' } }),
        () => db.workspaceMembership.update({ where: here, data: { state: 'active' } }),
      ],
      [
        () => db.workspaceMembership.update({ where: here, data: { expiresAt: PAST() } }),
        () => db.workspaceMembership.update({ where: here, data: { expiresAt: null } }),
      ],
      [
        () => db.organisationMembership.update({ where: institution, data: { state: 'revoked' } }),
        () => db.organisationMembership.update({ where: institution, data: { state: 'active' } }),
      ],
      [
        () => db.user.update({ where: { id: person }, data: { accountState: 'suspended' } }),
        () => db.user.update({ where: { id: person }, data: { accountState: 'active' } }),
      ],
    ];
    for (const [bar, restore] of barred) {
      await bar();
      expect(await listing()).toMatchObject({ current: false, profile: null });
      await restore();
      expect(await listing()).toMatchObject({ current: true, profile: shown });
    }

    const events = await db.auditEvent.findMany({
      where: { subjectType: 'workspace_profile' },
      include: { actor: true },
    });
    const mine = events.filter((e) => e.actor.subject === `user:${person}`);
    expect(mine).toHaveLength(3);
    expect(JSON.stringify(mine.map((e) => e.metadata))).not.toMatch(/Trustee Ana|kept-/u);

    await db.organisationMembership.updateMany({
      where: { userId: person, organisationId: orgA },
      data: { state: 'revoked' },
    });
    expect(await status(person, 'GET', path(workspaceA1))).toBe(403);

    await db.auditEvent.deleteMany({ where: { id: { in: mine.map((e) => e.id) } } });
    await db.workspaceProfile.deleteMany({ where: { userId: person } });
  });

  it('ending an organisation membership ends the access that came from it, and nothing else', async () => {
    const member = await user('member-of-both');
    await organisationRole(member, orgA, 'contributor');
    await organisationRole(member, orgB, 'contributor');
    await workspaceRole(member, workspaceA1, 'contributor');
    await workspaceRole(member, workspaceA2, 'contributor', 'independent');
    const records = (workspaceId: string) => `/workspaces/${workspaceId}/records`;
    expect(await status(member, 'GET', records(workspaceA1))).toBe(200);

    await db.organisationMembership.update({
      where: { organisationId_userId: { organisationId: orgA, userId: member } },
      data: { state: 'revoked' },
    });

    // The workspace membership row still says active: it is judged on read.
    expect(await status(member, 'GET', records(workspaceA1))).toBe(403);
    // Invited to A2 in their own right, and a member of unrelated B.
    expect(await status(member, 'GET', records(workspaceA2))).toBe(200);
    expect(await status(member, 'GET', records(workspaceB))).toBe(200);

    const visible = await visibleWorkspaces(member);
    expect(visible.me.sort()).toEqual([workspaceA2, workspaceB].sort());
    expect(visible.list.sort()).toEqual([workspaceA2, workspaceB].sort());

    const listed = (await call(orgAdmin, 'GET', `/workspaces/${workspaceA1}/memberships`)).body as {
      memberships: { userId: string; organisationAccessEnded: boolean }[];
    };
    expect(listed.memberships.find((m) => m.userId === member)?.organisationAccessEnded).toBe(true);
  });

  it('an organisation administrator still administers workspaces they were never added to', async () => {
    expect((await visibleWorkspaces(orgAdmin)).me.sort()).toEqual(
      [workspaceA1, workspaceA2].sort(),
    );
    const path = `/workspaces/${workspaceA1}/memberships/${await membershipId(both, workspaceA1)}/status`;

    expect(await status(orgAdmin, 'POST', path, { action: 'suspend' })).toBe(200);
    expect(await status(both, 'GET', `/workspaces/${workspaceA1}/records`)).toBe(403);
    expect(await status(orgAdmin, 'POST', path, { action: 'activate' })).toBe(200);
    expect(await status(both, 'GET', `/workspaces/${workspaceA1}/records`)).toBe(200);

    expect(await status(orgAdmin, 'POST', path, { action: 'revoke' })).toBe(200);
    expect(await status(orgAdmin, 'POST', path, { action: 'activate' })).toBe(400);
    expect(
      await status(orgAdmin, 'POST', path.replace('/status', '/expiry'), { expiresAt: null }),
    ).toBe(400);
    expect(await status(both, 'GET', `/workspaces/${workspaceA1}/records`)).toBe(403);
  });

  it('ATTACK — a workspace administrator cannot shut out an organisation administrator', async () => {
    const id = randomUUID();
    await db.workspaceMembership.create({
      data: { id, workspaceId: workspaceA1, userId: orgAdmin, state: 'active' },
    });
    const path = `/workspaces/${workspaceA1}/memberships/${id}`;
    const soon = { expiresAt: new Date(Date.now() + 60_000).toISOString() };

    expect(await status(workspaceAdmin, 'POST', `${path}/status`, { action: 'revoke' })).toBe(403);
    expect(await status(workspaceAdmin, 'POST', `${path}/expiry`, soon)).toBe(403);
    expect(await status(orgAdmin, 'GET', `/workspaces/${workspaceA1}/records`)).toBe(200);

    // Another organisation administrator may, and only someone else can undo it.
    expect(await status(otherOrgAdmin, 'POST', `${path}/status`, { action: 'suspend' })).toBe(200);
    expect(await status(orgAdmin, 'POST', `${path}/status`, { action: 'activate' })).toBe(403);
    expect(await status(otherOrgAdmin, 'POST', `${path}/status`, { action: 'activate' })).toBe(200);
    expect(await status(orgAdmin, 'GET', `/workspaces/${workspaceA1}/records`)).toBe(200);
  });

  describe('an organisation invitation to an account already in use', () => {
    /** Sign in as the identity provider's callback does, for a session the API accepts. */
    async function signIn(userId: string, email: string): Promise<void> {
      const authentication = new AuthenticationService(
        db,
        { provider: 'keycloak' } as never,
        sessions,
        'http://localhost/callback',
        30,
      ) as unknown as { resolveWitnessUser(identity: object): Promise<{ id: string }> };
      await authentication.resolveWitnessUser({
        subject: `kc-${userId}`,
        email,
        emailVerified: true,
        name: null,
      });
      tokens.set(userId, (await sessions.issue(userId, 30)).token);
    }

    async function invite(by: string, organisationId: string, email: string) {
      const response = await call(by, 'POST', `/organisations/${organisationId}/users`, {
        email,
        displayName: 'Invited twice',
        role: 'admin',
      });
      expect(response.status).toBe(201);
      return response.body as OrganisationInvitationView;
    }

    /** What the person can reach in A: their own lists, and A's guarded routes. */
    async function reach(userId: string) {
      const me = (await call(userId, 'GET', '/me')).body as CurrentUserView;
      return {
        listed: me.organisations.some((o) => o.id === orgA),
        workspaces: (await visibleWorkspaces(userId)).list.filter((id) => id !== workspaceB),
        routes: await Promise.all([
          status(userId, 'GET', `/organisations/${orgA}/memberships`),
          status(userId, 'GET', `/organisations/${orgA}/users/pending`),
          status(userId, 'GET', `/workspaces/${workspaceA1}/records`),
          status(userId, 'POST', `/workspaces/${workspaceA1}/records`, RECORD),
        ]),
      };
    }
    const NOTHING = { listed: false, workspaces: [], routes: [403, 403, 403, 403] };

    it('ATTACK — a renewed invitation gives nothing until it is assessed at sign-in', async () => {
      const email = `renewed-${randomUUID()}@test.example`;
      const sender = await user('sender');
      await organisationRole(sender, orgA, 'admin');
      const { userId, membershipId: id } = await invite(sender, orgA, email);
      userIds.push(userId);
      await invite(outsider, orgB, email);
      const standing = `/organisations/${orgA}/memberships/${id}/status`;

      // Cancelled before it was taken up, then the account goes into use through B.
      expect(await status(orgAdmin, 'POST', standing, { action: 'revoke' })).toBe(200);
      await signIn(userId, email);
      expect(await status(userId, 'GET', `/organisations/${orgB}/memberships`)).toBe(200);
      expect(await reach(userId)).toEqual(NOTHING);

      // Invited again with a live session open: nothing, on that session or any other.
      const renewed = await invite(sender, orgA, email);
      expect(await reach(userId)).toEqual(NOTHING);
      expect(renewed).toMatchObject({ membershipId: id, onHold: true });

      // Assessed at sign-in and still refused while its sender cannot answer for it.
      const { id: senderMembership } = await db.organisationMembership.findUniqueOrThrow({
        where: { organisationId_userId: { organisationId: orgA, userId: sender } },
      });
      const senderStanding = `/organisations/${orgA}/memberships/${senderMembership}/status`;
      expect(await status(orgAdmin, 'POST', senderStanding, { action: 'suspend' })).toBe(200);
      await signIn(userId, email);
      expect(await reach(userId)).toEqual(NOTHING);

      expect(await status(orgAdmin, 'POST', senderStanding, { action: 'activate' })).toBe(200);
      expect(await reach(userId)).toEqual(NOTHING);
      await signIn(userId, email);
      expect(await reach(userId)).toMatchObject({ listed: true, routes: [200, 200, 200, 201] });
    });

    it('ATTACK — an older invitation gives nothing until an administrator ratifies it', async () => {
      const email = `older-${randomUUID()}@test.example`;
      const { userId } = await invite(orgAdmin, orgA, email);
      userIds.push(userId);
      await invite(outsider, orgB, email);
      await db.invitationNotification.updateMany({
        where: { userId, organisationId: orgA },
        data: { accountableUserId: null },
      });

      await signIn(userId, email);
      expect(await reach(userId)).toEqual(NOTHING);
      const ratify = `/organisations/${orgA}/users/${userId}/invitation/take-over`;
      expect(await status(userId, 'POST', ratify)).toBe(403);
      expect(await status(outsider, 'POST', ratify)).toBe(403);
      await signIn(userId, email);
      expect(await reach(userId)).toEqual(NOTHING);

      expect(await status(orgAdmin, 'POST', ratify)).toBeLessThan(300);
      expect(await reach(userId)).toEqual(NOTHING);
      await signIn(userId, email);
      expect(await reach(userId)).toMatchObject({ listed: true, routes: [200, 200, 200, 201] });
    });
  });
});
