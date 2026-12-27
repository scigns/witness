/**
 * The production release gates, rehearsed against real PostgreSQL with the
 * scripts and the built API an operator would use: a backup is taken, access is
 * revoked, the backup is restored, and nobody gets back in. It is part of the
 * suite CI requires, so no release passes without it.
 *
 * Needs the build, and `pg_dump`, `pg_restore` and `psql`. Skips itself when
 * DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SignInsService } from '../authn/sign-ins.service.js';
import type { PrismaService } from '../infrastructure/prisma.service.js';
import { liveSession, type LiveSession } from '../../test/live-session.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { notificationAddress } from '../infrastructure/addresses.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import { planErasure } from '../retention/erasure-plan.js';
import { carryOut } from '../retention/erasure.service.js';
import { DETAIL } from './reapply.js';

const url = process.env['DATABASE_URL'] ?? '';
const reachable = await (async () => {
  if (url === '') return false;
  const db = new PrismaClient();
  try {
    await db.$connect();
    return true;
  } catch {
    return false;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
})();

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const PACKAGE = here('../..');
const DIST = here('../../dist');
const SCRIPTS = here('../../../../scripts/ops');
/** Deployed, as far as start-up goes. Nothing answers at these addresses. */
const DEPLOYED = {
  WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
  S3_ENDPOINT: '',
  S3_ACCESS_KEY_ID: '',
  S3_SECRET_ACCESS_KEY: '',
  OIDC_ISSUER: 'https://identity.invalid/realms/witness',
  KEYCLOAK_CLIENT_ID: 'witness-api',
  JWT_AUDIENCE: 'witness-api',
  WITNESS_WEB_ORIGIN: 'https://witness.invalid',
  WITNESS_PUBLIC_URL: 'https://witness.invalid',
  WITNESS_OIDC_REDIRECT_URI: 'https://api.witness.invalid/api/v1/auth/callback',
  WITNESS_OPERATOR_ALERT_EMAIL: 'operator@witness.invalid',
  WITNESS_IDENTITY_DATABASE_URL:
    'postgresql://witness_identity:unused@identity.invalid:5432/keycloak',
};
const DEVELOPMENT = { WITNESS_DEPLOYMENT_PROFILE: 'development' };
const ENVIRONMENT = 'rehearsal-tests';
const CONSENT_TEMPLATE = {
  ...{ familyId: randomUUID(), name: 'Consent', purpose: 'Test', version: 1, status: 'active' },
  ...{ plainLanguageSummary: 'Test', categories: [] },
};
const FORGE =
  'openssl cms -decrypt -binary -inform DER -inkey "$1" -in "$2" | ' +
  'openssl cms -encrypt -binary -stream -aes-256-gcm -outform DER -recip "$3" >"$4"';
const newKey = () =>
  generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'der', type: 'pkcs8' })
    .toString('base64');

const publicOf = (key: string) =>
  createPublicKey(
    createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs8' }),
  )
    .export({ format: 'der', type: 'spki' })
    .toString('base64');

async function until(met: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await met()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('It did not happen.');
}

function newCertificate(certificate: string, key: string): void {
  const made = spawnSync('openssl', [
    ...['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '2', '-subj', '/CN=backup'],
    ...['-keyout', key, '-out', certificate],
  ]);
  if (made.status !== 0) throw new Error(made.stderr.toString());
}

/** Fails with what the command said, not only that it did. */
function succeeded(result: { readonly ok: boolean; readonly said: string }): void {
  expect(result.ok, result.said).toBe(true);
}

describe.skipIf(!reachable)('a restored backup (live PostgreSQL)', () => {
  const folder = mkdtempSync(join(tmpdir(), 'witness-restore-'));
  const run = randomUUID().slice(0, 8);
  const databases: string[] = [];
  const clients: PrismaClient[] = [];
  const running: ChildProcess[] = [];
  const signingKey = newKey();
  /** On another machine, and nothing the service or whoever recovers it has. */
  const keepersKey = newKey();
  /** What the host has. The key is with somebody else until there is something to restore. */
  const certificate = join(folder, 'backup.crt');
  const backupKey = join(folder, 'backup.key');
  const archiveAt = (path: string) => ({
    WITNESS_BACKUP_CERTIFICATE: certificate,
    WITNESS_ENVIRONMENT_ID: ENVIRONMENT,
    WITNESS_SECURITY_ARCHIVE_KIND: 'directory',
    WITNESS_SECURITY_ARCHIVE_DIRECTORY: path,
    WITNESS_SECURITY_ARCHIVE_SIGNING_KEY: signingKey,
    WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS: publicOf(keepersKey),
  });
  /** What went off the host. Each recovery here gets a copy of its own. */
  const sent = join(folder, 'archive');
  const copyOfArchive = (label: string) => {
    const path = join(folder, label);
    cpSync(sent, path, { recursive: true });
    return path;
  };
  const segmentsIn = (path: string) => readdirSync(join(path, ENVIRONMENT)).sort();

  const at = (name: string) => {
    const there = new URL(url);
    there.pathname = `/${name}`;
    return there.toString();
  };
  /** What `psql` and `pg_dump` accept: they do not know Prisma's own options. */
  const plain = (name: string) => {
    const there = new URL(at(name));
    there.search = '';
    return there.toString();
  };
  const connect = (name: string) => {
    const db = new PrismaClient({ datasourceUrl: at(name) });
    clients.push(db);
    return db as unknown as PrismaService;
  };

  function command(file: string, args: string[], database: string, env = {}) {
    const inOps = file.endsWith('.sh');
    const result = spawnSync(
      inOps ? 'bash' : process.execPath,
      [inOps ? join(SCRIPTS, file) : join(DIST, 'operations', file), ...args],
      {
        cwd: PACKAGE,
        encoding: 'utf8',
        env: {
          ...process.env,
          ...archiveAt(sent),
          ...env,
          DATABASE_URL: inOps ? plain(database) : at(database),
        },
      },
    );
    return {
      ok: result.status === 0,
      said: `${result.stdout}${result.stderr}`,
      out: result.stdout,
    };
  }
  const check = (database: string) => command('check-database.js', [], database);
  const enrol = (database: string, path: string) => {
    const env = archiveAt(path);
    expect(command('enrol-database.js', ['--in-use', '?'], database, env).ok).toBe(false);
    const { out } = command('enrol-database.js', ['--describe'], database, env);
    const { lastActivity } = JSON.parse(out) as { lastActivity: string };
    return command('enrol-database.js', ['--in-use', lastActivity], database, env);
  };
  /** The keeper's own command, with what the service was given left out. */
  const inspect = (path: string, args: string[] = [], env = {}) =>
    command('checkpoint-archive.js', ['--retention-days', '30', ...args], live, {
      ...archiveAt(path),
      WITNESS_SECURITY_ARCHIVE_SIGNING_KEY: '',
      WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS: publicOf(signingKey),
      WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY: keepersKey,
      ...env,
    });
  /** As if the last segment had arrived so many minutes ago. A folder has no other clock. */
  const silentFor = (path: string, minutes: number) => {
    const then = new Date(Date.now() - minutes * 60_000);
    for (const file of segmentsIn(path)) utimesSync(join(path, ENVIRONMENT, file), then, then);
  };
  /** Once nothing has come from the service for long enough. */
  const checkpoint = (path: string) => {
    silentFor(path, 30);
    const made = inspect(path, ['--service-stopped']);
    // A folder protects nothing, and that is all there is to complain of.
    expect(made.said).toMatch(/"serviceSilent":true/u);
    expect(JSON.parse(made.out)).toMatchObject({ checkpoint: expect.any(String) });
  };
  const attempt = (database: string, path: string, env = {}) =>
    command('recover-database.js', [], database, { ...archiveAt(path), ...env });
  const recover = (database: string, path: string, env = {}) => {
    checkpoint(path);
    return attempt(database, path, env);
  };

  async function create(label: string): Promise<string> {
    const name = `witness_restore_${label}_${run}`;
    const db = new PrismaClient();
    await db.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    await db.$disconnect();
    databases.push(name);
    return name;
  }
  function migrate(name: string) {
    const result = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
      cwd: PACKAGE,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: at(name) },
    });
    if (result.status !== 0) throw new Error(result.stderr);
  }
  /**
   * With what the archive had on record by then, and its keeper's word for it.
   * A copy, so that the archive of whoever is still running stays as it is.
   */
  const vouchedFor = (path: string) => {
    const copy = join(folder, `vouched-${randomUUID()}`);
    cpSync(path, copy, { recursive: true });
    checkpoint(copy);
    return archiveAt(copy);
  };
  const restoreInto = async (label: string, from = archive, path = sent, key = backupKey) => {
    const name = await create(label);
    succeeded(command('restore.sh', [from, key], name, vouchedFor(path)));
    return name;
  };
  const fingerprint = (file: string) =>
    createHash('sha256')
      .update(new X509Certificate(readFileSync(file)).raw)
      .digest('hex');
  const backupsIn = (path: string, system = 'witness') =>
    readdirSync(path)
      .filter((file) => file.startsWith(system) && file.endsWith('.dump.cms'))
      .sort()
      .map((file) => join(path, file));

  /** Starts the built API. Resolves once it answers, or with what it said when it stops. */
  async function start(database: string, env: Record<string, string>) {
    const server = createServer();
    const port = await new Promise<number>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
    );
    await new Promise((resolve) => server.close(resolve));
    const api = spawn(process.execPath, [join(DIST, 'main.js')], {
      cwd: PACKAGE,
      env: {
        ...process.env,
        ...archiveAt(sent),
        ...env,
        DATABASE_URL: at(database),
        WITNESS_API_PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.push(api);
    let said = '';
    api.stdout?.on('data', (chunk: Buffer) => (said += chunk.toString()));
    api.stderr?.on('data', (chunk: Buffer) => (said += chunk.toString()));
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 100 && api.exitCode === null; attempt += 1) {
      const up = await fetch(`${base}/health`).then(
        (response) => response.ok,
        () => false,
      );
      if (up)
        return {
          base,
          up: true,
          code: null,
          said: () => said,
          stop: () => void api.kill(),
          kill: () => void api.kill('SIGKILL'),
        };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const stop = () => void api.kill();
    return { base, up: false, code: api.exitCode, said: () => said, stop, kill: stop };
  }

  /** The whole sign-in, as an identity at the development provider. */
  async function signIn(base: string, subject: string, email: string) {
    const follow = async (to: string) => (await fetch(to, { redirect: 'manual' })).headers;
    const provider = new URL((await follow(`${base}/api/v1/auth/login`)).get('location')!);
    provider.searchParams.set('subject', subject);
    provider.searchParams.set('email', email);
    const back = (await follow(provider.toString())).get('location')!;
    const headers = await follow(back);
    const cookie = /^witness_session=([^;]+)/u.exec(headers.get('set-cookie') ?? '')?.[1];
    return { reason: new URL(headers.get('location')!).searchParams.get('reason'), cookie };
  }

  const [organisationId, workspaceId] = [randomUUID(), randomUUID()];
  const [ana, ben, invited, joined] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const mail = (name: string, host = 'agency.example') => `${name}-${run}@${host}`;
  let archive: string;
  let live: string;
  let atWork: LiveSession;
  let atHome: LiveSession;
  const [sessionId, erasedId, participantId, consentId] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const [evidenceId, secretId, entityId, roleId] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  /** Of an item that no backup has: it was made after this one, and erased since. */
  const [laterId, laterFile] = [randomUUID(), `${organisationId}/resource/${randomUUID()}`];
  let joinedAtWork: string;
  const subjects: Record<string, string> = {};

  beforeAll(async () => {
    newCertificate(certificate, backupKey);
    live = await create('live');
    migrate(live);
    // Even an empty one is served only once the archive knows of it.
    expect(check(live).said).toContain('not enrolled');
    succeeded(enrol(live, sent));
    succeeded(check(live));

    const db = connect(live);
    const now = new Date();
    for (const [id, name, accountState] of [
      [ana, 'ana', 'active'],
      [ben, 'ben', 'active'],
      [invited, 'invited', 'invited'],
      [joined, 'joined', 'invited'],
    ] as const) {
      await db.user.create({
        data: { id, email: mail(name), displayName: name, accountState },
      });
    }
    atWork = await liveSession(db, ana, { email: mail('ana') });
    atHome = await liveSession(db, ana, { email: mail('ana', 'home.example'), personal: true });
    const bens = await liveSession(db, ben, { email: mail('ben') });
    for (const { id, providerSubject } of await db.identityLink.findMany()) {
      subjects[id] = providerSubject;
    }
    await db.organisation.create({ data: { id: organisationId, name: `Host ${run}` } });
    await db.workspace.create({ data: { id: workspaceId, organisationId, name: 'Program' } });
    for (const [userId, identityLinkId] of [
      [ana, atWork.signInId],
      [ben, bens.signInId],
      [invited, null],
    ] as const) {
      await db.organisationMembership.create({
        data: { id: randomUUID(), organisationId, userId, state: 'active', identityLinkId },
      });
    }
    await db.workspaceInvitation.createMany({
      data: ['cancelled', 'waiting'].map((name) => ({
        id: randomUUID(),
        organisationId,
        workspaceId,
        invitedEmail: mail(name),
        inviterId: ben,
        role: 'reader',
        affiliationType: 'independent',
        tokenHash: randomUUID(),
        status: 'pending',
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
        createdAt: now,
        updatedAt: now,
      })),
    });
    await somethingSaid(db);

    const taken = command('backup.sh', [folder], live);
    succeeded(taken);
    archive = join(
      folder,
      readdirSync(folder).find((name) => name.endsWith('.dump.cms'))!,
    );

    // Everything that a restore must not undo.
    const theirs = await liveSession(db, joined, { email: mail('joined') });
    const own = { email: mail('joined', 'home.example'), personal: true };
    const theirOwn = await liveSession(db, joined, own);
    const { providerSubject } = await db.identityLink.findUniqueOrThrow({
      where: { id: theirs.signInId },
    });
    joinedAtWork = providerSubject;
    await db.user.update({ where: { id: joined }, data: { accountState: 'active' } });
    await new SignInsService(db).remove(joined, theirOwn.token, theirs.signInId);
    await new SignInsService(db).remove(ana, atHome.token, atWork.signInId);
    await db.organisationMembership.updateMany({
      where: { userId: ben },
      data: { state: 'revoked' },
    });
    await db.workspaceInvitation.updateMany({
      where: { invitedEmail: mail('cancelled') },
      data: { status: 'revoked' },
    });
    await db.roleAssignment.update({ where: { id: roleId }, data: { role: 'reader' } });
    await db.participantConsentRecord.update({
      where: { id: consentId },
      data: { withdrawnAt: new Date(), withdrawalReason: 'Private reason' },
    });
    await db.evidence.update({ where: { id: evidenceId }, data: { withdrawnAt: new Date() } });
    await db.knowledgeEntity.update({
      where: { id: entityId },
      data: { communityRestrictionId: randomUUID(), sensitivityClass: 'restricted' },
    });
    await db.coDesignSession.update({
      where: { id: sessionId },
      data: { retentionHoldReason: 'Private reason' },
    });
    await db.coDesignSession.create({
      data: {
        ...{ organisationId, workspaceId, id: laterId, title: 'Later', purpose: 'Test' },
        ...{ sessionType: 'workshop', deliveryMode: 'online', primaryFacilitatorId: ben },
        ...{ status: 'closed', participantVisibility: 'facilitators_only' },
      },
    });
    await db.resource.create({
      data: {
        ...{ id: laterFile.split('/')[2]!, workspaceId, sessionId: laterId, title: 'Later' },
        ...{ resourceType: 'file', storageKey: laterFile, uploadedById: ben },
      },
    });
    for (const itemId of [erasedId, laterId]) {
      await db.$transaction(async (tx) => {
        const actor = await resolveActor(tx, {
          subject: `user:${ben}`,
          displayName: 'ben',
          kind: 'human',
          roles: [],
        });
        const type = 'co_design_session';
        const plan = await planErasure(tx, workspaceId, type, itemId, `user:${ben}`, true);
        await carryOut(tx, randomUUID(), type, itemId, plan, actor, new Date());
      });
    }
    // As the API does while it runs.
    succeeded(command('ship-journal.js', [], live));
  }, 180_000);

  /** A session with a participant, and another that will be erased. */
  async function somethingSaid(db: PrismaService) {
    const now = new Date();
    const within = { organisationId, workspaceId };
    const { id: createdById } = await resolveActor(db, {
      subject: `user:${ben}`,
      displayName: 'ben',
      kind: 'human',
      roles: [],
    });
    for (const id of [sessionId, erasedId]) {
      await db.coDesignSession.create({
        data: {
          ...{ ...within, id, title: 'Session', purpose: 'Test', sessionType: 'workshop' },
          ...{ deliveryMode: 'online', primaryFacilitatorId: ben, status: 'closed' },
          participantVisibility: 'facilitators_only',
        },
      });
    }
    await db.sessionParticipant.create({
      data: {
        ...{ ...within, id: participantId, sessionId, displayName: 'Mere' },
        ...{ participantType: 'community', participationMode: 'online', identityMode: 'named' },
        ...{ identityVisibility: 'facilitators_only', invitationStatus: 'accepted' },
        ...{ attendanceStatus: 'present', consentStatusSummary: 'granted' },
      },
    });
    const templateId = randomUUID();
    await db.consentTemplate.create({
      data: { ...within, id: templateId, ...CONSENT_TEMPLATE },
    });
    await db.participantConsentRecord.create({
      data: {
        ...{ ...within, id: consentId, sessionId, participantId, consentTemplateId: templateId },
        ...{ templateVersion: 1, categoryDecisions: {}, captureMethod: 'verbal', capturedAt: now },
      },
    });
    for (const [id, session, content] of [
      [evidenceId, sessionId, 'What Mere said'],
      [secretId, erasedId, 'What was erased'],
    ] as const) {
      await db.evidence.create({
        data: {
          ...{ ...within, id, sessionId: session, evidenceType: 'quote', title: 'T', content },
          ...{ capturedAt: now, attributionMode: 'unattributed' },
          identityVisibility: 'facilitators_only',
        },
      });
    }
    await db.knowledgeEntity.create({
      data: {
        ...{ ...within, id: entityId, entityType: 'concept', canonicalLabel: 'Place' },
        ...{ ontologyVersion: '1', createdById },
      },
    });
    await db.roleAssignment.create({
      data: { id: roleId, scopeType: 'workspace', workspaceId, userId: ana, role: 'facilitator' },
    });
  }

  afterAll(async () => {
    for (const api of running) api.kill();
    for (const db of clients) await db.$disconnect();
    const db = new PrismaClient();
    for (const name of databases) {
      await db.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    await db.$disconnect();
    rmSync(folder, { recursive: true, force: true });
  }, 60_000);

  it('is not served until it is recovered, by whatever means it was restored', async () => {
    const name = await restoreInto('unsettled');
    const db = connect(name);
    // The backup is from when the work sign-in still opened the account.
    expect(await db.identityLink.count({ where: { id: atWork.signInId } })).toBe(1);
    expect(await db.authSession.count({ where: { id: atWork.sessionId } })).toBe(1);

    expect(check(name).said).toContain('is not settled');
    const api = await start(name, DEPLOYED);
    expect(api).toMatchObject({ up: false, code: 1 });
    expect(api.said()).toContain('is not settled');
    // Migrating it does not make it look like a new one, and it cannot be enrolled as one.
    migrate(name);
    expect(check(name).ok).toBe(false);
    const again = command('enrol-database.js', ['--in-use', '?'], name);
    expect(again.said).toContain('was enrolled before');
    expect(check(name).ok).toBe(false);
  }, 60_000);

  it('gives nothing back that was revoked, withdrawn, restricted or erased', async () => {
    const name = await restoreInto('settled');
    const path = copyOfArchive('settled');
    const settled = recover(name, path);
    succeeded(settled);
    expect(JSON.parse(settled.out)).toMatchObject({
      signInsRemoved: 1,
      // Ben's membership, and Ana's role.
      accessReduced: 2,
      rolesWithheld: 0,
      // They added one of their own since the backup, which cannot come back.
      personalSignInsLost: 1,
      // Both of the workspace's, and the organisation's own.
      invitationsRevoked: 3,
      erasuresRepeated: 1,
      // Of what this database never had.
      erasedFiles: 1,
      // Consent, evidence, a community's restriction and a hold.
      restrictionsApplied: 4,
      accountsWithoutSignIn: 0,
    });
    succeeded(check(name));

    const db = connect(name);
    expect(await db.authSession.count()).toBe(0);
    expect(await db.workspaceInvitation.count({ where: { status: 'pending' } })).toBe(0);
    expect(
      await db.organisationMembership.findMany({
        where: { organisationId },
        select: { userId: true, state: true },
      }),
    ).toEqual(
      expect.arrayContaining([
        { userId: ana, state: 'active' },
        { userId: ben, state: 'revoked' },
        { userId: invited, state: 'revoked' },
      ]),
    );
    expect(await db.roleAssignment.findUnique({ where: { id: roleId } })).toMatchObject({
      role: 'reader',
    });
    // Nothing was moved: the account keeps its own remaining sign-in, and its id.
    expect(await db.identityLink.findMany({ where: { userId: ana } })).toMatchObject([
      { id: atHome.signInId, personal: true },
    ]);
    expect(await db.user.findUniqueOrThrow({ where: { id: ana } })).toMatchObject({ email: null });

    // What participants and communities decided.
    expect(
      await db.participantConsentRecord.findUnique({ where: { id: consentId } }),
    ).toMatchObject({ withdrawnAt: expect.any(Date) });
    expect(await db.sessionParticipant.findUnique({ where: { id: participantId } })).toMatchObject({
      consentStatusSummary: 'withdrawn',
    });
    expect(await db.evidence.findUnique({ where: { id: evidenceId } })).toMatchObject({
      withdrawnAt: expect.any(Date),
    });
    expect(await db.knowledgeEntity.findUnique({ where: { id: entityId } })).toMatchObject({
      communityRestrictionId: expect.any(String),
      sensitivityClass: 'restricted',
    });
    const held = await db.coDesignSession.findUniqueOrThrow({ where: { id: sessionId } });
    expect(held.retentionHoldReason).toContain('after a restoration');
    // What was erased, and the entry that says so, which cites the first time.
    expect(await db.coDesignSession.count({ where: { id: erasedId } })).toBe(0);
    expect(await db.evidence.count({ where: { id: secretId } })).toBe(0);
    const [erased] = await db.auditEvent.findMany({
      where: { action: 'co_design_session.erased', subjectId: erasedId },
      include: { actor: true },
    });
    expect(erased).toMatchObject({
      actor: { subject: 'system:restoration' },
      metadata: { repeatsPlanDigest: expect.any(String), firstConfirmedAt: expect.any(String) },
    });
    expect(await db.erasedFile.findMany()).toMatchObject([
      { storageKey: laterFile, removedAt: null },
    ]);
    // And no file is taken for recovered before it was compared.
    expect(await db.fileRecovery.findUnique({ where: { id: 1 } })).toMatchObject({
      ...{ comparedAt: null, completedAt: null },
    });
    const [event] = await db.auditEvent.findMany({ where: { action: 'database.restored' } });
    expect(event).toMatchObject({ metadata: { signInsRemoved: '1', erasuresRepeated: '1' } });

    // Deployed, it starts on it, and says so to the archive.
    const before = segmentsIn(path).length;
    const deployed = await start(name, { ...DEPLOYED, ...archiveAt(path) });
    expect(deployed.up, deployed.said()).toBe(true);
    expect(segmentsIn(path).length).toBeGreaterThan(before);
    deployed.stop();

    // The old ways in are closed over HTTP too.
    const api = await start(name, DEVELOPMENT);
    expect(api.up, api.said()).toBe(true);
    for (const { token } of [atWork, atHome]) {
      const { status } = await fetch(`${api.base}/api/v1/me`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(status).toBe(401);
    }
    const old = await signIn(api.base, subjects[atWork.signInId]!, mail('ana'));
    expect(old).toEqual({ reason: 'identity_retired', cookie: undefined });
    // Joined and took their work sign-in away, all since the backup.
    const former = await signIn(api.base, joinedAtWork, mail('joined'));
    expect(former).toEqual({ reason: 'identity_retired', cookie: undefined });
    // Whoever has the address now finds no account waiting for them.
    const successor = await signIn(api.base, randomUUID(), mail('joined'));
    expect(successor).toEqual({ reason: 'unknown_identity', cookie: undefined });
    // An invited person may still open their account, and it admits them nowhere.
    const early = await signIn(api.base, randomUUID(), mail('invited'));
    const reached = await fetch(`${api.base}/api/v1/workspaces`, {
      headers: { authorization: `Bearer ${early.cookie}` },
    });
    expect(reached.status).toBe(403);
    const home = await signIn(api.base, subjects[atHome.signInId]!, mail('ana', 'home.example'));
    const me = await fetch(`${api.base}/api/v1/me`, {
      headers: { authorization: `Bearer ${home.cookie}` },
    });
    expect(await me.json()).toMatchObject({ id: ana, personalAccess: 'open' });

    // A second disaster: the backup of the recovered one is recovered in turn,
    // and so is the first backup, over both histories.
    const again = join(folder, 'again');
    succeeded(command('backup.sh', [again], name));
    const dump = join(
      again,
      readdirSync(again).find((file) => file.endsWith('.dump.cms'))!,
    );
    succeeded(command('ship-journal.js', [], name, archiveAt(path)));
    for (const [label, from] of [
      ['second', dump],
      ['third', archive],
    ] as const) {
      const next = await restoreInto(label, from, path);
      expect(check(next).said).toContain('is not settled');
      succeeded(recover(next, path));
      succeeded(check(next));
      expect(await connect(next).coDesignSession.count({ where: { id: erasedId } })).toBe(0);
    }
    // The one before it is an old copy from then on, whether or not it was stopped.
    expect(command('ship-journal.js', [], name, archiveAt(path)).said).toContain('later history');
    expect(check(name).said).toContain('old copy');
    const closed = await start(name, { ...DEPLOYED, ...archiveAt(path) });
    expect(closed).toMatchObject({ up: false, code: 1 });
  }, 240_000);

  it('applies again every kind of change that takes something away', async () => {
    const name = await create('kinds');
    migrate(name);
    const path = join(folder, 'kinds');
    succeeded(enrol(name, path));
    const db = connect(name);
    /** One statement at a time, each a transaction of its own. */
    const apply = async (on: PrismaService, statements: readonly string[]) => {
      for (const statement of statements) await on.$executeRawUnsafe(statement);
    };
    const id = (end: string) => `'00000000-0000-4000-8000-${end.padStart(12, '0')}'`;
    // People, a program, sessions and knowledge, as the rehearsal in containers has them.
    const seed = here('../../../../scripts/release/rehearsal/seed.sql');
    const seeded = spawnSync('psql', ['-Xq', '-v', 'ON_ERROR_STOP=1', '-f', seed, plain(name)], {
      encoding: 'utf8',
    });
    expect(seeded.status, seeded.stderr).toBe(0);
    await apply(db, [
      `INSERT INTO knowledge_domain (id, organisation_id, workspace_id, key, name, created_by_id, validation_policy)
       VALUES (${id('f1')}, ${id('d1')}, ${id('e1')}, 'key', 'Domain', ${id('c1')},
         '{"requiresReviewerValidation":true,"requiresCommunityValidation":false,"permitsExternalPublication":true}')`,
      `INSERT INTO source (id, kind, label, occurred_at) VALUES (${id('f2')}, 'document', 'T', now())`,
      `INSERT INTO record (id, title, body, review_state, source_id, captured_by_id, captured_at, workspace_id, updated_at)
       VALUES (${id('f3')}, 'T', 'B', 'draft', ${id('f2')}, ${id('c1')}, now(), ${id('e1')}, now())`,
    ]);
    const backups = join(folder, 'kinds-backups');
    succeeded(command('backup.sh', [backups], name));
    const [dump] = readdirSync(backups).filter((file) => file.endsWith('.dump.cms'));

    await apply(db, [
      `UPDATE witness_user SET account_state = 'suspended' WHERE id = ${id('a3')}`,
      `UPDATE organisation_membership SET state = 'suspended' WHERE id = ${id('1a2')}`,
      `DELETE FROM workspace_membership WHERE id = ${id('2a2')}`,
      `UPDATE workspace_membership SET expires_at = now() WHERE id = ${id('2a3')}`,
      `DELETE FROM role_assignment WHERE user_id = ${id('a3')}`,
      `UPDATE workspace SET status = 'closed' WHERE id = ${id('e1')}`,
      `UPDATE co_design_session SET retention_hold_reason = 'Why' WHERE id = ${id('301')}`,
      `UPDATE record SET retention_hold_reason = 'Why' WHERE id = ${id('f3')}`,
      `UPDATE participant_consent_record SET withdrawn_at = now() WHERE id = ${id('601')}`,
      `UPDATE session_participant SET withdrawn_at = now(), identity_mode = 'anonymous' WHERE id = ${id('401')}`,
      `UPDATE evidence SET withdrawn_at = now() WHERE id = ${id('701')}`,
      `UPDATE knowledge_entity SET community_restriction_id = ${id('f4')} WHERE id = ${id('801')}`,
      `UPDATE knowledge_domain SET default_sensitivity = 'restricted', validation_policy =
         '{"requiresReviewerValidation":true,"requiresCommunityValidation":true,"permitsExternalPublication":false}'`,
      `UPDATE knowledge_assertion SET retracted_at = now(), perspective_tags = '{community_restricted}' WHERE id = ${id('b01')}`,
      `INSERT INTO erasure (id, organisation_id, workspace_id, item_type, item_id, plan_digest, confirmed_by_id, confirmed_at, next_attempt_at)
       VALUES (${id('f5')}, ${id('d1')}, ${id('e1')}, 'co_design_session', ${id('302')}, repeat('0', 64), ${id('c1')}, now(), now())`,
      `INSERT INTO erasure_file (id, erasure_id, storage_key) VALUES (gen_random_uuid(), ${id('f5')}, 'someone/resource/something')`,
      `DELETE FROM identity_link WHERE id = ${id('b2')}`,
      `INSERT INTO removed_address (address_hash, removed_at, quarantined_until)
       VALUES (encode(sha256('ana@agency.example'), 'hex'), now(), now() + interval '90 days')`,
      `INSERT INTO former_work_address (user_id, mailbox_hash, domain_hash, recorded_at)
       VALUES (${id('a2')}, repeat('a', 64), repeat('b', 64), now())`,
      `UPDATE witness_user SET notification_email = 'admin@home.example' WHERE id = ${id('a1')}`,
      `UPDATE identity_provider_state SET binding = ${id('f6')}, rules = repeat('d', 64), settled = true`,
      `INSERT INTO provider_identity (id, enabled, removed, second_factors, second_factor_required, unsettled, changed_at)
       VALUES ('someone', false, false, '{otp:aa,otp:bb}', true, true, now())`,
      `INSERT INTO identity_backup (id, sha256) VALUES (${id('f7')}, repeat('c', 64))`,
      `INSERT INTO witness_backup (id, sha256, certificate_sha256)
       VALUES (${id('f8')}, repeat('d', 64), repeat('e', 64))`,
    ]);
    const journal = await db.securityJournalEntry.findMany({ select: { body: true } });
    const kinds = journal.map(({ body }) => (JSON.parse(body) as { kind: string }).kind);
    // So that a new kind has to be added here too.
    expect([...new Set(kinds)].sort()).toEqual(Object.keys(DETAIL).sort());
    succeeded(command('ship-journal.js', [], name, archiveAt(path)));

    const restored = await restoreInto('kinds_back', join(backups, dump!), path);
    succeeded(recover(restored, path));
    expect(await connect(restored).erasedFile.findMany()).toMatchObject([
      { storageKey: 'someone/resource/something', removedAt: null },
    ]);
    const holds = async (what: string) =>
      (
        await connect(restored).$queryRawUnsafe<{ holds: boolean }[]>(`SELECT (${what}) AS holds`)
      )[0]!.holds;
    for (const what of [
      `(SELECT account_state FROM witness_user WHERE id = ${id('a3')}) = 'suspended'`,
      `(SELECT state FROM organisation_membership WHERE id = ${id('1a2')}) = 'suspended'`,
      `(SELECT state FROM workspace_membership WHERE id = ${id('2a2')}) = 'revoked'`,
      `(SELECT expires_at <= now() FROM workspace_membership WHERE id = ${id('2a3')})`,
      `NOT EXISTS (SELECT 1 FROM role_assignment WHERE user_id = ${id('a3')})`,
      `(SELECT status FROM workspace WHERE id = ${id('e1')}) = 'closed'`,
      `(SELECT retention_hold_reason IS NOT NULL FROM co_design_session WHERE id = ${id('301')})`,
      `(SELECT retention_hold_reason IS NOT NULL FROM record WHERE id = ${id('f3')})`,
      `(SELECT withdrawn_at IS NOT NULL FROM participant_consent_record WHERE id = ${id('601')})`,
      `(SELECT withdrawn_at IS NOT NULL AND identity_mode = 'anonymous' AND display_name <> 'Participant'
        FROM session_participant WHERE id = ${id('401')})`,
      `(SELECT withdrawn_at IS NOT NULL FROM evidence WHERE id = ${id('701')})`,
      `(SELECT community_restriction_id = ${id('f4')} FROM knowledge_entity WHERE id = ${id('801')})`,
      `(SELECT default_sensitivity = 'restricted' AND validation_policy->>'permitsExternalPublication' = 'false'
          AND validation_policy->>'requiresCommunityValidation' = 'true' FROM knowledge_domain)`,
      `(SELECT retracted_at IS NOT NULL AND 'community_restricted' = ANY(perspective_tags)
        FROM knowledge_assertion WHERE id = ${id('b01')})`,
      `NOT EXISTS (SELECT 1 FROM co_design_session WHERE id = ${id('302')})`,
      `NOT EXISTS (SELECT 1 FROM identity_link WHERE id = ${id('b2')})`,
      `EXISTS (SELECT 1 FROM removed_address)`,
      `EXISTS (SELECT 1 FROM former_work_address WHERE mailbox_hash = repeat('a', 64))`,
      `(SELECT notification_withheld_at IS NOT NULL FROM witness_user WHERE id = ${id('a1')})`,
      `(SELECT email IS DISTINCT FROM 'ana@agency.example' FROM witness_user WHERE id = ${id('a2')})`,
      `(SELECT binding = ${id('f6')} AND rules = repeat('d', 64) AND NOT settled FROM identity_provider_state)`,
      `(SELECT NOT enabled AND second_factors = '{otp:aa,otp:bb}' AND second_factor_required AND unsettled FROM provider_identity WHERE id = 'someone')`,
      `(SELECT sha256 = repeat('c', 64) FROM identity_backup WHERE id = ${id('f7')})`,
      `(SELECT sha256 = repeat('d', 64) FROM witness_backup WHERE id = ${id('f8')})`,
      // Its own is on record too, and it no longer counts as one that was just restored.
      `(SELECT count(*) = 2 FROM witness_backup) AND NOT EXISTS (SELECT 1 FROM restored_backup)`,
    ]) {
      expect(await holds(what), what).toBe(true);
    }
  }, 120_000);

  it('gives no work sign-in more than it had beside a personal one that was lost', async () => {
    const name = await create('before_own');
    migrate(name);
    const path = join(folder, 'before_own');
    succeeded(enrol(name, path));
    const db = connect(name);
    const [eve, gus, hana] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [id, who] of [
      [eve, 'eve'],
      [gus, 'gus'],
      [hana, 'hana'],
    ] as const) {
      await db.user.create({
        data: { id, email: mail(who), displayName: who, accountState: 'active' },
      });
    }
    // One sign-in each, which nobody has said anything about yet.
    const eves = await liveSession(db, eve, { email: mail('eve') });
    const guss = await liveSession(db, gus, { email: mail('gus', 'gus.example') });
    const hanas = await liveSession(db, hana, { email: mail('hana') });
    const [employer, council] = [randomUUID(), randomUUID()];
    const memberships: Record<string, string> = {};
    for (const [id, label] of [
      [employer, 'Employer'],
      [council, 'Council'],
    ] as const) {
      await db.organisation.create({ data: { id, name: `${label} ${run}` } });
      memberships[id] = randomUUID();
      // Given to no sign-in in particular, so whatever opens the account reaches it.
      await db.organisationMembership.create({
        data: { id: memberships[id], organisationId: id, userId: eve, state: 'active' },
      });
      await db.roleAssignment.create({
        data: {
          ...{ id: randomUUID(), scopeType: 'organisation', organisationId: id },
          ...{ userId: eve, role: 'admin' },
        },
      });
    }
    const subject = async (of: LiveSession) =>
      (await db.identityLink.findUniqueOrThrow({ where: { id: of.signInId } })).providerSubject;
    const [evesSubject, gussSubject] = [await subject(eves), await subject(guss)];
    const backups = join(folder, 'before-own-backups');
    succeeded(command('backup.sh', [backups], name));
    const [dump] = readdirSync(backups).filter((file) => file.endsWith('.dump.cms'));

    // The employer's becomes a work one, and Eve adds one of her own, which the council is given to.
    await db.organisationMembership.update({
      where: { id: memberships[employer]! },
      data: { identityLinkId: eves.signInId },
    });
    const own = { email: mail('eve', 'home.example'), personal: true };
    const evesOwn = await liveSession(db, eve, own);
    await db.organisationMembership.update({
      where: { id: memberships[council]! },
      data: { identityLinkId: evesOwn.signInId },
    });
    // Gus says that the one there is, is his own.
    await db.identityLink.update({ where: { id: guss.signInId }, data: { personal: true } });
    await liveSession(db, gus, { email: mail('gus') });
    // Hana's provider no longer vouches for her address.
    await db.identityLink.update({
      where: { id: hanas.signInId },
      data: { emailConfirmed: false },
    });
    succeeded(command('ship-journal.js', [], name, archiveAt(path)));

    const restored = await restoreInto('before_own_back', join(backups, dump!), path);
    const back = connect(restored);
    // As the backup has it, the employer's sign-in reaches all of it.
    expect(
      await back.identityLink.findUniqueOrThrow({ where: { id: eves.signInId } }),
    ).toMatchObject({ personal: false, institutional: false });
    const settled = recover(restored, path);
    succeeded(settled);
    expect(JSON.parse(settled.out)).toMatchObject({
      signInsRemoved: 0,
      signInsReclassified: 3,
      personalSignInsLost: 1,
    });
    succeeded(check(restored));
    const links = await back.identityLink.findMany();
    const link = (of: LiveSession) => links.find(({ id }) => id === of.signInId);
    expect(link(eves)).toMatchObject({ personal: false, institutional: true });
    expect(link(guss)).toMatchObject({ personal: true });
    expect(link(hanas)).toMatchObject({ emailConfirmed: false });
    // Nothing was added to an account, or moved to another.
    expect(links).toHaveLength(3);
    const accounts = await back.user.findMany({ where: { personalSignInLostAt: { not: null } } });
    expect(accounts.map(({ id }) => id)).toEqual([eve]);

    const api = await start(restored, DEVELOPMENT);
    expect(api.up, api.said()).toBe(true);
    const atWorkAgain = await signIn(api.base, evesSubject, mail('eve'));
    const ask = async (method: string, route: string, body?: object) => {
      const response = await fetch(`${api.base}/api/v1/${route}`, {
        method,
        headers: {
          authorization: `Bearer ${atWorkAgain.cookie}`,
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as unknown };
    };
    const me = await ask('GET', 'me');
    expect(me.body).toMatchObject({ id: eve, personalAccess: 'personal_sign_in_lost' });
    // What the employer gave it, and not what Eve is in the council with.
    expect((me.body as { organisations: { id: string }[] }).organisations).toMatchObject([
      { id: employer },
    ]);
    expect((await ask('GET', `organisations/${employer}/memberships`)).status).toBe(200);
    expect((await ask('GET', `organisations/${council}/memberships`)).status).toBe(403);
    // Nor can it be made the personal one, or bring in another, or open what is private.
    const lost = { status: 403, body: { error: { code: 'PERSONAL_SIGN_IN_LOST' } } };
    expect(await ask('GET', 'me/sign-ins')).toMatchObject({
      body: { readOnly: true, personalLost: true, mayConfirmPersonal: false, mayAddWork: false },
    });
    for (const [method, route, body] of [
      ['PUT', 'me/sign-ins/personal', { controlledByMeAlone: true }],
      ['POST', 'me/sign-ins', { personal: 'new' }],
      ['POST', 'me/personal-workspace', {}],
      ['PATCH', 'me', { bio: 'x' }],
    ] as const) {
      expect(await ask(method, route, body), route).toMatchObject(lost);
    }
    // Gus's own is his own again, and opens what is private to him.
    const gusAgain = await signIn(api.base, gussSubject, mail('gus', 'gus.example'));
    const his = await fetch(`${api.base}/api/v1/me`, {
      headers: { authorization: `Bearer ${gusAgain.cookie}` },
    });
    expect(await his.json()).toMatchObject({ id: gus, personalAccess: 'open' });
  }, 120_000);

  it('never writes to a former employer again where the owner had chosen another address', async () => {
    const name = await create('destinations');
    migrate(name);
    const path = join(folder, 'destinations');
    succeeded(enrol(name, path));
    const db = connect(name);
    const people = ['ida', 'jon', 'kim', 'lea', 'max'] as const;
    const ids = Object.fromEntries(people.map((who) => [who, randomUUID()]));
    const work: Record<string, LiveSession> = {};
    for (const who of people) {
      await db.user.create({
        data: { id: ids[who]!, email: mail(who), displayName: who, accountState: 'active' },
      });
      work[who] = await liveSession(db, ids[who]!, { email: mail(who) });
    }
    const home = (who: string) => mail(who, 'home.example');
    // Jon had said in so many words that work was where to write to him.
    await db.user.update({ where: { id: ids['jon']! }, data: { notificationEmail: mail('jon') } });
    // Kim and Lea had their own sign-in before the backup, and were still written to at work.
    const kims = await liveSession(db, ids['kim']!, { email: home('kim'), personal: true });
    await liveSession(db, ids['lea']!, { email: home('lea'), personal: true });
    const backups = join(folder, 'destinations-backups');
    succeeded(command('backup.sh', [backups], name));
    const [dump] = readdirSync(backups).filter((file) => file.endsWith('.dump.cms'));

    const before = await start(name, { ...DEPLOYED, ...archiveAt(path) });
    expect(before.up, before.said()).toBe(true);
    const choose = async (base: string, by: LiveSession, signInId: string) =>
      fetch(`${base}/api/v1/me/sign-ins/notified`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${by.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ signInId }),
      });
    for (const who of ['ida', 'jon'] as const) {
      const own = await liveSession(db, ids[who]!, { email: home(who), personal: true });
      expect((await choose(before.base, own, own.signInId)).status).toBe(200);
    }
    expect((await choose(before.base, kims, kims.signInId)).status).toBe(200);
    for (const who of ['ida', 'jon', 'kim'] as const) {
      expect(await notificationAddress(db, ids[who]!)).toBe(home(who));
    }
    before.stop();
    succeeded(command('ship-journal.js', [], name, archiveAt(path)));
    // Nor does the archive have an address, or a hash of one that anybody could look up.
    const archived = segmentsIn(path)
      .map((file) => readFileSync(join(path, ENVIRONMENT, file), 'utf8'))
      .join('');
    expect(archived).toContain('destination_hash');
    for (const who of people) {
      for (const address of [mail(who), home(who)]) {
        expect(archived).not.toContain(address);
        expect(archived).not.toContain(sha256(address));
      }
    }

    // Twice from the same backup: what the first recovery did is in the archive too.
    for (const label of ['destinations_1', 'destinations_2']) {
      const restored = await restoreInto(label, join(backups, dump!), path);
      const back = connect(restored);
      // As the backup has it, Witness would write to the employer.
      expect(await notificationAddress(back, ids['ida']!)).toBe(mail('ida'));
      expect(await notificationAddress(back, ids['jon']!)).toBe(mail('jon'));
      const settled = recover(restored, path);
      succeeded(settled);
      expect(JSON.parse(settled.out)).toMatchObject({ notificationsWithheld: 2 });
      expect(await notificationAddress(back, ids['ida']!)).toBeNull();
      expect(await notificationAddress(back, ids['jon']!)).toBeNull();
      // Kim's own sign-in is still there, so where she chose is known.
      expect(await notificationAddress(back, ids['kim']!)).toBe(home('kim'));
      // Lea and Max changed nothing, and nothing changes for them.
      expect(await notificationAddress(back, ids['lea']!)).toBe(mail('lea'));
      expect(await notificationAddress(back, ids['max']!)).toBe(mail('max'));
    }
  }, 120_000);

  it('gives nobody more by their role, or by losing an exception made for them', async () => {
    const name = await create('roles');
    migrate(name);
    const path = join(folder, 'roles');
    succeeded(enrol(name, path));
    const db = connect(name);
    const [host, program, other] = [randomUUID(), randomUUID(), randomUUID()];
    await db.organisation.create({ data: { id: host, name: `Roles ${run}` } });
    for (const id of [program, other]) {
      await db.workspace.create({ data: { id, organisationId: host, name: 'Program' } });
    }
    const changes = [
      // What they had, what they were given instead, and what is left.
      ['contributor', 'reviewer', null],
      ['steward', 'billing_manager', null],
      ['admin', 'reader', 'reader'],
      ['reader', 'admin', 'reader'],
      ['facilitator', 'participant', 'participant'],
    ] as const;
    const people = changes.map(() => randomUUID());
    for (const [index, userId] of people.entries()) {
      await db.user.create({ data: { id: userId, displayName: 'x', accountState: 'active' } });
      const data = { id: randomUUID(), userId, state: 'active' };
      await db.organisationMembership.create({ data: { ...data, organisationId: host } });
      await db.roleAssignment.create({
        data: {
          ...{ id: randomUUID(), scopeType: 'organisation', organisationId: host },
          ...{ userId, role: changes[index]![0] },
        },
      });
    }
    const backups = join(folder, 'roles-backups');
    succeeded(command('backup.sh', [backups], name));
    const [dump] = readdirSync(backups).filter((file) => file.endsWith('.dump.cms'));
    for (const [index, userId] of people.entries()) {
      await db.roleAssignment.updateMany({
        where: { userId },
        data: { role: changes[index]![1] },
      });
    }
    // Shut out of one program only, by a membership the backup has nothing of.
    const now = new Date();
    const shutOut = { userId: people[3]!, createdAt: now };
    const suspended = randomUUID();
    await db.workspaceMembership.create({
      data: { ...shutOut, id: suspended, workspaceId: program, state: 'active' },
    });
    await db.workspaceMembership.update({
      where: { id: suspended },
      data: { state: 'suspended' },
    });
    // And of another from a day that nobody knows whether it has passed.
    const ending = randomUUID();
    const expiresAt = new Date(now.getTime() + 60_000);
    await db.workspaceMembership.create({
      data: { ...shutOut, id: ending, workspaceId: other, state: 'active', expiresAt },
    });
    succeeded(command('ship-journal.js', [], name, archiveAt(path)));

    const restored = await restoreInto('roles_back', join(backups, dump!), path);
    const settled = recover(restored, path);
    succeeded(settled);
    expect(JSON.parse(settled.out)).toMatchObject({ rolesWithheld: 2 });
    const back = connect(restored);
    for (const [index, userId] of people.entries()) {
      const [left] = await back.roleAssignment.findMany({ where: { userId } });
      expect(left?.role ?? null, changes[index]!.join(' ')).toBe(changes[index]![2]);
    }
    // For whoever decides: what it was in the backup, and what it became.
    const withheld = await back.auditEvent.findMany({
      where: {
        action: 'security_change.reapplied',
        metadata: { path: ['withheld'], equals: 'review' },
      },
    });
    expect(withheld.map(({ metadata }) => metadata)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ restored: 'contributor', recorded: 'reviewer' }),
        expect.objectContaining({ restored: 'steward', recorded: 'billing_manager' }),
      ]),
    );
    const memberships = await back.workspaceMembership.findMany({ orderBy: { state: 'asc' } });
    expect(memberships).toHaveLength(2);
    expect(memberships.map(({ state }) => state)).toEqual(['suspended', 'suspended']);
  }, 120_000);

  describe('when a decision is made just before the host is lost', () => {
    const id = (end: string) => `00000000-0000-4000-8000-${end.padStart(12, '0')}`;
    const program = `workspaces/${id('e1')}`;
    const erasure = `${program}/retention/co_design_session/${id('302')}/erasure`;
    const revoke = [
      'POST',
      `organisations/${id('d1')}/memberships/${id('1a3')}/status`,
      { action: 'revoke' },
    ] as const;
    const withdraw = [
      'POST',
      `${program}/sessions/${id('301')}/participants/${id('401')}/consent/withdraw`,
      { expectedVersion: 1 },
    ] as const;
    const revoked = async (db: PrismaService) =>
      (await db.organisationMembership.findUnique({ where: { id: id('1a3') } }))?.state ===
      'revoked';
    const withdrawn = async (db: PrismaService) =>
      (await db.participantConsentRecord.findUnique({ where: { id: id('601') } }))?.withdrawnAt !==
      null;
    const erased = async (db: PrismaService) =>
      (await db.coDesignSession.count({ where: { id: id('302') } })) === 0;

    /** An installation with people in it, its backup, and the API it is used through. */
    async function inUse(label: string) {
      const name = await create(label);
      migrate(name);
      const path = join(folder, label);
      succeeded(enrol(name, path));
      const seed = here('../../../../scripts/release/rehearsal/seed.sql');
      const seeded = spawnSync('psql', ['-Xq', '-v', 'ON_ERROR_STOP=1', '-f', seed, plain(name)], {
        encoding: 'utf8',
      });
      expect(seeded.status, seeded.stderr).toBe(0);
      succeeded(command('ship-journal.js', [], name, archiveAt(path)));
      const backups = join(folder, `${label}-backups`);
      succeeded(command('backup.sh', [backups], name));
      const [dump] = readdirSync(backups).filter((file) => file.endsWith('.dump.cms'));
      const api = await start(name, { ...DEPLOYED, ...archiveAt(path) });
      expect(api.up, api.said()).toBe(true);
      const ask = async (method: string, route: string, body?: object, token = 'admin-session') => {
        const response = await fetch(`${api.base}/api/v1/${route}`, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        return {
          status: response.status,
          body: (text === '' ? null : JSON.parse(text)) as Record<string, unknown> | null,
          unconfirmed: response.headers.get('x-witness-unconfirmed-changes') === 'true',
        };
      };
      await ask('PUT', `${program}/retention`, { months: 12 });
      return { name, path, dump: join(backups, dump!), api, ask };
    }
    type InUse = Awaited<ReturnType<typeof inUse>>;

    /** No warning, and nothing left of it but the archive and the backup. */
    async function loseAndRecover({ name, path, dump, api }: InUse): Promise<PrismaService> {
      api.kill();
      const db = new PrismaClient();
      await db.$executeRawUnsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
      await db.$disconnect();
      const restored = await restoreInto(`${name.split('_')[2]}_back`, dump, path);
      succeeded(recover(restored, path));
      return connect(restored);
    }

    it.each([
      ['revocation', async ({ ask }: InUse) => ask(...revoke), revoked],
      ['withdrawal', async ({ ask }: InUse) => ask(...withdraw), withdrawn],
      [
        'erasure',
        async ({ ask }: InUse) =>
          ask('POST', erasure, { plan: (await ask('GET', erasure)).body!['plan'] }),
        erased,
      ],
    ] as const)(
      'the %s that somebody was told is done is still in force after a recovery',
      async (label, decide, inForce) => {
        const place = await inUse(label);
        // Nothing is asked in between: the answer is the last this host does.
        const answer = await decide(place);
        const back = await loseAndRecover(place);
        expect(answer).toMatchObject({ status: 200, unconfirmed: false });
        expect(await inForce(back)).toBe(true);
      },
      60_000,
    );

    it('nobody was told that it is final while the archive could not be reached', async () => {
      const place = await inUse('outage');
      const { name, path, ask } = place;
      const away = `${path}-away`;
      renameSync(path, away);
      writeFileSync(path, '');
      const notFinal = {
        status: 503,
        unconfirmed: true,
        body: { error: { code: 'SECURITY_CHANGE_NOT_CONFIRMED' } },
      };
      expect(await ask(...revoke)).toMatchObject(notFinal);
      // In force all the same.
      const db = connect(name);
      expect(await revoked(db)).toBe(true);
      // Not when it is asked for again, whatever comes of that. Other work goes on.
      expect(await ask(...revoke)).toMatchObject(notFinal);
      expect(await ask('GET', 'me')).toMatchObject({ status: 200, unconfirmed: true });
      const other = await ask('PUT', `${program}/retention`, { months: 24 });
      expect(other).toMatchObject({ status: 200, unconfirmed: true });
      // The archive comes back, and then so does the answer.
      rmSync(path);
      renameSync(away, path);
      await until(async () => !(await ask('GET', 'me')).unconfirmed);
      expect((await ask(...revoke)).status).not.toBe(503);
      await db.$disconnect();
      expect(await revoked(await loseAndRecover(place))).toBe(true);
    }, 120_000);
  });

  describe('when two instances of the API run', () => {
    it('neither says that something is final that the other could not confirm', async () => {
      const id = (end: string) => `00000000-0000-4000-8000-${end.padStart(12, '0')}`;
      const name = await create('two');
      migrate(name);
      const path = join(folder, 'two');
      succeeded(enrol(name, path));
      const seed = here('../../../../scripts/release/rehearsal/seed.sql');
      const seeded = spawnSync('psql', ['-Xq', '-v', 'ON_ERROR_STOP=1', '-f', seed, plain(name)], {
        encoding: 'utf8',
      });
      expect(seeded.status, seeded.stderr).toBe(0);
      succeeded(command('ship-journal.js', [], name, archiveAt(path)));
      const settings = { ...DEPLOYED, ...archiveAt(path) };
      const [first, second] = [await start(name, settings), await start(name, settings)];
      expect(first.up && second.up, first.said() + second.said()).toBe(true);
      type Api = typeof first;
      const ask = async (api: Api, method: string, route: string, body?: object) => {
        const response = await fetch(`${api.base}/api/v1/${route}`, {
          method,
          headers: { authorization: 'Bearer admin-session', 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const answer = (await response.json()) as { error?: { code: string } };
        const unconfirmed = response.headers.get('x-witness-unconfirmed-changes') === 'true';
        return { status: response.status, code: answer.error?.code, unconfirmed };
      };
      const membership = (end: string) => `organisations/${id('d1')}/memberships/${id(end)}/status`;
      const revoke = (api: Api, end: string) =>
        ask(api, 'POST', membership(end), { action: 'revoke' });
      const notFinal = { status: 503, code: 'SECURITY_CHANGE_NOT_CONFIRMED', unconfirmed: true };

      const away = `${path}-away`;
      renameSync(path, away);
      writeFileSync(path, '');
      expect(await revoke(first, '1a3')).toEqual(notFinal);
      const db = connect(name);
      const states = async () =>
        (await db.organisationMembership.findMany({ orderBy: { id: 'asc' } })).map((m) => m.state);
      expect(await states()).toEqual(['active', 'active', 'revoked']);
      // The other one never saw that request, and says the same of it, and of everything.
      expect(await revoke(second, '1a3')).toEqual(notFinal);
      expect(await ask(second, 'GET', 'me')).toMatchObject({ status: 200, unconfirmed: true });
      // Work that takes nothing away goes on at both.
      for (const api of [first, second]) {
        const bio = await ask(api, 'PUT', `workspaces/${id('e1')}/retention`, { months: 12 });
        expect(bio).toMatchObject({ status: 200, unconfirmed: true });
      }
      // Both at once, for another person.
      const both = await Promise.all([revoke(first, '1a2'), revoke(second, '1a2')]);
      expect(both).toEqual([notFinal, notFinal]);

      // The one that did it is lost, and the other goes by what it left behind.
      first.kill();
      expect(await revoke(second, '1a3')).toEqual(notFinal);
      // None starts in its place before the archive can be asked.
      expect((await start(name, settings)).up).toBe(false);

      rmSync(path);
      renameSync(away, path);
      await until(async () => !(await ask(second, 'GET', 'me')).unconfirmed);
      for (const end of ['1a2', '1a3']) {
        expect(await revoke(second, end)).toMatchObject({ unconfirmed: false });
        expect((await revoke(second, end)).code).not.toBe('SECURITY_CHANGE_NOT_CONFIRMED');
      }
      const third = await start(name, settings);
      expect(third.up, third.said()).toBe(true);
      expect((await revoke(third, '1a3')).code).not.toBe('SECURITY_CHANGE_NOT_CONFIRMED');
      // Nothing is left to wait for.
      await until(async () => (await db.unconfirmedRequest.count()) === 0);
    }, 180_000);
  });

  describe('is refused, and stays closed, when the archive', () => {
    const last = (path: string) => join(path, ENVIRONMENT, segmentsIn(path).at(-1)!);
    const rewrite = (file: string, change: (text: string) => string) =>
      writeFileSync(file, change(readFileSync(file, 'utf8')));

    it.each([
      [
        'is empty',
        (path: string) => rmSync(join(path, ENVIRONMENT), { recursive: true }),
        'nothing',
      ],
      [
        'lacks its last segment',
        // What is left is whole, signed and in order. Only the checkpoint knows.
        (path: string) => unlinkSync(last(path)),
        'Something is missing from it',
      ],
      [
        'lacks one in between',
        (path: string) => unlinkSync(join(path, ENVIRONMENT, segmentsIn(path).at(-2)!)),
        'is missing',
      ],
      [
        'has one that was cut short',
        (path: string) => rewrite(last(path), (text) => text.slice(0, text.length / 2)),
        'is damaged',
      ],
      [
        'has one that was altered',
        (path: string) => rewrite(last(path), (text) => text.replace('rehearsal', 'Rehearsal')),
        'not signed',
      ],
      [
        'has no checkpoint',
        (path: string) => rmSync(join(path, '_checkpoints'), { recursive: true }),
        'has no checkpoint',
      ],
      [
        'has a checkpoint from when the service could still answer',
        (path: string) => {
          rmSync(join(path, '_checkpoints'), { recursive: true });
          silentFor(path, 5);
          const early = inspect(path, ['--service-stopped']);
          expect(early.ok).toBe(false);
          expect(early.said).toContain('may still be answering');
        },
        'could still have been answering',
      ],
      [
        'has a checkpoint that somebody else signed',
        (path: string) => {
          rmSync(join(path, '_checkpoints'), { recursive: true });
          const env = { WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY: newKey() };
          inspect(path, ['--service-stopped'], env);
        },
        'not signed by a trusted checkpoint key',
      ],
    ])(
      '%s',
      async (_, damage, reason) => {
        const name = await restoreInto(`refused${databases.length}`);
        const path = copyOfArchive(name);
        checkpoint(path);
        damage(path);
        const refused = attempt(name, path);
        expect(refused.ok).toBe(false);
        expect(refused.said).toContain(reason);
        expect(check(name).said).toContain('is not settled');
        const api = await start(name, { ...DEPLOYED, ...archiveAt(path) });
        expect(api).toMatchObject({ up: false, code: 1 });
        // As it was: nothing was half applied.
        expect(await connect(name).authSession.count()).toBeGreaterThan(0);
      },
      60_000,
    );

    it('is from another environment, or signed with a key nobody trusts', async () => {
      const name = await restoreInto('foreign');
      const path = copyOfArchive('foreign');
      checkpoint(path);
      const elsewhere = attempt(name, path, { WITNESS_ENVIRONMENT_ID: 'rehearsal-x' });
      expect(elsewhere.said).toContain("not 'rehearsal-x'");
      const another = { WITNESS_SECURITY_ARCHIVE_SIGNING_KEY: newKey() };
      expect(attempt(name, path, another).said).toContain('not signed by a trusted key');
      // A key that was replaced is still trusted, if it is said to be.
      const trusting = { WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS: publicOf(signingKey) };
      succeeded(attempt(name, path, { ...another, ...trusting }));
    }, 60_000);

    it('went on after it was checked, whatever anybody says of when the service stopped', async () => {
      const name = await restoreInto('went_on');
      const path = copyOfArchive('went_on');
      checkpoint(path);
      // Something still uses the old database.
      succeeded(command('ship-journal.js', [], live, archiveAt(path)));
      expect(attempt(name, path).said).toContain('after the last checkpoint');
      // There is nothing to say it with any more.
      const args = ['--stopped-at', new Date(0).toISOString()];
      expect(command('recover-database.js', args, name, archiveAt(path)).ok).toBe(false);
      expect(check(name).ok).toBe(false);
    }, 60_000);

    it('is where the only keys are that could vouch for it', async () => {
      const name = await restoreInto('own_word');
      const path = copyOfArchive('own_word');
      checkpoint(path);
      // Not on the machine that recovers, and not the service's own.
      const withTheKey = { WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY: keepersKey };
      expect(attempt(name, path, withTheKey).said).toContain('belongs to whoever looks after');
      const itself = { WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS: publicOf(signingKey) };
      expect(attempt(name, path, itself).said).toContain('a key of the service itself');
      expect(check(name).ok).toBe(false);
    }, 60_000);
  });

  it('cannot be passed off as an installation that is enrolled for the first time', async () => {
    // From before there was an archive, as far as the database itself knows.
    const name = await create('early');
    migrate(name);
    const refused = enrol(name, copyOfArchive('early'));
    expect(refused.ok).toBe(false);
    expect(refused.said).toContain('not its first enrolment');
    expect(check(name).said).toContain('not enrolled');
    expect(attempt(name, sent).said).toContain('before the database was enrolled');
    // Where there is no history yet, it is a first time.
    succeeded(enrol(name, join(folder, 'early-new')));
    succeeded(check(name));
  }, 60_000);

  it('tells an old state of the server’s own files, which looks just like the current one', async () => {
    const name = await create('snapshot');
    migrate(name);
    const path = join(folder, 'snapshot');
    succeeded(enrol(name, path));
    const db = connect(name);
    // Such a copy keeps its seal, so only what is outside the database can tell.
    const then = await db.securityJournalState.findUniqueOrThrow({ where: { id: 1 } });
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, displayName: 'x', accountState: 'active' } });
    const api = await start(name, { ...DEPLOYED, ...archiveAt(path) });
    expect(api.up, api.said()).toBe(true);
    // Not found, rather than closed.
    const status = async () => (await fetch(`${api.base}/api/v1/me`)).status;
    expect(await status()).toBe(401);
    await db.user.update({ where: { id: userId }, data: { accountState: 'suspended' } });
    // Sent within moments, and by nobody's asking.
    const suspended = () =>
      segmentsIn(path).some((file) =>
        readFileSync(join(path, ENVIRONMENT, file), 'utf8').includes('suspended'),
      );
    await until(async () => suspended());

    // The files are put back under it.
    await db.$executeRawUnsafe('ALTER TABLE "security_journal" DISABLE TRIGGER USER');
    await db.$executeRawUnsafe(
      `DELETE FROM "security_journal" WHERE "sequence" > ${then.sequence}`,
    );
    await db.$executeRawUnsafe('ALTER TABLE "security_journal" ENABLE TRIGGER USER');
    await db.securityJournalState.update({
      where: { id: 1 },
      data: { ...then, confirmedAt: null },
    });
    await until(async () => (await status()) === 503);
    expect(await (await fetch(`${api.base}/api/v1/me`)).json()).toMatchObject({
      error: { code: 'ACCESS_RESTRICTED' },
    });
    expect((await fetch(`${api.base}/health`)).status).toBe(200);
    await until(async () => check(name).said.includes('old copy'));
    api.stop();
    const next = await start(name, { ...DEPLOYED, ...archiveAt(path) });
    expect(next).toMatchObject({ up: false, code: 1 });
    // It is recovered like any other.
    succeeded(recover(name, path));
    succeeded(check(name));
  }, 120_000);

  it('is rehearsed on a copy, and only on one', async () => {
    expect(command('rehearse-recovery.js', [], live).said).toContain('only runs in');
    const db = new PrismaClient();
    await db.$executeRawUnsafe('DROP DATABASE IF EXISTS "witness_rehearsal" WITH (FORCE)');
    await db.$executeRawUnsafe('CREATE DATABASE "witness_rehearsal"');
    await db.$disconnect();
    databases.push('witness_rehearsal');
    succeeded(command('restore.sh', [archive, backupKey], 'witness_rehearsal', vouchedFor(sent)));
    const before = segmentsIn(sent).length;
    const rehearsed = command('rehearse-recovery.js', [], 'witness_rehearsal');
    succeeded(rehearsed);
    expect(JSON.parse(rehearsed.out)).toMatchObject({ changesApplied: 1, accessReduced: 1 });
    // It wrote nothing to the real archive, and opened nothing.
    expect(segmentsIn(sent)).toHaveLength(before);
    expect(check('witness_rehearsal').ok).toBe(false);
  }, 60_000);

  it('is served only while the archive answers', async () => {
    const name = await create('silent');
    migrate(name);
    const path = join(folder, 'silent');
    succeeded(enrol(name, path));
    // A folder that cannot be made.
    const nowhere = join(archive, 'nowhere');
    const api = await start(name, { ...DEPLOYED, ...archiveAt(nowhere) });
    expect(api).toMatchObject({ up: false, code: 1 });
    expect(api.said()).toContain('could not be asked');

    const other = await start(name, { ...DEPLOYED, ...archiveAt(path) });
    expect(other.up, other.said()).toBe(true);
    // Longer ago than is allowed, with no way to send again.
    rmSync(path, { recursive: true });
    writeFileSync(path, '');
    await connect(name)
      .$executeRaw`UPDATE "security_journal_state" SET "confirmed_at" = now() - interval '1 hour'`;
    await until(async () => (await fetch(`${other.base}/api/v1/me`)).status === 503);
    const ready = (await (await fetch(`${other.base}/ready`)).json()) as {
      components: Record<string, { status: string }>;
    };
    expect(ready.components['schema']!.status).toBe('down');
  }, 60_000);

  it('is written down in order, without any name, address or reason', async () => {
    const db = connect(live);
    const all = segmentsIn(sent)
      .map((file) => readFileSync(join(sent, ENVIRONMENT, file), 'utf8'))
      .join('\n');
    for (const secret of [
      'ana',
      'ben',
      'agency.example',
      'home.example',
      'Host',
      'Private',
      'Mere',
    ]) {
      expect(all).not.toMatch(new RegExp(`\\b${secret}\\b`, 'u'));
    }
    const entries = await db.securityJournalEntry.findMany({ orderBy: { sequence: 'asc' } });
    expect(entries.map(({ sequence }) => Number(sequence))).toEqual(entries.map((_, i) => i + 1));
    // Not by the service either.
    await expect(db.securityJournalEntry.updateMany({ data: { body: '{}' } })).rejects.toThrow(
      /only ever added to/u,
    );
    await expect(db.securityJournalEntry.deleteMany()).rejects.toThrow(/only ever added to/u);
    await expect(db.$executeRaw`TRUNCATE "security_journal"`).rejects.toThrow(/only ever added/u);
    // Whoever looks after the archive can check it without the database, and hears
    // from it when the service has gone quiet.
    const path = copyOfArchive('looked_after');
    const looked = inspect(path);
    expect(looked.said).not.toContain('closed, or gone');
    expect(JSON.parse(looked.out)).toMatchObject({
      serviceSilent: false,
      shortcomings: [],
    });
    silentFor(path, 30);
    const quiet = inspect(path);
    expect(quiet).toMatchObject({ ok: false, said: expect.stringContaining('closed, or gone') });
  }, 60_000);

  it('leaves the database as it was if the archive turns out to be damaged', async () => {
    const name = await create('damaged');
    migrate(name);
    const whole = readFileSync(archive);
    succeeded(enrol(name, join(folder, 'damaged')));
    const damaged = join(folder, 'damaged.archive');
    writeFileSync(damaged, whole.subarray(0, Math.floor(whole.length * 0.9)));
    const over = command('restore.sh', [damaged, backupKey], name, {
      ...vouchedFor(sent),
      WITNESS_RESTORE_CONFIRM: name,
    });
    expect(over.ok).toBe(false);
    // Neither emptied nor replaced: it is still the one that was sealed.
    expect(check(name)).toMatchObject({ ok: true });
  }, 60_000);

  it('is only ever encrypted, and opens with its own key alone', async () => {
    const file = readFileSync(archive);
    for (const text of ['PGDMP', 'witness_user', 'agency.example', `Host ${run}`]) {
      expect(file.includes(text), text).toBe(false);
    }
    const nowhere = join(folder, 'none');
    const without = command('backup.sh', [nowhere], live, { WITNESS_BACKUP_CERTIFICATE: '' });
    expect(without).toMatchObject({ ok: false, said: expect.stringContaining('none is made') });

    const name = await create('other_key');
    const other = join(folder, 'other.key');
    newCertificate(join(folder, 'other.crt'), other);
    const wrong = command('restore.sh', [archive, other], name, vouchedFor(sent));
    expect(wrong).toMatchObject({ ok: false, said: expect.stringContaining('as it was') });
    // It says which one is needed.
    expect(wrong.said).toContain(`belongs to certificate ${fingerprint(certificate)}`);
    const altered = join(folder, 'altered.dump.cms');
    const changed = Buffer.from(file);
    changed[Math.floor(changed.length / 2)]! ^= 1;
    writeFileSync(altered, changed);
    const refused = command('restore.sh', [altered, backupKey], name, vouchedFor(sent));
    expect(refused).toMatchObject({ ok: false, said: expect.stringContaining('no such backup') });
    const [{ tables }] = await connect(name).$queryRaw<[{ tables: bigint }]>`
      SELECT count(*) AS tables FROM information_schema.tables WHERE table_schema = 'public'`;
    expect(Number(tables)).toBe(0);
  }, 60_000);

  it('is not recovered unless it is on record, whoever could encrypt it', async () => {
    // Everybody who has the certificate can make one that opens with the right key.
    const forged = join(folder, 'forged.dump.cms');
    const made = spawnSync('bash', [
      ...['-c', FORGE, '-', backupKey, archive, certificate, forged],
    ]);
    expect(made.status, made.stderr.toString()).toBe(0);
    // Whatever would run a statement of it, or could open it, says that it was called.
    const stubs = join(folder, 'stubs');
    const called = join(folder, 'called');
    mkdirSync(stubs);
    for (const tool of ['psql', 'pg_restore', 'openssl']) {
      writeFileSync(join(stubs, tool), `#!/bin/sh\necho ${tool} >>'${called}'\nexit 1\n`);
      chmodSync(join(stubs, tool), 0o700);
    }
    const watched = { ...vouchedFor(sent), PATH: `${stubs}:${process.env['PATH']}` };
    const name = await create('forged');
    for (const force of [{}, { WITNESS_RESTORE_CONFIRM: name }]) {
      const refused = command('restore.sh', [forged, backupKey], name, { ...watched, ...force });
      expect(refused).toMatchObject({ ok: false, said: expect.stringContaining('no such backup') });
      expect(refused.said).toContain('Nothing was decrypted, and no database was touched');
      expect(existsSync(called)).toBe(false);
    }
    // The real one gets as far as that.
    expect(command('restore.sh', [archive, backupKey], name, watched).ok).toBe(false);
    expect(readFileSync(called, 'utf8')).toMatch(/^psql/u);

    // By whatever other way it got there, it is not recovered.
    const restored = await restoreInto('smuggled');
    const db = connect(restored);
    await db.restoredBackup.update({ where: { id: 1 }, data: { sha256: '0'.repeat(64) } });
    const late = recover(restored, copyOfArchive('smuggled'));
    expect(late).toMatchObject({ ok: false, said: expect.stringContaining('no such backup') });
    expect(check(restored).ok).toBe(false);
  }, 60_000);

  it('is on record only by what the keeper of the archive vouches for', async () => {
    const name = await create('vouched');
    const ask = (path: string, env = {}) =>
      command('restore.sh', [archive, backupKey], name, { ...archiveAt(path), ...env });
    const path = copyOfArchive('asked');
    expect(ask(path).said).toContain('has no checkpoint');
    // One of somebody else's.
    const env = { WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY: newKey() };
    inspect(path, [], env);
    expect(ask(path).said).toContain('not signed by a trusted checkpoint key');

    // The service itself can add what it likes, and it counts for nothing until it was looked at.
    const own = await create('vouched_own');
    migrate(own);
    const there = join(folder, 'vouched-own');
    succeeded(enrol(own, there));
    // The service need not have stopped for this.
    expect(JSON.parse(inspect(there).out)).toMatchObject({ checkpoint: expect.any(String) });
    const backups = join(folder, 'vouched-backups');
    succeeded(command('backup.sh', [backups], own));
    succeeded(command('ship-journal.js', [], own, archiveAt(there)));
    const [file] = backupsIn(backups);
    const early = command('restore.sh', [file!, backupKey], name, archiveAt(there));
    expect(early).toMatchObject({
      ok: false,
      said: expect.stringContaining('have another checkpoint made'),
    });
    inspect(there);
    // Nor by a history that was changed since.
    const [first] = segmentsIn(there);
    const at = join(there, ENVIRONMENT, first!);
    const whole = readFileSync(at, 'utf8');
    writeFileSync(at, whole.replace('rehearsal', 'Rehearsal'));
    expect(command('restore.sh', [file!, backupKey], name, archiveAt(there)).said).toContain(
      'not signed by a trusted key',
    );
    writeFileSync(at, whole);
    const empty = connect(name);
    const [{ tables }] = await empty.$queryRaw<[{ tables: bigint }]>`
      SELECT count(*) AS tables FROM information_schema.tables WHERE table_schema = 'public'`;
    expect(Number(tables)).toBe(0);
    await empty.$disconnect();
    succeeded(command('restore.sh', [file!, backupKey], name, archiveAt(there)));
  }, 60_000);

  it('opens with the key it was made for, however often that was replaced since', async () => {
    const name = await create('rotated');
    migrate(name);
    const path = join(folder, 'rotated');
    succeeded(enrol(name, path));
    const backups = join(folder, 'rotated-backups');
    succeeded(command('backup.sh', [backups], name));
    const [older] = backupsIn(backups);
    // The next certificate. Its key is kept encrypted, and its passphrase by somebody else.
    const [next, plainKey, lockedKey, passphrase] = ['crt', 'plain', 'key', 'passphrase'].map(
      (end) => join(folder, `next.${end}`),
    ) as [string, string, string, string];
    newCertificate(next, plainKey);
    writeFileSync(passphrase, randomUUID(), { mode: 0o600 });
    const locked = spawnSync('openssl', [
      ...['pkcs8', '-topk8', '-v2', 'aes-256-cbc', '-in', plainKey, '-out', lockedKey],
      ...['-passout', `file:${passphrase}`],
    ]);
    expect(locked.status, locked.stderr.toString()).toBe(0);
    // Names have the second they are from.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    succeeded(command('backup.sh', [backups], name, { WITNESS_BACKUP_CERTIFICATE: next }));
    const newer = backupsIn(backups).at(-1)!;
    expect(newer).not.toBe(older);
    succeeded(command('ship-journal.js', [], name, archiveAt(path)));

    const listed = command('restore.sh', ['--list'], name, vouchedFor(path));
    succeeded(listed);
    const sum = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
    expect(
      listed.out
        .trim()
        .split('\n')
        .map((line) => line.split(' ').slice(1)),
    ).toEqual([
      ['witness', sum(older!), fingerprint(certificate)],
      ['witness', sum(newer), fingerprint(next)],
    ]);

    const into = await create('rotated_back');
    const open = (file: string, key: string, env = {}) =>
      command('restore.sh', [file, key], into, {
        ...vouchedFor(path),
        ...{ WITNESS_RESTORE_CONFIRM: into },
        ...env,
      });
    const withPassphrase = { WITNESS_BACKUP_KEY_PASSPHRASE_FILE: passphrase };
    const crossed = open(older!, lockedKey, withPassphrase);
    expect(crossed).toMatchObject({ ok: false, said: expect.stringContaining('as it was') });
    expect(crossed.said).toContain(fingerprint(certificate));
    expect(open(newer, backupKey).said).toContain(fingerprint(next));
    const wrong = join(folder, 'wrong.passphrase');
    writeFileSync(wrong, 'something else');
    expect(open(newer, lockedKey, { WITNESS_BACKUP_KEY_PASSPHRASE_FILE: wrong }).ok).toBe(false);
    for (const [file, key, env] of [
      [older!, backupKey, {}],
      [newer, lockedKey, withPassphrase],
    ] as const) {
      succeeded(open(file, key, env));
      const copy = join(folder, `recovered-${randomUUID()}`);
      cpSync(path, copy, { recursive: true });
      succeeded(recover(into, copy));
      succeeded(check(into));
      // What was taken since is known again, with the certificate it is for.
      const back = connect(into);
      const known = await back.witnessBackup.findMany({ orderBy: { takenAt: 'asc' } });
      expect(known.map((one) => one.certificateSha256)).toEqual(
        [certificate, next].map(fingerprint),
      );
      await back.$disconnect();
    }

    // One that is on record and does not decrypt to its end leaves nothing behind.
    const changed = readFileSync(newer);
    changed[Math.floor(changed.length / 2)]! ^= 1;
    const altered = join(folder, 'altered-on-record.dump.cms');
    writeFileSync(altered, changed);
    await connect(name).witnessBackup.create({ data: { id: randomUUID(), sha256: sum(altered) } });
    succeeded(command('ship-journal.js', [], name, archiveAt(path)));
    const broken = open(altered, lockedKey, withPassphrase);
    expect(broken).toMatchObject({ ok: false, said: expect.stringContaining('as it was') });
    expect(broken.said).toContain('encrypted for certificate unknown');
    succeeded(check(into));
  }, 120_000);

  describe('from before an upgrade to this release', () => {
    /** The migrations up to that one, as the release that ended with it had them. */
    function migrateAsOf(name: string, last: string): void {
      const old = join(folder, `as-of-${last}`);
      cpSync(join(PACKAGE, 'prisma'), old, {
        recursive: true,
        filter: (path) => {
          const found = /migrations\/(\d{14}_[^/]+)/u.exec(path)?.[1];
          return found === undefined || found <= last;
        },
      });
      const result = spawnSync(
        'npx',
        ['prisma', 'migrate', 'deploy', '--schema', join(old, 'schema.prisma')],
        { cwd: PACKAGE, encoding: 'utf8', env: { ...process.env, DATABASE_URL: at(name) } },
      );
      if (result.status !== 0) throw new Error(result.stderr);
    }

    it.each([
      ['with a security archive only', 'archive_only', '20261226130000_security_journal'],
      ['with an identity provider as well', 'identity', '20261227120000_identity_provider'],
    ])(
      '%s is recovered by it, and so is the one from after',
      async (_, label, last) => {
        const name = await create(`up_${label}`);
        migrateAsOf(name, last);
        const provider = await create(`up_${label}_idp`);
        const knowsProvider = label === 'identity';
        const path = join(folder, `up-${label}`);
        const db = connect(name);
        const seed = here('../../../../scripts/release/rehearsal/seed.sql');
        const seeded = spawnSync(
          'psql',
          ['-Xq', '-v', 'ON_ERROR_STOP=1', '-f', seed, plain(name)],
          { encoding: 'utf8' },
        );
        expect(seeded.status, seeded.stderr).toBe(0);
        // Enrolled, as the older release did it. What sends the journal is the same in both.
        await db.$executeRaw`UPDATE security_journal_state
          SET environment = ${ENVIRONMENT}, incarnation = gen_random_uuid()`;
        const ship = () => succeeded(command('ship-journal.js', [], name, archiveAt(path)));
        ship();
        if (knowsProvider) {
          const there = connect(provider);
          await there.$executeRaw`CREATE SCHEMA witness_identity`;
          await there.$executeRaw`CREATE TABLE witness_identity.state (backup_id uuid)`;
          await there.$executeRaw`INSERT INTO witness_identity.state VALUES (NULL)`;
          await there.$disconnect();
        }

        // This release's scripts, on that schema, as deploy.sh runs them first.
        const backups = join(folder, `up-${label}-backups`);
        const env = { WITNESS_IDENTITY_ADMIN_DATABASE_URL: plain(provider) };
        const taken = command('backup.sh', [backups], name);
        succeeded(taken);
        expect(taken.said).not.toContain('WARNING: this database');
        succeeded(command('identity-backup.sh', [backups], name, env));
        const [before] = backupsIn(backups);
        ship();
        const onRecord = command('restore.sh', ['--list'], name, vouchedFor(path)).out;
        for (const system of ['witness', 'keycloak']) {
          const [file] = backupsIn(backups, system);
          const sum = createHash('sha256').update(readFileSync(file!)).digest('hex');
          expect(onRecord).toContain(`${system} ${sum} ${fingerprint(certificate)}`);
        }

        // Somebody loses their access between that backup and the migration.
        const revoked = '00000000-0000-4000-8000-0000000001a3';
        await db.organisationMembership.update({
          where: { id: revoked },
          data: { state: 'revoked' },
        });
        ship();
        migrate(name);
        // The migrated database knows them, with their certificate.
        const certificates = [{ certificateSha256: fingerprint(certificate) }];
        const select = { certificateSha256: true };
        expect(await db.witnessBackup.findMany({ select })).toEqual(certificates);
        expect(await db.identityBackup.findMany({ select })).toEqual(certificates);

        await new Promise((resolve) => setTimeout(resolve, 1100));
        succeeded(command('backup.sh', [backups], name));
        ship();
        const after = backupsIn(backups).at(-1)!;
        expect(after).not.toBe(before);
        await db.$disconnect();

        // The host is lost during the upgrade, or right after it.
        for (const [when, file] of [
          ['before', before!],
          ['after', after],
        ] as const) {
          const back = await restoreInto(`up_${label}_${when}`, file, path);
          const copy = join(folder, `up-${label}-${when}`);
          cpSync(path, copy, { recursive: true });
          if (when === 'before') {
            expect(command('recover-database.js', [], back, archiveAt(copy)).ok).toBe(false);
          }
          migrate(back);
          expect(check(back).said).toContain('is not settled');
          succeeded(recover(back, copy));
          succeeded(check(back));
          const there = connect(back);
          expect(
            await there.organisationMembership.findUniqueOrThrow({ where: { id: revoked } }),
          ).toMatchObject({ state: 'revoked' });
          expect(await there.witnessBackup.count()).toBe(2);
          expect(await there.identityBackup.findMany({ select })).toEqual(certificates);
        }
      },
      180_000,
    );
  });

  it('is not restored over a database that something is still connected to', async () => {
    const name = await restoreInto('busy');
    const db = connect(name);
    await db.$queryRaw`SELECT 1`;
    const over = command('restore.sh', [archive, backupKey], name, {
      ...vouchedFor(sent),
      WITNESS_RESTORE_CONFIRM: name,
    });
    expect(over.ok).toBe(false);
    expect(over.said).toContain('still connected');
  }, 60_000);

  describe('and an API from another release', () => {
    it.each([
      [
        'an older one',
        `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "finished_at", "applied_steps_count")
         VALUES ('x', 'x', '29990101000000_from_later', now(), 1)`,
        'does not know migration 29990101000000_from_later',
      ],
      [
        'a newer one',
        `DELETE FROM "_prisma_migrations" WHERE "migration_name" LIKE '%_database_seal'`,
        'has not been applied',
      ],
      [
        'one built from another version of a migration',
        `UPDATE "_prisma_migrations" SET "checksum" = 'x' WHERE "migration_name" LIKE '%_database_seal'`,
        'is not the one applied',
      ],
      [
        'one whose migration broke off',
        `UPDATE "_prisma_migrations" SET "finished_at" = NULL WHERE "migration_name" LIKE '%_database_seal'`,
        'did not finish',
      ],
    ])(
      'refuses to start: %s',
      async (_, change, reason) => {
        const name = await create(`other${databases.length}`);
        migrate(name);
        await connect(name).$executeRawUnsafe(change);
        // In every profile, a developer's included.
        const api = await start(name, DEVELOPMENT);
        expect(api).toMatchObject({ up: false, code: 1 });
        expect(api.said()).toContain(reason);
      },
      60_000,
    );

    it('says it is not ready when the database is migrated under it', async () => {
      const name = await create('under');
      migrate(name);
      const api = await start(name, DEVELOPMENT);
      const schema = async () =>
        (
          (await (await fetch(`${api.base}/ready`)).json()) as {
            components: Record<string, { status: string }>;
          }
        ).components['schema']!.status;
      expect(await schema()).toBe('ok');
      await connect(name).$executeRawUnsafe(
        `INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "finished_at", "applied_steps_count")
         VALUES ('x', 'x', '29990101000000_from_later', now(), 1)`,
      );
      await until(async () => (await schema()) === 'down');
      // Every other request is refused as well.
      expect((await fetch(`${api.base}/api/v1/workspaces`)).status).toBe(503);
    }, 60_000);

    it('signs nobody in if it is from before these checks', async () => {
      const name = await create('before');
      migrate(name);
      // What such an API reads on every request.
      await expect(
        connect(name).$queryRawUnsafe(`SELECT "token_hash" FROM "auth_session"`),
      ).rejects.toThrow(/token_hash/u);
    }, 60_000);
  });
});
