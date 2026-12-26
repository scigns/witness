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
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SignInsService } from '../authn/sign-ins.service.js';
import type { PrismaService } from '../infrastructure/prisma.service.js';
import { liveSession, type LiveSession } from '../../test/live-session.js';
import { recordRevocations, settleRestoredDatabase, type RevocationRecord } from './restoration.js';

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
};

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

  function command(file: string, args: string[], database: string, input?: string, env = {}) {
    const inOps = file.endsWith('.sh');
    const result = spawnSync(
      inOps ? 'bash' : process.execPath,
      [inOps ? join(SCRIPTS, file) : join(DIST, 'operations', file), ...args],
      {
        cwd: PACKAGE,
        encoding: 'utf8',
        input,
        env: { ...process.env, ...env, DATABASE_URL: inOps ? plain(database) : at(database) },
      },
    );
    return {
      ok: result.status === 0,
      said: `${result.stdout}${result.stderr}`,
      out: result.stdout,
    };
  }
  const check = (database: string) => command('check-database.js', ['--deployed'], database);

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
  const restoreInto = async (label: string) => {
    const name = await create(label);
    const restored = command('restore.sh', [archive], name);
    succeeded(restored);
    return name;
  };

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
      if (up) return { base, port, up: true, code: null, said: () => said };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { base, port, up: false, code: api.exitCode, said: () => said };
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
  let early: RevocationRecord;
  let recorded: string;
  let joinedAtWork: string;
  const subjects: Record<string, string> = {};

  beforeAll(async () => {
    live = await create('live');
    migrate(live);
    // Empty and just made, so it is known not to be a copy.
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
    early = await recordRevocations(db);
    // The backup knows of something that happened after that record.
    await new SignInsService(db).setNotified(ana, atHome.token, atHome.signInId);

    const taken = command('backup.sh', [folder], live);
    succeeded(taken);
    archive = join(
      folder,
      readdirSync(folder).find((name) => name.endsWith('.dump'))!,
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
    const written = command('record-revocations.js', [], live);
    succeeded(written);
    recorded = written.out;
  }, 180_000);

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

  it('is not served until it is settled, by whatever means it was restored', async () => {
    const name = await restoreInto('unsettled');
    const db = connect(name);
    // The backup is from when the work sign-in still opened the account.
    expect(await db.identityLink.count({ where: { id: atWork.signInId } })).toBe(1);
    expect(await db.authSession.count({ where: { id: atWork.sessionId } })).toBe(1);

    const checked = check(name);
    expect(checked.ok).toBe(false);
    expect(checked.said).toContain('is not settled');
    const api = await start(name, DEPLOYED);
    expect(api).toMatchObject({ up: false, code: 1 });
    expect(api.said()).toContain('is not settled');
    // Migrating it does not make it look like a new one.
    migrate(name);
    expect(check(name).ok).toBe(false);
  }, 60_000);

  it('gives nobody back a sign-in, session, membership or invitation that was revoked', async () => {
    const name = await restoreInto('settled');
    const settled = command('settle-restored-database.js', [], name, recorded);
    succeeded(settled);
    expect(JSON.parse(settled.out)).toEqual({
      signInsRemoved: 1,
      // Both of the workspace's, and the organisation's own.
      invitationsRevoked: 3,
      membershipsEnded: 1,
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
        orderBy: { state: 'asc' },
      }),
    ).toEqual(
      expect.arrayContaining([
        { userId: ana, state: 'active' },
        { userId: ben, state: 'revoked' },
        { userId: invited, state: 'revoked' },
      ]),
    );
    // Nothing was moved: the account keeps its own remaining sign-in, and its id.
    expect(await db.identityLink.findMany({ where: { userId: ana } })).toMatchObject([
      { id: atHome.signInId, personal: true },
    ]);
    expect(await db.user.findUniqueOrThrow({ where: { id: ana } })).toMatchObject({ email: null });
    const [event] = await db.auditEvent.findMany({ where: { subjectType: 'database' } });
    expect(event).toMatchObject({ action: 'database.restored', metadata: { signInsRemoved: '1' } });

    // The API starts on it, and the old ways in are closed over HTTP too.
    const api = await start(name, { WITNESS_DEPLOYMENT_PROFILE: 'development' });
    expect(api.up).toBe(true);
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

    // Copied once more, it is a restored backup again.
    const second = await create('second');
    const again = join(folder, 'again');
    expect(command('backup.sh', [again], name).ok).toBe(true);
    const dump = readdirSync(again).find((file) => file.endsWith('.dump'))!;
    expect(command('restore.sh', [join(again, dump)], second).ok).toBe(true);
    expect(check(second).said).toContain('is not settled');
  }, 120_000);

  it('is settled only on evidence from after the backup, or an exact admission that there is none', async () => {
    const name = await restoreInto('evidence');
    const db = connect(name);
    await expect(settleRestoredDatabase(db, early, 90)).rejects.toThrow(/older than the backup/u);
    expect(command('settle-restored-database.js', [], name, '{"password":"x"}').said.trim()).toBe(
      'Standard input is not a record of revocations.',
    );
    const asked = command('settle-restored-database.js', ['--unknown-since', '?'], name);
    expect(asked.ok).toBe(false);
    expect(check(name).ok).toBe(false);
    expect(await db.authSession.count()).toBeGreaterThan(0);

    const since = /knows of is (\S+)\.\s*$/u.exec(asked.said)![1]!;
    expect(command('settle-restored-database.js', ['--unknown-since', since], name).ok).toBe(true);
    // Even then nobody is signed in and no invitation waits, and it is on record.
    expect(await db.authSession.count()).toBe(0);
    expect(await db.workspaceInvitation.count({ where: { status: 'pending' } })).toBe(0);
    const [event] = await db.auditEvent.findMany({ where: { subjectType: 'database' } });
    expect(event!.metadata).toMatchObject({ revocationsUnknownSince: since });
    // The work sign-in is back, as nobody could know, and still opens nothing private.
    expect(await db.identityLink.findUnique({ where: { id: atWork.signInId } })).toMatchObject({
      personal: false,
      institutional: true,
    });
  }, 60_000);

  it('is recorded without any name or address', () => {
    for (const secret of ['ana', 'ben', 'agency.example', 'home.example', 'Host']) {
      expect(recorded).not.toContain(secret);
    }
  });

  it('leaves the database as it was if the archive turns out to be damaged', async () => {
    const name = await create('damaged');
    migrate(name);
    const whole = readFileSync(archive);
    const damaged = join(folder, 'damaged.archive');
    writeFileSync(damaged, whole.subarray(0, Math.floor(whole.length * 0.9)));
    const over = command('restore.sh', [damaged], name, undefined, {
      WITNESS_RESTORE_CONFIRM: name,
    });
    expect(over.ok).toBe(false);
    // Neither emptied nor replaced: it is still the one that was sealed.
    expect(check(name)).toMatchObject({ ok: true });
  }, 60_000);

  it('is not restored over a database that something is still connected to', async () => {
    const name = await restoreInto('busy');
    const db = connect(name);
    await db.$queryRaw`SELECT 1`;
    const over = command('restore.sh', [archive], name, undefined, {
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
        const api = await start(name, { WITNESS_DEPLOYMENT_PROFILE: 'development' });
        expect(api).toMatchObject({ up: false, code: 1 });
        expect(api.said()).toContain(reason);
      },
      60_000,
    );

    it('says it is not ready when the database is migrated under it', async () => {
      const name = await create('under');
      migrate(name);
      const api = await start(name, { WITNESS_DEPLOYMENT_PROFILE: 'development' });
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
      expect(await schema()).toBe('down');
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
