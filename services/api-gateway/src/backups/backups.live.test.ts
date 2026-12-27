/**
 * Encrypted backups leaving the host and coming back, with the scripts an
 * operator would use, real PostgreSQL and a store that answers as S3 does.
 * `scripts/release/rehearse_recovery.py` does it with a real store as well.
 *
 * Needs the build, and `pg_dump`, `pg_restore`, `psql` and `openssl`. Skips
 * itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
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

import { fakeStore, type FakeStore } from '../../test/backup-bucket.js';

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
const SCRIPTS = here('../../../../scripts/ops');
const DAY_MS = 24 * 60 * 60_000;

describe.skipIf(!reachable)('backups that leave the host (live PostgreSQL)', () => {
  const folder = mkdtempSync(join(tmpdir(), 'witness-backups-'));
  const local = join(folder, 'local');
  const name = `witness_backups_${randomUUID().slice(0, 8)}`;
  const at = new URL(url === '' ? 'postgresql://x' : url);
  at.pathname = `/${name}`;
  let store: FakeStore;
  let db: PrismaClient;
  /** Of whoever verifies them, on another machine. The host has the public one. */
  const verifier = generateKeyPairSync('ed25519');

  /** Not waited for in one go: the store it talks to is in this process. */
  async function command(file: string, args: string[], env: Record<string, string> = {}) {
    const script = file.endsWith('.sh');
    const plain = new URL(at);
    plain.search = '';
    const child = spawn(
      script ? 'bash' : process.execPath,
      [script ? join(SCRIPTS, file) : join(PACKAGE, 'dist/operations', file), ...args],
      {
        cwd: PACKAGE,
        env: {
          ...process.env,
          DATABASE_URL: plain.toString(),
          WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
          WITNESS_ENVIRONMENT_ID: 'rehearsal-tests',
          WITNESS_BACKUP_CERTIFICATE: join(folder, 'backup.crt'),
          WITNESS_BACKUP_STORE_ENDPOINT: store.url,
          WITNESS_BACKUP_STORE_REGION: 'x',
          WITNESS_BACKUP_STORE_BUCKET: 'backups',
          WITNESS_BACKUP_STORE_FORCE_PATH_STYLE: 'true',
          WITNESS_BACKUP_STORE_ACCESS_KEY_ID: 'writer',
          WITNESS_BACKUP_STORE_SECRET_ACCESS_KEY: 'x',
          WITNESS_BACKUP_VERIFIER_KEYS: verifier.publicKey
            .export({ format: 'der', type: 'spki' })
            .toString('base64'),
          WITNESS_BACKUP_CONFIRM_SECONDS: '1',
          ...env,
        },
      },
    );
    child.stdin.end();
    let [out, said] = ['', ''];
    child.stdout.on('data', (chunk: Buffer) => ((out += chunk), (said += chunk)));
    child.stderr.on('data', (chunk: Buffer) => (said += chunk));
    const code = await new Promise((resolve) => child.on('close', resolve));
    return { ok: code === 0, said, out };
  }
  const READER = {
    WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID: 'reader',
    WITNESS_BACKUP_STORE_READER_SECRET_ACCESS_KEY: 'x',
  };
  const DAYS = ['--daily-days', '30', '--weekly-days', '90', '--monthly-days', '365'];
  /** With rights and a key that the host does not have, and without its database. */
  const inspect = (args = DAYS) =>
    command('inspect-backups.js', args, {
      DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none',
      WITNESS_BACKUP_STORE_VERIFIER_ACCESS_KEY_ID: 'verifier',
      WITNESS_BACKUP_STORE_VERIFIER_SECRET_ACCESS_KEY: 'x',
      WITNESS_BACKUP_VERIFIER_SIGNING_KEY: verifier.privateKey
        .export({ format: 'der', type: 'pkcs8' })
        .toString('base64'),
    });
  const send = (env = {}) => command('send-backups.sh', [local], env);
  const backups = () =>
    readdirSync(local)
      .filter((file) => file.endsWith('.cms'))
      .sort();
  const inBucket = (period: string) =>
    [...store.kept.keys()]
      .filter((key) => key.startsWith(`backups-${period}/rehearsal-tests/`))
      .sort();
  const keyOf = (file: string, sha256: string) =>
    `backups-daily/rehearsal-tests/${file.split('/').at(-1)!.replace('.dump', `-${sha256}.dump`)}`;
  /** As one that was taken at that moment, by either script. */
  const plant = (system: string, takenAt: string) => {
    const file = join(local, `${system}-${takenAt}.dump.cms`);
    const content = Buffer.concat([
      Buffer.from('3080060b2a864886f70d0109100117a080', 'hex'),
      Buffer.from(randomUUID()),
    ]);
    writeFileSync(file, content);
    const sha256 = createHash('sha256').update(content).digest('hex');
    writeFileSync(`${file}.sha256`, `${sha256}  ${system}-${takenAt}.dump.cms\n`);
    return { file, sha256 };
  };

  beforeAll(async () => {
    store = await fakeStore();
    const server = new PrismaClient();
    await server.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    await server.$disconnect();
    const migrated = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
      ...{ cwd: PACKAGE, encoding: 'utf8' },
      env: { ...process.env, DATABASE_URL: at.toString() },
    });
    if (migrated.status !== 0) throw new Error(migrated.stderr);
    spawnSync('openssl', [
      ...['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '2', '-subj', '/CN=backup'],
      ...['-keyout', join(folder, 'backup.key'), '-out', join(folder, 'backup.crt')],
    ]);
    db = new PrismaClient({ datasourceUrl: at.toString() });
    // As if it were enrolled, with an archive that has everything until now.
    await db.$executeRaw`UPDATE security_journal_state SET environment = 'rehearsal-tests'`;
    mkdirSync(local);
  }, 60_000);

  afterAll(async () => {
    await db?.$disconnect();
    await store?.close();
    const server = new PrismaClient();
    await server.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await server.$disconnect();
    rmSync(folder, { recursive: true, force: true });
  });

  it('are sent encrypted, and count only once the security archive knows of them', async () => {
    const taken = await command('backup.sh', [local]);
    expect(taken.ok, taken.said).toBe(true);
    const [file] = backups();
    const content = readFileSync(join(local, file!));
    const sha256 = createHash('sha256').update(content).digest('hex');
    // With the certificate it is for, as anybody would work it out from the certificate.
    const printed = spawnSync('openssl', [
      ...['x509', '-in', join(folder, 'backup.crt'), '-noout', '-fingerprint', '-sha256'],
    ]).stdout.toString();
    const certificateSha256 = printed.split('=')[1]!.trim().replaceAll(':', '').toLowerCase();
    expect(
      await db.witnessBackup.findMany({ select: { sha256: true, certificateSha256: true } }),
    ).toEqual([{ sha256, certificateSha256 }]);

    const unknown = await send();
    expect(unknown).toMatchObject({
      ok: false,
      said: expect.stringContaining('no record of them'),
    });
    // It is off the host all the same, once for each period.
    for (const period of ['daily', 'weekly', 'monthly']) {
      expect(inBucket(period)).toEqual([
        `backups-${period}/rehearsal-tests/${file!.replace('.dump', `-${sha256}.dump`)}`,
      ]);
    }
    for (const [version] of store.kept.values()) expect(version!.content).toEqual(content);

    await db.$executeRaw`UPDATE security_journal_state SET archived_sequence = sequence`;
    const before = store.kept.size;
    const known = await send();
    expect(known.ok, known.said).toBe(true);
    expect(store.kept.size).toBe(before);
  }, 60_000);

  it('come back whole, and only to whoever may read them', async () => {
    expect((await command('fetch-backup.sh', ['--list'])).ok).toBe(false);
    const listed = await command('fetch-backup.sh', ['--list'], READER);
    expect(listed.ok, listed.said).toBe(true);
    const [, sent] = /^daily (\S+)/mu.exec(listed.out)!;
    const back = join(folder, 'back');
    const fetched = await command('fetch-backup.sh', ['daily', sent!, back], READER);
    expect(fetched.ok, fetched.said).toBe(true);
    expect(readFileSync(join(back, sent!))).toEqual(readFileSync(join(local, backups()[0]!)));

    const [version] = store.kept.get(`backups-daily/rehearsal-tests/${sent}`)!;
    const { content } = version!;
    version!.content = Buffer.concat([content.subarray(0, -1), Buffer.from('x')]);
    const elsewhere = join(folder, 'damaged');
    const damaged = await command('fetch-backup.sh', ['daily', sent!, elsewhere], READER);
    expect(damaged).toMatchObject({ ok: false, said: expect.stringContaining('damaged') });
    expect(readdirSync(elsewhere)).toEqual([]);
    version!.content = content;
  }, 60_000);

  it('stay here until the store has them, and are sent again', async () => {
    const waiting = plant('keycloak', '20261201T030000Z');
    const old = new Date(Date.now() - 20 * DAY_MS);
    utimesSync(waiting.file, old, old);
    store.broken = true;
    const failed = await send();
    expect(failed).toMatchObject({ ok: false, said: expect.stringContaining('is still here') });
    expect(failed.said).toContain('answered 403: AccessDenied');
    expect(failed.said).not.toContain('secret detail');
    expect(existsSync(waiting.file)).toBe(true);
    expect(await db.storedBackup.count({ where: { sha256: waiting.sha256 } })).toBe(0);

    store.broken = false;
    const sent = await send();
    expect(sent.ok, sent.said).toBe(true);
    const uploaded = await db.storedBackup.findMany({ where: { sha256: waiting.sha256 } });
    expect(uploaded.map(({ verifiedAt }) => verifiedAt)).toEqual([null, null, null]);
    // The store took it, and that is all that anybody knows.
    expect(sent.said).toContain('nobody has verified the copy off this host. It stays.');
    expect(existsSync(waiting.file)).toBe(true);

    // Not even if the database here says otherwise.
    const verifiedAt = new Date();
    await db.storedBackup.updateMany({ where: { sha256: waiting.sha256 }, data: { verifiedAt } });
    expect((await send()).ok).toBe(true);
    expect(existsSync(waiting.file)).toBe(true);
    const nothing = { verifiedAt: null };
    await db.storedBackup.updateMany({ where: { sha256: waiting.sha256 }, data: nothing });

    await inspect();
    const known = await send();
    expect(known.said).toContain('verified elsewhere');
    expect(await db.storedBackup.count({ where: { verifiedAt: null } })).toBe(0);
    // Old enough to end here, now that it is known to be there. The one from today stays.
    expect(existsSync(waiting.file)).toBe(false);
    expect(existsSync(`${waiting.file}.sha256`)).toBe(false);
    expect(backups()).toHaveLength(1);
  }, 60_000);

  it('do not count as sent because the store has something of that name', async () => {
    const planted = plant('witness', '20261202T030000Z');
    const old = new Date(Date.now() - 20 * DAY_MS);
    utimesSync(planted.file, old, old);
    const key = keyOf(planted.file, planted.sha256);
    const other = [...store.kept.values()][0]![0]!;
    store.kept.set(key, [{ ...other, id: 'other', content: Buffer.from('something else') }]);
    for (let time = 0; time < 2; time += 1) {
      const refused = await send();
      expect(refused).toMatchObject({
        ok: false,
        said: expect.stringContaining('nobody has verified what it'),
      });
      expect(existsSync(planted.file)).toBe(true);
      const daily = { sha256: planted.sha256, period: 'daily' };
      expect(await db.storedBackup.count({ where: daily })).toBe(0);
      // Whoever looks from outside signs for no such thing.
      expect((await inspect()).said).toContain('cannot be read to its end');
    }

    // The same again, where an answer got lost: then it is the right one.
    store.kept.set(key, [{ ...other, id: 'same', content: readFileSync(planted.file) }]);
    expect((await send()).ok).toBe(false);
    await inspect();
    const sent = await send();
    expect(sent.ok, sent.said).toBe(true);
    expect(existsSync(planted.file)).toBe(false);
  }, 60_000);

  it('are confirmed only by a receipt that production could not have signed', async () => {
    const folderOf = join(folder, 'released');
    mkdirSync(folderOf);
    const pair = ['witness', 'keycloak'].map((system) => {
      const { file, sha256 } = plant(system, '20261203T030000Z');
      for (const end of ['', '.sha256']) {
        renameSync(`${file}${end}`, join(folderOf, `${file.split('/').at(-1)}${end}`));
      }
      return { key: keyOf(file, sha256), sha256 };
    });
    const confirm = (env = {}) => command('confirm-backups.sh', [folderOf], env);
    expect(await confirm()).toMatchObject({ ok: false });
    const sent = await command('send-backups.sh', [folderOf]);
    expect(sent.ok, sent.said).toBe(true);
    expect(await confirm()).toMatchObject({
      ok: false,
      said: expect.stringContaining('Not verified by anybody outside production yet'),
    });
    await inspect();
    const confirmed = await confirm();
    expect(confirmed.ok, confirmed.said).toBe(true);
    // For the alerts, as well.
    const rows = { sha256: { in: pair.map(({ sha256 }) => sha256) }, period: 'daily' };
    expect(await db.storedBackup.count({ where: { ...rows, verifiedAt: { not: null } } })).toBe(2);

    const receipt = pair[0]!.key.replace('/rehearsal', '/_receipts/rehearsal') + '.json';
    const [version] = store.kept.get(receipt)!;
    const { content } = version!;
    version!.content = store.kept.get(
      pair[1]!.key.replace('/rehearsal', '/_receipts/rehearsal') + '.json',
    )![0]!.content;
    expect(await confirm()).toMatchObject({ ok: false });
    version!.content = content;
    expect((await confirm()).ok).toBe(true);
    expect(await confirm({ WITNESS_BACKUP_VERIFIER_KEYS: '' })).toMatchObject({
      ok: false,
      said: expect.stringContaining('WITNESS_BACKUP_VERIFIER_KEYS must be set'),
    });
  }, 60_000);

  it('are kept longer for the first of each week, from Sunday, and of each month', async () => {
    const planted = [
      ['20300601T030000Z', ['daily', 'monthly', 'weekly']], // a Saturday
      ['20300601T230000Z', ['daily']],
      ['20300602T030000Z', ['daily', 'weekly']], // the next day is another week
      ['20300608T030000Z', ['daily']],
      ['20300610T030000Z', ['daily', 'weekly']], // Sunday’s was missed
      ['20300701T030000Z', ['daily', 'monthly', 'weekly']],
    ] as const;
    const all = planted.map(([takenAt, periods]) => ({ ...plant('witness', takenAt), periods }));
    const sent = await send();
    expect(sent.ok, sent.said).toBe(true);
    for (const { file, sha256, periods } of all) {
      const rows = await db.storedBackup.findMany({
        where: { sha256 },
        orderBy: { period: 'asc' },
      });
      expect({ file, periods: rows.map(({ period }) => period) }).toEqual({ file, periods });
    }
  }, 60_000);

  it('are never a dump that is not encrypted', async () => {
    const { file } = plant('witness', '20300801T030000Z');
    const dump = 'PGDMP everything anyone said';
    const sha256 = createHash('sha256').update(dump).digest('hex');
    writeFileSync(file, dump);
    writeFileSync(`${file}.sha256`, `${sha256}  x\n`);
    const before = store.kept.size;
    const refused = await send();
    expect(refused).toMatchObject({ ok: false, said: expect.stringContaining('not an encrypted') });
    expect(store.kept.size).toBe(before);
  }, 60_000);

  it('are looked at from outside, without a key or this database', async () => {
    const looked = await inspect();
    // Those planted above are from another time.
    const { count, receipts } = JSON.parse(looked.out).periods.daily;
    expect(count).toBe(inBucket('daily').length);
    expect(receipts).toBe(count);
    expect((await inspect(DAYS.slice(2))).said).toContain('--daily-days <days> is needed');
    store.days['backups-daily'] = { lock: 1, end: null };
    const short = await inspect();
    expect(short).toMatchObject({ ok: false, said: expect.stringContaining('Nothing ends') });
  }, 60_000);
});
