/**
 * Backing up, restoring and recovering the identity provider, against a real
 * Keycloak and PostgreSQL, with the scripts, commands and built API that an
 * operator would use. The tests are one history, in order.
 *
 * Needs the build, KEYCLOAK_HOME (see keycloak-rig.ts), `openssl` and the
 * PostgreSQL client. Without them it is skipped, except in CI, where that fails.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signReceipt } from '../backups/receipt.js';
import {
  freePort,
  inWords,
  Keycloak,
  Mailbox,
  pause,
  type AdminApi,
  type Browser,
  type Page,
} from '../../test/keycloak-rig.js';

const url = process.env['DATABASE_URL'] ?? '';
const distribution = process.env['KEYCLOAK_HOME'] ?? '';
if (process.env['CI'] !== undefined && url !== '' && distribution === '') {
  throw new Error('KEYCLOAK_HOME must be set in CI: these tests may not be left out there.');
}

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const PACKAGE = here('../..');
const DIST = here('../../dist');
const SCRIPTS = here('../../../../scripts/ops');
const ENVIRONMENT = 'rehearsal-identity';
const [WEB, CALLBACK] = [
  'https://witness.invalid',
  'https://api.witness.invalid/api/v1/auth/callback',
];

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

/** What an authenticator app shows for this secret. */
function oneTimeCode(secret: string): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', secret).update(counter).digest();
  const at = digest.at(-1)! & 15;
  return String((digest.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** All that Keycloak tells its administrator when its database refuses something. */
const REFUSED = /: (400|409|500) /u;

/** Made for each run, and good for nothing else. */
const newPassword = () => `Aa1-${randomUUID()}`;

interface Said {
  readonly ok: boolean;
  readonly said: string;
  readonly out: string;
}
/** Fails with what the command said, not only that it did. */
const succeeded = (result: Said) => expect(result.ok, result.said).toBe(true);

describe.skipIf(url === '' || distribution === '')('the identity provider, restored', () => {
  const run = randomUUID().slice(0, 8);
  const folder = mkdtempSync(join(tmpdir(), 'witness-identity-'));
  const [archive, backups] = [join(folder, 'archive'), join(folder, 'backups')];
  const provider = `witness_idp_${run}`;
  const [keycloakRole, serviceRole] = [`idp_owner_${run}`, `idp_service_${run}`];
  /** Witness's own, and what it becomes when that is recovered. */
  const [first, second, third] = [
    `witness_id_a_${run}`,
    `witness_id_b_${run}`,
    `witness_id_c_${run}`,
  ];
  /** What it becomes when this host is lost during its enrolment. */
  const lost = ['cut', 'lost', 'kept'].map((name) => `witness_id_${name}_${run}`);
  const [signingKey, keepersKey, verifiersKey] = [newKey(), newKey(), newKey()];
  const [certificate, privateKey] = [join(folder, 'backup.crt'), join(folder, 'backup.key')];
  const mailbox = new Mailbox();
  const clients: PrismaClient[] = [];
  const running: ChildProcess[] = [];
  const ADMIN = { username: 'first-administrator', password: newPassword() };
  const SECOND = { username: 'second-administrator', password: newPassword() };
  const THIRD = { username: 'third-administrator', password: newPassword() };

  let keycloak: Keycloak;
  let admin: AdminApi;
  let api: {
    base: string;
    stop: (signal?: NodeJS.Signals) => Promise<void>;
    said: () => string;
  };
  let live = first;

  const at = (name: string, role?: string) => {
    const there = new URL(url);
    there.pathname = `/${name}`;
    if (role !== undefined) [there.username, there.password] = [role, 'only-for-tests'];
    return there.toString();
  };
  const jdbc = (name: string) => `jdbc:postgresql://${new URL(url).host}/${name}`;
  const connect = (name: string, role?: string) => {
    const db = new PrismaClient({ datasourceUrl: at(name, role), log: [] });
    clients.push(db);
    return db;
  };
  /** Opened and closed again: whoever restores or recovers must be alone there. */
  async function sql<T = unknown>(name: string, text: string, role?: string): Promise<T[]> {
    const db = new PrismaClient({ datasourceUrl: at(name, role), log: [] });
    try {
      return await db.$queryRawUnsafe<T[]>(text);
    } finally {
      await db.$disconnect();
    }
  }
  const onServer = (text: string) => sql(new URL(url).pathname.slice(1), text);

  const settings = () => ({
    WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
    S3_ENDPOINT: '',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
    OIDC_ISSUER: keycloak.issuer,
    KEYCLOAK_CLIENT_ID: 'witness-api',
    JWT_AUDIENCE: 'witness-api',
    WITNESS_WEB_ORIGIN: WEB,
    WITNESS_PUBLIC_URL: WEB,
    WITNESS_OIDC_REDIRECT_URI: CALLBACK,
    WITNESS_OPERATOR_ALERT_EMAIL: 'operator@witness.invalid',
    WITNESS_ENVIRONMENT_ID: ENVIRONMENT,
    WITNESS_SECURITY_ARCHIVE_KIND: 'directory',
    WITNESS_SECURITY_ARCHIVE_DIRECTORY: archive,
    WITNESS_SECURITY_ARCHIVE_SIGNING_KEY: signingKey,
    WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS: publicOf(keepersKey),
    WITNESS_IDENTITY_DATABASE_URL: at(provider, serviceRole),
    WITNESS_BACKUP_VERIFIER_KEYS: publicOf(verifiersKey),
    NODE_EXTRA_CA_CERTS: keycloak.certificate,
  });

  function command(
    file: string,
    args: string[] = [],
    env: Record<string, string> = {},
    input = '',
  ): Said {
    const script = file.endsWith('.sh');
    const result = spawnSync(
      script ? 'bash' : process.execPath,
      [script ? join(SCRIPTS, file) : join(DIST, 'operations', file), ...args],
      {
        cwd: PACKAGE,
        encoding: 'utf8',
        input,
        env: {
          ...process.env,
          ...settings(),
          DATABASE_URL: script ? at(live).replace(/\?.*$/u, '') : at(live),
          WITNESS_IDENTITY_ADMIN_DATABASE_URL: at(provider),
          WITNESS_BACKUP_CERTIFICATE: certificate,
          KEYCLOAK_DB_USER: keycloakRole,
          ...env,
        },
      },
    );
    const said = `${result.stdout}${result.stderr}`;
    return { ok: result.status === 0, said, out: result.stdout };
  }

  async function startApi(): Promise<void> {
    const port = await freePort();
    const server = spawn(process.execPath, [join(DIST, 'main.js')], {
      cwd: PACKAGE,
      env: { ...process.env, ...settings(), DATABASE_URL: at(live), WITNESS_API_PORT: `${port}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.push(server);
    let said = '';
    server.stdout.on('data', (chunk: Buffer) => (said += chunk.toString()));
    server.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
    const base = `http://127.0.0.1:${port}`;
    const stop = async (signal?: NodeJS.Signals) => {
      if (server.exitCode !== null || server.signalCode !== null) return;
      const ended = new Promise((resolve) => server.once('exit', resolve));
      server.kill(signal);
      await ended;
    };
    api = { base, stop, said: () => said };
    for (let attempt = 0; attempt < 100 && server.exitCode === null; attempt += 1) {
      const up = await fetch(`${base}/health`).then(
        ({ ok }) => ok,
        () => false,
      );
      if (up) return;
      await pause(100);
    }
    throw new Error(`The API did not start: ${said}`);
  }

  // ── People, their browsers and what they do ──────────────────────────────

  const mail = (name: string, host = 'agency.example') => `${name}-${run}@${host}`;
  /** Each one's id at Keycloak. */
  const ids: Record<string, string> = {};

  async function register(name: string, email = mail(name)): Promise<void> {
    await admin('POST', '/users', {
      ...{ username: email, email, emailVerified: true, enabled: true },
      ...{ firstName: name, lastName: 'Test' },
      credentials: [{ type: 'password', value: `${name}-Password-1`, temporary: false }],
    });
    const [found] = (await admin('GET', `/users?exact=true&email=${email}`)) as { id: string }[];
    ids[name] = found!.id;
  }
  async function invite(name: string): Promise<void> {
    // Closed again, or by the end there are more than the server lets in.
    const db = new PrismaClient({ datasourceUrl: at(live), log: [] });
    const data = { id: randomUUID(), email: mail(name), displayName: name };
    await db.user.create({ data: { ...data, accountState: 'invited' } });
    await db.$disconnect();
  }

  const answer = (path: string, init: RequestInit = {}) =>
    fetch(path.startsWith('http') ? path : `${api.base}${path}`, { redirect: 'manual', ...init });
  const as = (cookie: string) => ({ cookie: `witness_session=${cookie}`, origin: WEB });

  interface Outcome {
    readonly cookie?: string | undefined;
    /** Why Witness did not let them in. */
    readonly refused?: string | null;
    /** What Keycloak showed instead of letting them go. */
    readonly shown?: string;
    readonly to?: string;
  }
  /** What Witness makes of what Keycloak sent back. */
  async function comeBack(page: Page, cookie?: string): Promise<Outcome> {
    if (page.left === null) return { shown: inWords(page) };
    expect(page.left.toString()).toMatch(CALLBACK);
    const { headers } = await answer(
      `/api/v1/auth/callback${page.left.search}`,
      cookie === undefined ? {} : { headers: as(cookie) },
    );
    const to = headers.get('location')!;
    const given = /^witness_session=([^;]+)/u.exec(headers.get('set-cookie') ?? '')?.[1];
    return { cookie: given, refused: new URL(to).searchParams.get('reason'), to };
  }
  /** Where Witness sends them for this, or the reason that it does not. */
  async function begin(path = 'login'): Promise<string> {
    const { headers } = await answer(`/api/v1/auth/${path}`);
    return headers.get('location')!;
  }
  async function signIn(
    name: string,
    { password = `${name}-Password-1`, email = mail(name), browser = keycloak.browser() } = {},
  ): Promise<Outcome> {
    const page = await browser.open(await begin());
    return comeBack(await browser.submit(page, { username: email, password, credentialId: '' }));
  }
  const accountOf = async (cookie: string | undefined) => {
    const response = await answer('/api/v1/me', { headers: as(cookie ?? '') });
    if (!response.ok) return response.status;
    return ((await response.json()) as { id: string }).id;
  };

  async function askForLink(email: string, browser: Browser): Promise<string> {
    const before = mailbox.messages.filter(({ to }) => to === email).length;
    const page = await browser.open(await begin('forgot-password'));
    await browser.submit(page, { username: email });
    return mailbox.linkFor(email, before);
  }
  /** Opens a link from an email, and goes on where Keycloak asks whether to. */
  async function follow(link: string, browser: Browser): Promise<Page> {
    const page = await browser.open(link);
    const onward = /<a href="([^"]+)"[^>]*>[^<]*(?:proceed|continue|click here)/iu.exec(page.text);
    return onward === null ? page : browser.open(onward[1]!.replaceAll('&amp;', '&'));
  }
  const setPassword = (page: Page, password: string, browser: Browser) =>
    browser.submit(page, { 'password-new': password, 'password-confirm': password });
  const choose = async (link: string, password: string, browser: Browser) =>
    setPassword(await follow(link, browser), password, browser);
  /** The only one of that system there. */
  const backupIn = (where: string, system = 'keycloak') =>
    join(
      folder,
      where,
      readdirSync(join(folder, where)).find((n) => n.startsWith(system) && n.endsWith('.cms'))!,
    );
  /** From before it was held, let alone enrolled. */
  const earlyBackup = () => backupIn('early');
  function takeBoth(where: string): void {
    succeeded(command('backup.sh', [join(folder, where)]));
    succeeded(command('identity-backup.sh', [join(folder, where)]));
  }
  const latestBackup = () =>
    join(
      backups,
      readdirSync(backups)
        .filter((name) => /^keycloak-.*\.cms$/u.test(name))
        .sort()
        .at(-1)!,
    );
  const reasonAt = (location: string) => new URL(location).searchParams.get('reason');
  async function until(met: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await met()) return;
      await pause(200);
    }
    throw new Error(`It did not happen. ${api.said().slice(-1500)}`);
  }
  /** A second factor, as Keycloak keeps one. */
  const addFactor = (name: string, secret: string) =>
    change(name, {
      credentials: [
        {
          type: 'otp',
          secretData: JSON.stringify({ value: secret }),
          credentialData: JSON.stringify({
            ...{ subType: 'totp', digits: 6, counter: 0, period: 30, algorithm: 'HmacSHA1' },
          }),
        },
      ],
    });
  async function removeFactors(name: string): Promise<void> {
    const all = (await admin('GET', `/users/${ids[name]}/credentials`)) as {
      id: string;
      type: string;
    }[];
    for (const { id, type } of all) {
      if (type === 'otp') await admin('DELETE', `/users/${ids[name]}/credentials/${id}`);
    }
  }
  const useForReset = (step: string) =>
    sql(
      provider,
      `UPDATE authentication_execution SET authenticator = '${step}' WHERE flow_id =
         (SELECT id FROM authentication_flow WHERE alias = 'Reset - Conditional OTP' AND realm_id =
           (SELECT id FROM realm WHERE name = 'witness'))
       AND authenticator IN ('auth-otp-form', 'reset-otp') RETURNING 1`,
    );
  const change = (name: string, what: object) => admin('PUT', `/users/${ids[name]}`, what);
  /** What Witness heard last, and only once the archive has all of it. */
  async function heardOf(name: string) {
    const [row] = await sql<{ enabled: boolean; factors: number; required: boolean }>(
      live,
      `SELECT enabled, cardinality(second_factors) AS factors, second_factor_required AS required
       FROM provider_identity, security_journal_state WHERE provider_identity.id = '${ids[name]}'
         AND archived_sequence = sequence AND NOT unsettled`,
    );
    return row;
  }

  /** Witness's own database, from its backup and the archive. The service is stopped. */
  function recoverWitness(name: string, dump = witnessDump): void {
    live = name;
    const then = new Date(Date.now() - 30 * 60_000);
    for (const file of readdirSync(join(archive, ENVIRONMENT))) {
      utimesSync(join(archive, ENVIRONMENT, file), then, then);
    }
    command('checkpoint-archive.js', ['--retention-days', '30', '--service-stopped'], {
      WITNESS_SECURITY_ARCHIVE_SIGNING_KEY: '',
      WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS: publicOf(signingKey),
      WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY: keepersKey,
    });
    succeeded(command('restore.sh', [dump, privateKey]));
    // Recovered itself first, or nothing can be said of the other.
    expect(command('recover-identity.js').ok).toBe(false);
    succeeded(command('recover-database.js'));
  }
  const loseArchive = () => {
    renameSync(archive, `${archive}-away`);
    writeFileSync(archive, '');
  };
  const findArchive = () => {
    rmSync(archive);
    renameSync(`${archive}-away`, archive);
  };
  const tellToSetUpAFactor = { requiredActions: ['CONFIGURE_TOTP'] };

  const isAllHeard = async () =>
    (await sql(provider, 'SELECT 1 FROM witness_identity.change')).length === 0;
  const isClosed = async () => reasonAt(await begin()) === 'sign_in_closed';

  /** The same person before and after, and what they had. */
  const before: Record<string, string> = {};
  let oldBrowser: Browser;
  let oldLink: string;
  let oldCookie: string;
  let witnessDump: string;

  beforeAll(async () => {
    await onServer(`CREATE ROLE "${keycloakRole}" LOGIN PASSWORD 'only-for-tests'`);
    await onServer(`CREATE DATABASE "${provider}" OWNER "${keycloakRole}"`);
    for (const name of [first, second, third, ...lost]) await onServer(`CREATE DATABASE "${name}"`);
    for (const [name, days] of [
      ['backup', '30'],
      ['other', '30'],
    ]) {
      const made = spawnSync('openssl', [
        ...['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', days!, '-subj', '/CN=backup'],
        ...['-keyout', join(folder, `${name}.key`), '-out', join(folder, `${name}.crt`)],
      ]);
      expect(made.status).toBe(0);
    }
    keycloak = await Keycloak.prepare(distribution, {
      KC_DB_USERNAME: keycloakRole,
      KC_DB_PASSWORD: 'only-for-tests',
      KC_BOOTSTRAP_ADMIN_USERNAME: ADMIN.username,
      KC_BOOTSTRAP_ADMIN_PASSWORD: ADMIN.password,
      WITNESS_OIDC_REDIRECT_URI: CALLBACK,
      WITNESS_WEB_ORIGIN: WEB,
      WITNESS_REALM_SEED_PASSWORD: newPassword(),
    });
    const migrated = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
      ...{ cwd: PACKAGE, encoding: 'utf8' as const },
      env: { ...process.env, DATABASE_URL: at(first) },
    });
    expect(migrated.status, migrated.stderr).toBe(0);
    const { out } = command('enrol-database.js', ['--describe']);
    const { lastActivity } = JSON.parse(out) as { lastActivity: string };
    succeeded(command('enrol-database.js', ['--in-use', lastActivity]));

    await keycloak.start(jdbc(provider));
    admin = await keycloak.admin(ADMIN.username, ADMIN.password);
    const smtpServer = {
      ...{ host: '127.0.0.1', port: `${await mailbox.start()}`, from: 'witness@witness.invalid' },
    };
    await admin('PUT', '', { smtpServer });
    await startApi();
  }, 240_000);

  afterAll(async () => {
    await api?.stop();
    for (const one of running) one.kill('SIGKILL');
    await keycloak?.remove();
    mailbox.stop();
    for (const one of clients) await one.$disconnect();
    const made = await onServer(`SELECT datname FROM pg_database WHERE datname LIKE '%${run}%'`);
    for (const { datname } of made as { datname: string }[]) {
      await onServer(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    }
    for (const role of [keycloakRole, serviceRole]) await onServer(`DROP ROLE IF EXISTS "${role}"`);
    rmSync(folder, { recursive: true, force: true });
  }, 60_000);

  const enrol = (env: Record<string, string> = {}) => {
    const { out } = command('enrol-identity.js', ['--describe']);
    const { lastActivity } = JSON.parse(out) as { lastActivity: string };
    return command('enrol-identity.js', ['--in-use', lastActivity], env);
  };
  /** Straight at Keycloak, whatever Witness would say. */
  async function letsIn(name: string, password = `${name}-Password-1`): Promise<boolean> {
    const to = new URL(`${keycloak.issuer}/protocol/openid-connect/auth`);
    to.search = new URLSearchParams({
      ...{ response_type: 'code', client_id: 'witness-api', redirect_uri: CALLBACK },
      ...{ scope: 'openid', state: 's', code_challenge_method: 'S256' },
      code_challenge: createHash('sha256').update('v'.repeat(43)).digest('base64url'),
    }).toString();
    const browser = keycloak.browser();
    const back = await browser.submit(await browser.open(to), { username: mail(name), password });
    return back.left?.searchParams.has('code') === true;
  }
  const HELD = /Nothing may change at the identity provider/u;
  /** By its own administrator, by people, and by whoever has the database. */
  async function expectHeld(): Promise<void> {
    const attempts = [
      admin('POST', '/users', { username: `new-${randomUUID()}`, enabled: true }),
      change('zoe', { enabled: false }),
      change('zoe', { email: mail('zoe', 'new.example') }),
      change('zoe', { firstName: 'Another' }),
      addFactor('zoe', 'zoes-secret'),
      admin('PUT', `/users/${ids['zoe']}/reset-password`, {
        ...{ type: 'password', value: newPassword(), temporary: false },
      }),
      admin('DELETE', `/users/${ids['zoe']}`),
      admin('PUT', '', { passwordPolicy: 'length(8)' }),
      admin('POST', '/clients', { clientId: 'another' }),
    ];
    for (const one of await Promise.allSettled(attempts)) {
      expect(one).toMatchObject({ status: 'rejected' });
      expect(String((one as PromiseRejectedResult).reason)).toMatch(REFUSED);
    }
    for (const statement of [
      `UPDATE user_entity SET enabled = false WHERE id = '${ids['zoe']}' RETURNING 1`,
      `DELETE FROM credential WHERE user_id = '${ids['zoe']}' RETURNING 1`,
      `UPDATE credential SET credential_data = '{}' WHERE user_id = '${ids['zoe']}' RETURNING 1`,
      'TRUNCATE user_attribute',
    ]) {
      await expect(sql(provider, statement)).rejects.toThrow(HELD);
    }
  }

  it('lets nobody sign in before it is enrolled, and holds only what may be enrolled', async () => {
    for (const path of ['login', 'register', 'forgot-password']) {
      expect(reasonAt(await begin(path))).toBe('sign_in_closed');
    }
    // Nor can a backup of it be recovered once it is, which it says.
    const early = command('identity-backup.sh', [join(folder, 'early')]);
    succeeded(early);
    expect(early.said).toMatch(/not enrolled yet/u);

    // While anything could still change, nobody could tell what a backup lacks.
    expect(enrol().said).toMatch(/Run hold-identity.js first/u);
    // Not with accounts that anybody could know the password of.
    await admin('POST', '/users', { username: 'witness-dev-tester', enabled: true });
    const [tester] = (await admin('GET', '/users?exact=true&username=witness-dev-tester')) as {
      id: string;
    }[];
    expect(command('hold-identity.js').said).toMatch(/only for testing \(witness-dev-tester\)/u);
    await admin('DELETE', `/users/${tester!.id}`);
    // Nor with Keycloak's own rules for a reset link.
    await useForReset('reset-otp');
    expect(command('hold-identity.js').said).toMatch(/past a second factor/u);
    await useForReset('auth-otp-form');
    await register('zoe');
    await invite('zoe');
  }, 60_000);

  it('changes nothing at Keycloak from then on, and still signs people in there', async () => {
    const held = command('hold-identity.js');
    succeeded(held);
    await expectHeld();
    expect(await letsIn('zoe')).toBe(true);

    // The release is given up, and is tried again on another day.
    succeeded(command('hold-identity.js', ['--abandon']));
    await change('zoe', { firstName: 'Zoë' });
    succeeded(command('hold-identity.js'));
    const again = command('hold-identity.js');
    succeeded(again);
    expect(JSON.parse(again.out)).not.toEqual(JSON.parse(held.out));

    // A part of it is taken away by hand, and is put back.
    await sql(
      provider,
      `DO $$ BEGIN ALTER TABLE user_entity DISABLE TRIGGER witness_identity__held; END $$`,
    );
    expect(enrol().said).toMatch(/Run hold-identity.js first/u);
    const whole = command('hold-identity.js');
    succeeded(whole);
    expect(JSON.parse(whole.out)).toEqual(JSON.parse(again.out));

    // Nothing that changes nobody is refused: Keycloak itself can be started again.
    await keycloak.stop();
    await keycloak.start(jdbc(provider));
    admin = await keycloak.admin(ADMIN.username, ADMIN.password);
    await expectHeld();
    expect(await letsIn('zoe')).toBe(true);
  }, 120_000);

  it('is enrolled only with a backup from under the hold, which can stand in for it', async () => {
    expect(enrol().said).toMatch(/no backup on record from after/u);
    takeBoth('held');
    expect(command('enrol-identity.js', ['--in-use', '?']).said).toMatch(/last used at/u);
    // The host is lost before the archive has heard of any enrolment. Both backups are
    // put back, and the release goes on with them.
    await api.stop();
    await keycloak.stop();
    succeeded(command('identity-restore.sh', [backupIn('held'), privateKey]));
    await expect(sql(provider, 'SELECT 1', keycloakRole)).rejects.toThrow();
  }, 60_000);

  /** Both databases and the server, and what is left is the archive and the backups. */
  async function loseHostDuringEnrolment(name: string): Promise<void> {
    const [main, away] = [live, `${archive}-main`];
    cpSync(archive, away, { recursive: true, preserveTimestamps: true });
    // Not the state from before the hold, although that is on record as well.
    recoverWitness(name, backupIn('held', 'witness'));
    expect(command('identity-restore.sh', [earlyBackup(), privateKey])).toMatchObject({
      ...{ ok: false, said: expect.stringMatching(/it was not held then/u) },
    });
    succeeded(command('identity-restore.sh', [backupIn('held'), privateKey]));
    const recovered = command('recover-identity.js');
    succeeded(recovered);
    expect(JSON.parse(recovered.out)).toMatchObject({
      ...{ copy: 'restored', identities: 1, retired: 0, revoked: 0, addressesInDoubt: 0 },
      ...{ unheard: 0, unsettled: 0, secondFactorsMissing: 0, signInRulesDiffer: false },
    });
    // It is in use again, so it is held no longer, and what happens is in the archive.
    keycloak.makeAdministrator(jdbc(provider), SECOND.username, SECOND.password);
    await keycloak.start(jdbc(provider));
    await startApi();
    expect(await isClosed()).toBe(false);
    expect(await letsIn('zoe')).toBe(false);
    const browser = keycloak.browser();
    const page = await choose(await askForLink(mail('zoe'), browser), 'Newer-Password-2', browser);
    expect((await comeBack(page)).refused).toBeNull();
    admin = await keycloak.admin(SECOND.username, SECOND.password);
    await change('zoe', { enabled: false });
    expect(await heardOf('zoe')).toMatchObject({ enabled: false });
    await api.stop();
    await keycloak.stop();

    // Only for these tests: it never happened, and the release goes on.
    const [{ datname: before }] = (await onServer(
      `SELECT datname FROM pg_database WHERE datname LIKE '${provider}_before_%' ORDER BY 1 DESC LIMIT 1`,
    )) as [{ datname: string }];
    await onServer(`DROP DATABASE "${provider}" WITH (FORCE)`);
    await onServer(`ALTER DATABASE "${before}" RENAME TO "${provider}"`);
    await onServer(`ALTER DATABASE "${provider}" ALLOW_CONNECTIONS true`);
    rmSync(archive, { recursive: true });
    renameSync(away, archive);
    live = main;
  }

  it('can be recovered when this host is lost halfway through the enrolment', async () => {
    // It breaks off once the archive has that it began, and nothing else.
    const cut = enrol({ WITNESS_IDENTITY_DATABASE_URL: at(provider, 'witness') });
    expect(cut).toMatchObject({
      ok: false,
      said: expect.stringMatching(/more than Witness needs/u),
    });
    succeeded(command('ship-journal.js'));
    expect(await sql(live, 'SELECT 1 FROM provider_identity')).toEqual([]);
    // From here there is no way back to where changes were lost.
    expect(command('hold-identity.js', ['--abandon']).said).toMatch(/enrolment has begun/u);
    // Nobody vouches for the archive's word yet, so nothing is restored by it.
    live = lost[0]!;
    const unvouched = command('restore.sh', [backupIn('held', 'witness'), privateKey]);
    expect(unvouched).toMatchObject({ ok: false, said: expect.stringMatching(/no checkpoint/u) });
    live = first;
    await loseHostDuringEnrolment(lost[0]!);
  }, 180_000);

  it('can be recovered when this host is lost before there is another backup', async () => {
    succeeded(enrol());
    expect(enrol().said).toMatch(/enrolled before/u);
    await loseHostDuringEnrolment(lost[1]!);
  }, 180_000);

  /** As somebody outside production signs it for a backup that they read to its end. */
  function receiptFor(file: string, about: object = {}): string {
    const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
    const [system, stamp] = /([a-z]+)-(\w+)\.dump\.cms$/u.exec(file)!.slice(1);
    const name = `${system}-${stamp}-${sha256}.dump.cms`;
    const now = Date.now();
    const receipt = signReceipt(
      {
        ...{ version: 1, environment: ENVIRONMENT, period: 'daily', name, sha256, bytes: 1 },
        ...{ versionId: null, lockedUntil: new Date(now + 86_400_000).toISOString() },
        ...{ verifiedAt: new Date(now).toISOString(), ...about },
      },
      verifiersKey,
    );
    return `${JSON.stringify({ period: 'daily', name, receipt })}\n`;
  }
  const release = (...receipts: string[]) =>
    command('release-identity.js', [], {}, receipts.join(''));

  it('stays held, also where only Witness’s own database is lost meanwhile', async () => {
    await keycloak.start(jdbc(provider));
    admin = await keycloak.admin(ADMIN.username, ADMIN.password);
    await startApi();
    expect((await signIn('zoe')).refused).toBeNull();
    await expectHeld();
    await api.stop();
    await keycloak.stop();
    recoverWitness(lost[2]!, backupIn('held', 'witness'));
    const recovered = command('recover-identity.js');
    succeeded(recovered);
    expect(JSON.parse(recovered.out)).toMatchObject({ copy: 'current', credentialsSetAside: 0 });
    await keycloak.start(jdbc(provider));
    admin = await keycloak.admin(ADMIN.username, ADMIN.password);
    await startApi();
    expect((await signIn('zoe')).refused).toBeNull();
    await expectHeld();
  }, 120_000);

  it('is let go only when backups of both from after its enrolment were verified', async () => {
    takeBoth('after');
    const old = ['witness', 'keycloak'].map((system) => receiptFor(backupIn('held', system)));
    const [witness, own] = ['witness', 'keycloak'].map((system) => backupIn('after', system));
    for (const [receipts, why] of [
      [[], /verified a backup of Witness/u],
      [old, /verified a backup of Witness/u],
      [[receiptFor(witness!), old[1]!], /verified a backup of Keycloak/u],
      [[receiptFor(own!)], /verified a backup of Witness/u],
      // Not about this one, no longer locked, and signed by somebody else.
      [[receiptFor(witness!), receiptFor(own!, { environment: 'x' })], /backup of Keycloak/u],
      [
        [receiptFor(witness!), receiptFor(own!, { lockedUntil: '2020-01-01T00:00:00Z' })],
        /of Keyc/u,
      ],
      [[receiptFor(witness!), receiptFor(own!).replace(/"signature[^,}]*/u, '')], /./u],
    ] as const) {
      expect(release(...receipts)).toMatchObject({ ok: false, said: expect.stringMatching(why) });
    }
    const both = [receiptFor(witness!), receiptFor(own!)] as const;
    // Somebody with all rights there goes around the hold, and around what tells Witness.
    const goAround = (enabled: boolean) =>
      sql(
        provider,
        `DO $$ BEGIN SET LOCAL session_replication_role = 'replica';
           UPDATE user_entity SET enabled = ${enabled} WHERE id = '${ids['zoe']}'; END $$`,
      );
    await goAround(false);
    expect(release(...both).said).toMatch(/1 identities differ/u);
    await goAround(true);
    await sql(
      provider,
      `DO $$ BEGIN ALTER TABLE realm DISABLE TRIGGER witness_identity__held_update; END $$`,
    );
    expect(release(...both).said).toMatch(/taken away by hand/u);
    succeeded(command('hold-identity.js'));
    await expectHeld();

    const released = release(...both);
    succeeded(released);
    expect(JSON.parse(released.out)).toMatchObject({ identities: 1 });
    await change('zoe', { enabled: false });
    expect(await heardOf('zoe')).toMatchObject({ enabled: false });
    expect(release(...both).said).toMatch(/released before/u);
    expect(command('hold-identity.js').said).toMatch(/enrolled before/u);
    expect(
      await sql(live, `SELECT 1 FROM audit_event WHERE action = 'identity_provider.released'`),
    ).toHaveLength(1);
    // Not one of those that the rest is about.
    await admin('DELETE', `/users/${ids['zoe']}`);
  }, 120_000);

  it('signs people in once it is enrolled', async () => {
    for (const name of [
      ...['ana', 'bea', 'cara', 'dev', 'finn', 'gus'],
      ...['hana', 'ivan', 'jo', 'kim'],
    ]) {
      await register(name);
      await invite(name);
      const { cookie, refused, shown } = await signIn(name);
      expect({ name, refused, shown }).toEqual({ name, refused: null, shown: undefined });
      before[name] = String(await accountOf(cookie));
    }
  }, 120_000);

  it('gives the running service nothing of what Keycloak holds', async () => {
    for (const table of ['public.user_entity', 'public.credential', 'witness_identity.state']) {
      await expect(sql(provider, `SELECT * FROM ${table}`, serviceRole)).rejects.toThrow(/denied/u);
    }
    await expect(
      sql(provider, `SELECT witness_identity.problem('', '', gen_random_uuid())`, serviceRole),
    ).rejects.toThrow(/denied/u);
  });

  it('writes only encrypted backups, and records each one', async () => {
    await addFactor('finn', 'finns-secret');
    await addFactor('hana', 'hanas-secret');
    await addFactor('jo', 'jos-secret');
    const without = command('identity-backup.sh', [backups], { WITNESS_BACKUP_CERTIFICATE: '' });
    expect(without).toMatchObject({ ok: false, said: expect.stringMatching(/none is made/u) });

    succeeded(command('identity-backup.sh', [backups]));
    const file = readFileSync(latestBackup());
    expect(readdirSync(backups).sort()).toHaveLength(2);
    expect(file.includes('PGDMP')).toBe(false);
    expect(file.includes(run)).toBe(false);
    const [row] = await sql<{ sha256: string; certificate_sha256: string }>(
      live,
      'SELECT sha256, certificate_sha256 FROM identity_backup ORDER BY taken_at DESC LIMIT 1',
    );
    expect(row!.sha256).toBe(createHash('sha256').update(file).digest('hex'));
    expect(row!.certificate_sha256).toBe(
      createHash('sha256')
        .update(new X509Certificate(readFileSync(certificate)).raw)
        .digest('hex'),
    );

    // Accounts, credentials, mappings and configuration, each as it was.
    const copy = `witness_idc_${run}`;
    await onServer(`CREATE DATABASE "${copy}"`);
    const target = at(copy).replace(/\?.*$/u, '');
    const restored = spawnSync('bash', [
      ...[
        '-c',
        // As identity-restore.sh does it: a newer pg_restore begins with a setting that 16 does not know.
        `openssl cms -decrypt -binary -inform DER -inkey "$1" -in "$2" | pg_restore --file=- |
           sed '1,40{/^SET transaction_timeout = 0;$/d}' |
           psql -Xq -o /dev/null -v ON_ERROR_STOP=1 "$3"`,
      ],
      ...['-', privateKey, latestBackup(), target],
    ]);
    expect(restored.stderr.toString()).toBe('');
    for (const table of [
      ...['user_entity', 'credential', 'user_role_mapping', 'realm', 'client', 'redirect_uris'],
      ...['component', 'component_config', 'realm_smtp_config', 'authentication_execution'],
    ]) {
      const all = `SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS "is" FROM public.${table} t`;
      const [was, is] = [await sql(provider, all), await sql(copy, all)];
      expect({ table, is }).toEqual({ table, is: was });
    }
  }, 60_000);

  it('records what changes at Keycloak after the backup, off the host', async () => {
    // Witness's own, from the same day.
    succeeded(command('backup.sh', [folder]));
    witnessDump = join(
      folder,
      readdirSync(folder).find((name) => /^witness-.*\.dump\.cms$/u.test(name))!,
    );

    // Ana replaces her password, then asks for another link and leaves it.
    const hers = keycloak.browser();
    await choose(await askForLink(mail('ana'), hers), 'Newer-Password-2', hers);
    expect((await signIn('ana')).shown).toMatch(/invalid/iu);
    oldBrowser = keycloak.browser();
    oldCookie = (await signIn('ana', { password: 'Newer-Password-2', browser: oldBrowser }))
      .cookie!;
    expect(await accountOf(oldCookie)).toBe(before['ana']);
    oldLink = await askForLink(mail('ana'), keycloak.browser());

    // Bea adds a sign-in of her own, and removes the one from work.
    await register('beas', mail('bea', 'home.example'));
    const { cookie } = await signIn('bea');
    const added = await answer('/api/v1/me/sign-ins', {
      method: 'POST',
      headers: { ...as(cookie!), 'content-type': 'application/json' },
      body: JSON.stringify({ personal: 'new' }),
    });
    const { redirectUrl } = (await added.json()) as { redirectUrl: string };
    const browser = keycloak.browser();
    const theirs = { username: mail('bea', 'home.example'), password: 'beas-Password-1' };
    const back = await browser.submit(await browser.open(redirectUrl), theirs);
    expect((await comeBack(back, cookie)).to).toMatch(/signIn=added/u);
    const own = await signIn('beas', { email: mail('bea', 'home.example') });
    expect(await accountOf(own.cookie)).toBe(before['bea']);
    const list = await answer('/api/v1/me/sign-ins', { headers: as(own.cookie!) });
    const { signIns } = (await list.json()) as { signIns: { id: string; email: string }[] };
    const work = signIns.find(({ email }) => email === mail('bea'))!;
    const removed = await answer(`/api/v1/me/sign-ins/${work.id}`, {
      ...{ method: 'DELETE', headers: as(own.cookie!) },
    });
    expect(removed.status).toBe(200);
    expect((await signIn('bea')).refused).toBe('identity_retired');

    const changing = new Date();
    // Dev gets another address, and somebody else the old one.
    await change('dev', { email: mail('dev', 'new.example') });
    await until(
      async () =>
        (
          await sql(
            live,
            `SELECT 1 FROM provider_identity WHERE id = '${ids['dev']}' AND changed_at > '${changing.toISOString()}'`,
          )
        ).length === 1,
    );
    // Hana's second factor is taken away, Jo's replaced, Ivan sets up his first, and Kim has to.
    await removeFactors('hana');
    await removeFactors('jo');
    await addFactor('jo', 'jos-other-secret');
    await addFactor('ivan', 'ivans-secret');
    await change('kim', tellToSetUpAFactor);
    await until(async () => (await heardOf('hana'))?.factors === 0);
    await until(async () => (await heardOf('ivan'))?.factors === 1);
    await until(async () => (await heardOf('kim'))?.required === true);
    await until(isAllHeard);
  }, 120_000);

  it('closes an identity at Keycloak only once the archive has it, and ends its sessions', async () => {
    const [cara, gus] = [await signIn('cara'), await signIn('gus')];
    expect(await accountOf(cara.cookie)).toBe(before['cara']);
    expect(await accountOf(gus.cookie)).toBe(before['gus']);

    // All of this holds the moment that Keycloak says it is done.
    await change('cara', { enabled: false });
    expect(await heardOf('cara')).toMatchObject({ enabled: false });
    expect(await accountOf(cara.cookie)).toBe(401);
    await admin('DELETE', `/users/${ids['gus']}`);
    expect(await heardOf('gus')).toMatchObject({ enabled: false });
    expect(await accountOf(gus.cookie)).toBe(401);
    // Nobody else's.
    expect(await accountOf(oldCookie)).toBe(before['ana']);
  }, 60_000);

  it('brings back no session with an identity that is enabled again', async () => {
    const { cookie } = await signIn('hana');
    expect(await accountOf(cookie)).toBe(before['hana']);
    await change('hana', { enabled: false });
    expect(await accountOf(cookie)).toBe(401);
    await change('hana', { enabled: true });
    await until(async () => (await heardOf('hana'))?.enabled === true);
    expect(await accountOf(cookie)).toBe(401);
    const again = await signIn('hana');
    expect(await accountOf(again.cookie)).toBe(before['hana']);
  }, 60_000);

  it('refuses at Keycloak what cannot be put in the archive, and says so', async () => {
    await register('lou');
    const ofLou = () => admin('GET', `/users/${ids['lou']}`);
    await until(async () => (await heardOf('lou'))?.enabled === true);
    loseArchive();
    try {
      await expect(change('lou', { enabled: false })).rejects.toThrow(REFUSED);
      await expect(admin('DELETE', `/users/${ids['lou']}`)).rejects.toThrow(REFUSED);
      expect(await ofLou()).toMatchObject({ enabled: true });
      // Closed in Witness all the same: that waits for nothing.
      const [row] = await sql(
        live,
        `SELECT enabled FROM provider_identity WHERE id = '${ids['lou']}'`,
      );
      expect(row).toEqual({ enabled: false });
      // Nor may anything else change there that a loss of this host would hide.
      await Promise.all([
        expect(change('hana', tellToSetUpAFactor)).rejects.toThrow(REFUSED),
        expect(change('kim', { email: mail('kim', 'new.example') })).rejects.toThrow(REFUSED),
        expect(removeFactors('finn')).rejects.toThrow(REFUSED),
        expect(addFactor('ana', 'anas-secret')).rejects.toThrow(REFUSED),
        expect(admin('PUT', '', { passwordPolicy: 'length(8)' })).rejects.toThrow(REFUSED),
      ]);
    } finally {
      findArchive();
    }
    await until(async () => {
      await change('lou', { enabled: false }).catch(() => undefined);
      return ((await ofLou()) as { enabled: boolean }).enabled === false;
    });
    expect(await heardOf('lou')).toMatchObject({ enabled: false });
    // What was refused is as it was, and known to be.
    await until(isAllHeard);
    for (const name of ['hana', 'kim', 'finn', 'ana']) {
      await until(async () => (await heardOf(name))?.enabled === true);
    }
    expect(await heardOf('finn')).toMatchObject({ factors: 1 });
    expect(await heardOf('ana')).toMatchObject({ factors: 0 });
  }, 120_000);

  it('closes while a reset link would get anybody past a second factor', async () => {
    await useForReset('reset-otp');
    expect(await isClosed()).toBe(true);
    expect(api.said()).toMatch(/past a second factor/u);
    await useForReset('auth-otp-form');
    expect(await isClosed()).toBe(false);
  }, 60_000);

  it('closes when Keycloak’s database cannot be asked, and signs nobody out', async () => {
    await onServer(`ALTER ROLE "${serviceRole}" NOLOGIN`);
    await onServer(
      `SELECT pg_terminate_backend(pid)::text FROM pg_stat_activity WHERE usename = '${serviceRole}'`,
    );
    await until(isClosed);
    expect(await accountOf(oldCookie)).toBe(before['ana']);
    await onServer(`ALTER ROLE "${serviceRole}" LOGIN`);
    await until(async () => !(await isClosed()));
  }, 60_000);

  it('closes when Keycloak’s database has an earlier state than the one last used', async () => {
    const [{ mark }] = (await sql(provider, 'SELECT mark FROM witness_identity.state')) as [
      { mark: bigint },
    ];
    await sql(provider, `UPDATE witness_identity.state SET mark = ${mark - 5n} RETURNING 1`);
    expect(await isClosed()).toBe(true);
    expect(api.said()).toMatch(/put back to an earlier state/u);
    await sql(provider, `UPDATE witness_identity.state SET mark = ${mark + 1000n} RETURNING 1`);
    expect(await isClosed()).toBe(true);
    // Only for this test: there is no such way back for an operator.
    await api.stop();
    await sql(
      provider,
      `UPDATE witness_identity.state SET mark = ${
        ((await sql(live, 'SELECT mark FROM identity_provider_state')) as [{ mark: bigint }])[0]
          .mark
      } RETURNING 1`,
    );
    await startApi();
    expect(await isClosed()).toBe(false);
  }, 60_000);

  it('keeps passwords where only Witness’s own database was recovered', async () => {
    const last = await signIn('dev', { email: mail('dev', 'new.example') });
    expect(await accountOf(last.cookie)).toBe(before['dev']);
    // The archive gets several more in the last moment. It is still the same Keycloak.
    for (const state of ['suspended', 'active', 'suspended', 'active']) {
      await sql(
        live,
        `UPDATE witness_user SET account_state = '${state}' WHERE id = '${before['kim']}' RETURNING 1`,
      );
      await until(async () => (await heardOf('kim')) !== undefined);
    }
    await api.stop();
    // Nobody hears of it now.
    await expect(change('ana', { enabled: false })).rejects.toThrow(REFUSED);
    // Nobody vouches for what the archive says of this one yet, so it is not restored.
    live = second;
    const unvouched = command('restore.sh', [witnessDump, privateKey]);
    expect(unvouched).toMatchObject({ ok: false, said: expect.stringMatching(/no such backup/u) });
    recoverWitness(second);
    await startApi();
    expect(await isClosed()).toBe(true);
    expect(api.said()).toMatch(/not reconciled/u);
    await api.stop();

    // It may have no connection open, and still has everything in memory.
    await onServer(
      `SELECT pg_terminate_backend(pid)::text FROM pg_stat_activity WHERE usename = '${keycloakRole}'`,
    );
    expect(command('recover-identity.js').said).toMatch(/still answers/u);
    await keycloak.stop();
    const recovered = command('recover-identity.js');
    succeeded(recovered);
    expect(JSON.parse(recovered.out)).toMatchObject({
      // Only Gus's, which was deleted there. Zoe's was before that, and is missing too.
      ...{ copy: 'current', retired: 1, credentialsSetAside: 0, signInsMissing: 2 },
    });

    await keycloak.start(jdbc(provider));
    await startApi();
    // The browser that was signed in at Keycloak has to do so again.
    expect((await oldBrowser.open(await begin())).left).toBeNull();
    const ana = await signIn('ana', { password: 'Newer-Password-2' });
    expect(await accountOf(ana.cookie)).toBe(before['ana']);
    expect(await accountOf(oldCookie)).toBe(401);
    expect((await signIn('bea')).shown).toMatch(/invalid|disabled/iu);
    expect((await signIn('cara')).shown).toMatch(/invalid|disabled/iu);
    admin = await keycloak.admin(ADMIN.username, ADMIN.password);
    // One who came only after the backup.
    await register('eve');
    await invite('eve');
    expect((await signIn('eve')).refused).toBeNull();
    // What Ana had just before the next disaster.
    oldBrowser = keycloak.browser();
    oldCookie = (await signIn('ana', { password: 'Newer-Password-2', browser: oldBrowser }))
      .cookie!;
    expect((await oldBrowser.open(await begin())).left).not.toBeNull();
    oldLink = await askForLink(mail('ana'), keycloak.browser());
  }, 180_000);

  it('restores only a backup that is on record, whole, and with its own key', async () => {
    const file = latestBackup();
    const changed = join(folder, 'changed.cms');
    const bytes = readFileSync(file);
    bytes[bytes.length - 5000]! ^= 1;
    writeFileSync(changed, bytes);
    const unknown = command('identity-restore.sh', [changed, privateKey]);
    expect(unknown).toMatchObject({ ok: false, said: expect.stringMatching(/no such backup/u) });
    // Keycloak and the API still use the one that is there.
    const inUse = command('identity-restore.sh', [file, privateKey]);
    expect(inUse).toMatchObject({ ok: false, said: expect.stringMatching(/Stop Keycloak/u) });

    await api.stop();
    await keycloak.stop();
    const undone = /as it was/u;
    // Only the copy itself says whether it is from under the hold.
    const early = command('identity-restore.sh', [earlyBackup(), privateKey]);
    expect(early).toMatchObject({ ok: false, said: expect.stringMatching(undone) });
    expect(early.said).toMatch(/it was not held then/u);
    const wrongKey = command('identity-restore.sh', [file, join(folder, 'other.key')]);
    expect(wrongKey).toMatchObject({ ok: false, said: expect.stringMatching(undone) });
    // Even one that is on record, by whoever could write there.
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await sql(
      live,
      `INSERT INTO identity_backup (id, sha256) VALUES (gen_random_uuid(), '${sha256}') RETURNING 1`,
    );
    const broken = command('identity-restore.sh', [changed, privateKey]);
    expect(broken).toMatchObject({ ok: false, said: expect.stringMatching(undone) });
    const [{ count }] = (await sql(provider, 'SELECT count(*)::int FROM user_entity')) as [
      { count: number },
    ];
    expect(count).toBeGreaterThan(5);
  }, 60_000);

  it('believes nobody who signs in at a restored copy', async () => {
    succeeded(command('identity-restore.sh', [latestBackup(), privateKey]));
    await expect(sql(provider, 'SELECT 1', keycloakRole)).rejects.toThrow();
    await expect(sql(provider, 'SELECT 1', serviceRole)).rejects.toThrow();
    await startApi();
    expect(await isClosed()).toBe(true);

    // Now somebody opens it by hand and starts Keycloak all the same.
    await onServer(
      `GRANT CONNECT ON DATABASE "${provider}" TO "${keycloakRole}", "${serviceRole}"`,
    );
    await keycloak.start(jdbc(provider));
    expect(await isClosed()).toBe(true);

    // To have a way there at all, as if it was begun before the disaster.
    const [state, verifier] = [randomUUID(), 'v'.repeat(43)];
    const connected = connect(live);
    await connected.authLoginAttempt.create({
      data: {
        ...{ state, nonce: state, codeVerifier: verifier, redirectUri: CALLBACK },
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const to = new URL(`${keycloak.issuer}/protocol/openid-connect/auth`);
    to.search = new URLSearchParams({
      ...{ response_type: 'code', client_id: 'witness-api', redirect_uri: CALLBACK },
      ...{ scope: 'openid profile email', state, nonce: state, code_challenge_method: 'S256' },
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    const browser = keycloak.browser();
    // The password that Ana replaced opens Keycloak again.
    const back = await browser.submit(await browser.open(to), {
      ...{ username: mail('ana'), password: 'ana-Password-1' },
    });
    expect(back.left).not.toBeNull();
    expect((await comeBack(back)).refused).toBe('sign_in_closed');

    await api.stop();
    expect(command('recover-identity.js').said).toMatch(/Stop Keycloak first/u);
    await keycloak.stop();
  }, 120_000);

  it('recovers a restored copy, and says what became of it', async () => {
    const recovered = command('recover-identity.js');
    succeeded(recovered);
    expect(JSON.parse(recovered.out)).toEqual({
      copy: 'restored',
      identities: 10,
      retired: 1,
      revoked: 2,
      addressesInDoubt: 1,
      unheard: 0,
      // Ivan's and Jo's, who have others than the backup.
      secondFactorsMissing: 2,
      // Hana's, and the one that Jo replaced.
      secondFactorsRevoked: 2,
      unsettled: 0,
      signInRulesDiffer: false,
      credentialsSetAside: expect.any(Number),
      // Eve's, and Zoe's, who was deleted before.
      signInsMissing: 2,
      canSendEmail: true,
    });
    // Making a new administrator needs the host, as the first one did.
    keycloak.makeAdministrator(jdbc(provider), SECOND.username, SECOND.password);
    await keycloak.start(jdbc(provider));
    await startApi();
    expect(await isClosed()).toBe(false);
    await expect(keycloak.admin(ADMIN.username, ADMIN.password)).rejects.toThrow();
    admin = await keycloak.admin(SECOND.username, SECOND.password);
  }, 120_000);

  it('accepts nothing from before: passwords, links, browsers or sessions', async () => {
    for (const password of ['ana-Password-1', 'Newer-Password-2']) {
      expect((await signIn('ana', { password })).shown).toMatch(/invalid/iu);
    }
    expect((await oldBrowser.open(await begin())).left).toBeNull();
    expect(await accountOf(oldCookie)).toBe(401);
    const page = await keycloak.browser().open(oldLink);
    expect(page.left).toBeNull();
    expect(page.text).not.toMatch(/password-new/u);
    expect(inWords(page)).toMatch(/not allowed/iu);
  }, 60_000);

  it('opens the same account again by a new password, chosen by email', async () => {
    const browser = keycloak.browser();
    const page = await choose(await askForLink(mail('ana'), browser), 'Third-Password-3', browser);
    const back = await comeBack(page);
    expect({ shown: back.shown, refused: back.refused }).toEqual({ refused: null });
    expect(await accountOf(back.cookie)).toBe(before['ana']);
    const again = await signIn('ana', { password: 'Third-Password-3' });
    expect(await accountOf(again.cookie)).toBe(before['ana']);
    const [found] = (await admin('GET', `/users?exact=true&email=${mail('ana')}`)) as {
      id: string;
    }[];
    expect(found!.id).toBe(ids['ana']);
  }, 60_000);

  it('still asks for a second factor from whoever has the mailbox', async () => {
    const browser = keycloak.browser();
    // The one there is, before a password can be chosen, and no chance to set up another.
    const asked = await follow(await askForLink(mail('finn'), browser), browser);
    expect(asked.left).toBeNull();
    expect(asked.text).toMatch(/name="otp"/u);
    expect(asked.text).not.toMatch(/password-new|totpSecret/u);
    const wrong = await browser.submit(asked, { otp: '000000' });
    expect(inWords(wrong)).toMatch(/invalid/iu);
    const right = await browser.submit(wrong, { otp: oneTimeCode('finns-secret') });
    const back = await comeBack(await setPassword(right, 'Third-Password-3', browser));
    expect(await accountOf(back.cookie)).toBe(before['finn']);
  }, 60_000);

  it('brings back no second factor that was taken away or replaced', async () => {
    expect(
      await sql(
        provider,
        `SELECT 1 FROM credential WHERE type = 'otp' AND user_id IN ('${ids['hana']}', '${ids['jo']}', '${ids['ivan']}')`,
      ),
    ).toEqual([]);
    const browser = keycloak.browser();
    const link = await askForLink(mail('hana'), browser);
    const back = await comeBack(await choose(link, 'Third-Password-3', browser));
    expect(await accountOf(back.cookie)).toBe(before['hana']);
  }, 60_000);

  it('lets no mailbox alone open what had a second factor that the backup lacks', async () => {
    const sentBefore = mailbox.messages.length;
    for (const name of ['ivan', 'jo']) {
      expect(await admin('GET', `/users/${ids[name]}`)).toMatchObject({ enabled: false });
      const browser = keycloak.browser();
      await browser.submit(await browser.open(await begin('forgot-password')), {
        username: mail(name),
      });
    }
    await pause(1000);
    expect(mailbox.messages).toHaveLength(sentBefore);
  }, 60_000);

  it('still has somebody set up a second factor who was told to after the backup', async () => {
    const browser = keycloak.browser();
    const link = await askForLink(mail('kim'), browser);
    let page = await follow(link, browser);
    if (/password-new/u.test(page.text))
      page = await setPassword(page, 'Third-Password-3', browser);
    expect(page.left).toBeNull();
    expect(page.text).toMatch(/totpSecret/u);
  }, 60_000);

  it('keeps closed what was removed, disabled, deleted or given another address', async () => {
    const sentBefore = mailbox.messages.length;
    for (const name of ['bea', 'cara', 'gus', 'dev']) {
      expect((await signIn(name)).shown).toMatch(/invalid/iu);
      const browser = keycloak.browser();
      await browser.submit(await browser.open(await begin('forgot-password')), {
        username: mail(name),
      });
      expect(await admin('GET', `/users/${ids[name]}`)).toMatchObject({ enabled: false });
    }
    await pause(1000);
    expect(mailbox.messages).toHaveLength(sentBefore);
  }, 60_000);

  it('gives an account whose sign-in the backup lacks to nobody who has its address', async () => {
    // Eve's own registration is lost. Registering again proves only the address.
    await register('eve');
    expect((await signIn('eve')).refused).toBe('unknown_identity');
  }, 60_000);

  it('makes somebody new of whoever registers a recycled address', async () => {
    const browser = keycloak.browser();
    const form = await browser.open(await begin('register'));
    const link = /href="([^"]*\/login-actions\/registration[^"]*)"/u.exec(form.text)?.[1];
    const page =
      link === undefined
        ? form
        : await browser.open(new URL(link.replaceAll('&amp;', '&'), form.url));
    await browser.submit(page, {
      ...{ username: mail('dev'), email: mail('dev'), firstName: 'Another', lastName: 'Person' },
      ...{ password: 'Another-Password-1', 'password-confirm': 'Another-Password-1' },
    });
    const verified = await follow(await mailbox.linkFor(mail('dev')), browser);
    const outcome = await comeBack(verified);
    expect(outcome).toMatchObject({ cookie: undefined, refused: 'unknown_identity' });
    const [found] = (await admin('GET', `/users?exact=true&email=${mail('dev')}`)) as {
      id: string;
    }[];
    expect(found!.id).not.toBe(ids['dev']);
  }, 60_000);

  it('has a backup of its own again, which can be recovered in turn', async () => {
    succeeded(command('identity-backup.sh', [backups]));
    // After it, everybody is made to have a second factor.
    const rules = async () =>
      (await sql<{ rules: string }>(live, 'SELECT rules FROM identity_provider_state'))[0]!.rules;
    const earlier = await rules();
    await admin('PUT', '/authentication/required-actions/CONFIGURE_TOTP', {
      ...{ alias: 'CONFIGURE_TOTP', name: 'Configure OTP', providerId: 'CONFIGURE_TOTP' },
      ...{ enabled: true, defaultAction: true, priority: 10, config: {} },
    });
    await until(async () => (await rules()) !== earlier);
    await api.stop();
    await keycloak.stop();
    succeeded(command('identity-restore.sh', [latestBackup(), privateKey]));
    const recovered = command('recover-identity.js');
    succeeded(recovered);
    // Closed ones stay so in every copy from now on: Cara's, Gus's, Dev's, Ivan's and Jo's.
    expect(JSON.parse(recovered.out)).toMatchObject({
      ...{ copy: 'restored', retired: 1, revoked: 5, signInRulesDiffer: true },
    });
    const told = await sql<{ user_id: string }>(
      provider,
      `SELECT user_id FROM user_required_action WHERE required_action = 'CONFIGURE_TOTP'`,
    );
    const whom = told.map(({ user_id: id }) => id);
    expect(whom).toEqual(expect.arrayContaining([ids['ana'], ids['hana'], ids['kim']]));
    // Finn has one.
    expect(whom).not.toContain(ids['finn']);
    expect(
      await sql(
        provider,
        `SELECT default_action FROM required_action_provider a JOIN realm r ON r.id = a.realm_id
         WHERE r.name = 'witness' AND a.alias = 'CONFIGURE_TOTP'`,
      ),
    ).toEqual([{ default_action: true }]);
  }, 60_000);

  it('believes nobody who signed in at another copy of Keycloak', async () => {
    // One that was set aside still has its accounts, and Keycloak is pointed at it.
    const [{ datname: old }] = (await onServer(
      `SELECT datname FROM pg_database WHERE datname LIKE '${provider}_before_%' ORDER BY 1 DESC LIMIT 1`,
    )) as [{ datname: string }];
    await onServer(`ALTER DATABASE "${old}" ALLOW_CONNECTIONS true`);
    await keycloak.start(jdbc(old));
    await startApi();
    expect(await isClosed()).toBe(false);
    const refused = await signIn('ana', { password: 'Third-Password-3' });
    expect(refused).toMatchObject({ cookie: undefined, refused: 'sign_in_closed' });
  }, 120_000);

  it('lets nobody in where the rules were lost, until an administrator has seen to them', async () => {
    await api.stop();
    await keycloak.stop();
    keycloak.makeAdministrator(jdbc(provider), THIRD.username, THIRD.password);
    await keycloak.start(jdbc(provider));
    await startApi();
    admin = await keycloak.admin(THIRD.username, THIRD.password);
    for (const path of ['login', 'forgot-password', 'register']) {
      const page = await keycloak.browser().open(await begin(path));
      expect(page.left).toBeNull();
      expect(page.text).not.toMatch(/<form/u);
    }
    expect(command('recover-identity.js').said).toMatch(/Stop Keycloak first/u);

    // The rules ask everybody for a second factor since. Only for these tests, not any more.
    await admin('PUT', '/authentication/required-actions/CONFIGURE_TOTP', {
      ...{ alias: 'CONFIGURE_TOTP', name: 'Configure OTP', providerId: 'CONFIGURE_TOTP' },
      ...{ enabled: true, defaultAction: false, priority: 10, config: {} },
    });
    await admin('PUT', '', { enabled: true });
    for (const name of ['mia', 'ned', 'ola', 'pia', 'quin', 'rae', 'sol', 'tess']) {
      await register(name);
      await invite(name);
      const { cookie, refused, shown } = await signIn(name);
      expect({ name, refused, shown }).toEqual({ name, refused: null, shown: undefined });
      before[name] = String(await accountOf(cookie));
    }
    for (const name of ['mia', 'ned', 'rae']) await addFactor(name, `${name}s-secret`);
    await until(isAllHeard);
    for (const name of ['mia', 'ned', 'rae']) {
      await until(async () => (await heardOf(name))?.factors === 1);
    }
    succeeded(command('identity-backup.sh', [backups]));
  }, 180_000);

  it('knows of each change that was under way when the host was lost, and of none that was refused', async () => {
    // From here the archive hears that something is about to change, and never what came of it.
    await sql(
      provider,
      `DO $$ BEGIN REVOKE EXECUTE ON FUNCTION witness_identity.changes() FROM "${serviceRole}"; END $$`,
    );
    await removeFactors('mia');
    await removeFactors('ned');
    await addFactor('ned', 'neds-other-secret');
    await addFactor('ola', 'olas-secret');
    await change('pia', { email: mail('pia', 'new.example') });
    await change('quin', tellToSetUpAFactor);
    await admin('PUT', '', { passwordPolicy: 'length(12)' });
    expect(await admin('GET', `/users/${ids['pia']}`)).toMatchObject({
      email: mail('pia', 'new.example'),
    });

    // Then the archive cannot be reached either, and Keycloak changes nothing more.
    loseArchive();
    await Promise.all([
      expect(removeFactors('rae')).rejects.toThrow(REFUSED),
      expect(change('sol', { email: mail('sol', 'new.example') })).rejects.toThrow(REFUSED),
    ]);
    // One more is waiting when the power goes. Nothing is shut down in order.
    const waiting = change('tess', tellToSetUpAFactor).catch(() => 'cut off');
    await pause(1500);
    await Promise.all([api.stop('SIGKILL'), keycloak.kill()]);
    expect(await waiting).toBe('cut off');
    findArchive();

    recoverWitness(third);
    const unsettled = await sql<{ id: string }>(
      live,
      'SELECT id FROM provider_identity WHERE unsettled',
    );
    const changing = ['mia', 'ned', 'ola', 'pia', 'quin'];
    expect(unsettled.map(({ id }) => id).sort()).toEqual(changing.map((name) => ids[name]).sort());
    expect(await sql(live, 'SELECT rules FROM identity_provider_state')).toEqual([{ rules: null }]);
  }, 180_000);

  it('locks whoever’s last state is not known, and nobody else, and keeps the rest as it was', async () => {
    // Whatever PostgreSQL was still doing for the Keycloak that is gone.
    await until(
      async () =>
        (await onServer(`SELECT 1 FROM pg_stat_activity WHERE usename = '${keycloakRole}'`))
          .length === 0,
    );
    succeeded(command('identity-restore.sh', [latestBackup(), privateKey]));
    const recovered = command('recover-identity.js');
    succeeded(recovered);
    expect(JSON.parse(recovered.out)).toMatchObject({
      ...{ copy: 'restored', unsettled: 5, signInRulesDiffer: true },
      ...{ secondFactorsMissing: 0, secondFactorsRevoked: 0, addressesInDoubt: 0, unheard: 0 },
    });
    const FOURTH = { username: 'fourth-administrator', password: newPassword() };
    keycloak.makeAdministrator(jdbc(provider), FOURTH.username, FOURTH.password);
    await keycloak.start(jdbc(provider));
    await startApi();
    admin = await keycloak.admin(FOURTH.username, FOURTH.password);
    expect((await keycloak.browser().open(await begin())).text).not.toMatch(/<form/u);
    await admin('PUT', '', { enabled: true });

    const sentBefore = mailbox.messages.length;
    for (const name of ['mia', 'ned', 'ola', 'pia', 'quin']) {
      // The address stays taken, so that nobody else gets it.
      expect(await admin('GET', `/users/${ids[name]}`)).toMatchObject({
        ...{ enabled: false, email: mail(name) },
      });
      expect(await admin('GET', `/users/${ids[name]}/credentials`)).toEqual([]);
      expect((await signIn(name)).shown).toMatch(/invalid|disabled/iu);
      const browser = keycloak.browser();
      await browser.submit(await browser.open(await begin('forgot-password')), {
        username: mail(name),
      });
    }
    await pause(1000);
    expect(mailbox.messages).toHaveLength(sentBefore);

    // Rae's second factor could not be removed, so it is still asked for.
    const raes = keycloak.browser();
    const asked = await follow(await askForLink(mail('rae'), raes), raes);
    expect(asked.text).toMatch(/name="otp"/u);
    expect(asked.text).not.toMatch(/password-new|totpSecret/u);
    // Sol's address could not be changed, so the link goes to the one there was.
    const sols = keycloak.browser();
    const page = await setPassword(
      await follow(await askForLink(mail('sol'), sols), sols),
      'Third-Password-3',
      sols,
    );
    // The rules are not known, so everybody else sets up a second factor.
    expect(page.left).toBeNull();
    expect(page.text).toMatch(/totpSecret/u);
    expect(await admin('GET', `/users/${ids['tess']}`)).toMatchObject({ enabled: true });
  }, 180_000);
});
