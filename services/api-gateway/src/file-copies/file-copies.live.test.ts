/**
 * Stored files leaving the host as encrypted copies, being lost, and coming
 * back, with real PostgreSQL and a store that answers as S3 does.
 * `scripts/release/rehearse_recovery.py` does it with a real store, the
 * commands and the scripts.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { spawnSync } from 'node:child_process';
import { randomUUID, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { fakeStore, type FakeStore } from '../../test/backup-bucket.js';
import type { StoredObject, StoragePort } from '../storage/storage.port.js';
import { copyFiles } from './copy-files.js';
import { FileCopyStore } from './file-copy-store.js';
import { inspectFiles } from './inspect-files.js';
import { readPrivateKeys, recoverFiles, type Copies } from './recover-files.js';
import { readCertificate, sha256Of, type BackupCertificate } from './sealed-file.js';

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

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));
const DAY_MS = 24 * 60 * 60_000;
const RECOPY_DAYS = 365;
const AGREED = { days: 750, backupDays: 365 };

/** The file store, which is not the one that has the copies. */
class Files {
  readonly kept = new Map<string, StoredObject>();
  onPut: () => Promise<void> = async () => undefined;
  readonly put = async (key: string, content: Buffer, contentType: string) => {
    await this.onPut();
    this.kept.set(key, { content, contentType });
  };
  readonly get = async (key: string) => this.kept.get(key) ?? null;
  readonly head = async (key: string) => {
    const found = this.kept.get(key);
    return found === undefined ? null : { key, sizeBytes: found.content.length };
  };
  readonly list = async (prefix: string) => ({
    objects: [...this.kept]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, { content }]) => ({ key, sizeBytes: content.length })),
    cursor: null,
  });
}

describe.skipIf(!reachable)('copies of stored files (live PostgreSQL)', () => {
  const folder = mkdtempSync(join(tmpdir(), 'witness-files-'));
  const name = `witness_files_${randomUUID().slice(0, 8)}`;
  const at = new URL(url === '' ? 'postgresql://x' : url);
  at.pathname = `/${name}`;
  let db: PrismaClient;
  let bucket: FakeStore;
  let files: Files;
  let store: FileCopyStore;
  let certificate: BackupCertificate;
  let nextCertificate: BackupCertificate;
  let keys: KeyObject[];
  let nextKeys: KeyObject[];

  const organisationId = randomUUID();
  const workspaceId = randomUUID();
  const uploader = randomUUID();
  const asStorage = () => files as unknown as StoragePort;
  const copies = (privateKeys = keys): Copies => ({ store, privateKeys });
  const copyAll = (now = new Date(), using = certificate) =>
    copyFiles(db, asStorage(), store, using, RECOPY_DAYS, now);
  const sent = () => [...bucket.kept.keys()].filter((key) => key.includes('/files/'));

  function pair(label: string) {
    const [key, crt] = [join(folder, `${label}.key`), join(folder, `${label}.crt`)];
    spawnSync('openssl', [
      ...['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '2', '-subj', '/CN=backup'],
      ...['-keyout', key, '-out', crt],
    ]);
    return {
      certificate: readCertificate(readFileSync(crt, 'utf8')),
      keys: readPrivateKeys(readFileSync(key, 'utf8')),
    };
  }

  async function resource(text: string, how: { stored?: boolean; checksum?: boolean } = {}) {
    const { stored = true, checksum = true } = how;
    const id = randomUUID();
    const content = Buffer.from(text);
    const key = `${organisationId}/resource/${id}`;
    await db.resource.create({
      data: {
        ...{ id, workspaceId, title: 'Paper', resourceType: 'file', uploadedById: uploader },
        ...{ originalFilename: 'paper.pdf', contentType: 'application/pdf' },
        sizeBytes: content.length,
        checksumSha256: checksum ? sha256Of(content) : null,
        ...(stored ? { storageKey: key } : { content }),
      },
    });
    if (stored) files.kept.set(key, { content, contentType: 'application/pdf' });
    return { id, key, content, name: `resource ${id}` };
  }

  async function recording(text: string) {
    const [sessionId, evidenceId, id] = [randomUUID(), randomUUID(), randomUUID()];
    await db.coDesignSession.create({
      data: {
        ...{ id: sessionId, organisationId, workspaceId, title: 'Session', purpose: 'Test' },
        ...{ sessionType: 'workshop', deliveryMode: 'online', primaryFacilitatorId: uploader },
        ...{ status: 'closed', participantVisibility: 'facilitators_only' },
      },
    });
    await db.evidence.create({
      data: {
        ...{ id: evidenceId, organisationId, workspaceId, sessionId, evidenceType: 'quote' },
        ...{ title: 'Evidence', content: 'Text', capturedAt: new Date() },
        ...{ attributionMode: 'unattributed', identityVisibility: 'facilitators_only' },
      },
    });
    const content = Buffer.from(text);
    const key = `${organisationId}/evidence-attachment/${id}`;
    await db.evidenceAttachment.create({
      data: {
        ...{ id, evidenceId, kind: 'audio', originalFilename: 'a.wav', contentType: 'audio/wav' },
        ...{ sizeBytes: content.length, checksumSha256: sha256Of(content), storageKey: key },
      },
    });
    files.kept.set(key, { content, contentType: 'audio/wav' });
    return { id, key, content, sessionId, name: `evidence-attachment ${id}` };
  }

  beforeAll(async () => {
    const server = new PrismaClient();
    await server.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    await server.$disconnect();
    const migrated = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
      ...{ cwd: PACKAGE, encoding: 'utf8' },
      env: { ...process.env, DATABASE_URL: at.toString() },
    });
    if (migrated.status !== 0) throw new Error(migrated.stderr);
    db = new PrismaClient({ datasourceUrl: at.toString() });
    ({ certificate, keys } = pair('first'));
    ({ certificate: nextCertificate, keys: nextKeys } = pair('next'));
    await db.organisation.create({ data: { id: organisationId, name: 'Agency' } });
    await db.workspace.create({ data: { id: workspaceId, organisationId, name: 'Program' } });
    await db.user.create({
      data: { id: uploader, displayName: 'Uploader', accountState: 'active' },
    });
  }, 60_000);

  beforeEach(async () => {
    await db.resource.deleteMany();
    await db.coDesignSession.deleteMany();
    await db.fileCopyState.deleteMany();
    await bucket?.close();
    bucket = await fakeStore();
    files = new Files();
    const { environment, endpoint, region, forcePathStyle, credentials } = bucket.config;
    store = new FileCopyStore({
      ...{ environment, endpoint, region, forcePathStyle, credentials },
      bucket: 'backups-files',
    });
  });

  afterAll(async () => {
    await db?.$disconnect();
    await bucket?.close();
    const server = new PrismaClient();
    await server.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await server.$disconnect();
    rmSync(folder, { recursive: true, force: true });
  });

  it('are sent once, encrypted, and say nothing of whose they are', async () => {
    const [paper, audio] = [await resource('A briefing'), await recording('A voice')];
    expect(await copyAll()).toEqual({ files: 2, copied: 2, problems: [] });
    expect(await copyAll()).toEqual({ files: 2, copied: 0, problems: [] });
    expect(sent()).toHaveLength(2);
    for (const [key, [version]] of bucket.kept) {
      expect(key).toMatch(/^backups-files\/rehearsal-tests\/(files|lists)\/[\dTZa-f-]+\.\w+$/u);
      for (const { id, content } of [paper, audio]) {
        expect(version!.content.includes(content)).toBe(false);
        expect(version!.content.includes(id)).toBe(false);
      }
    }
    expect(await db.fileCopyState.count()).toBe(1);
  });

  it('bring back every file after the whole file store is lost, with its type', async () => {
    const [paper, audio] = [await resource('A briefing'), await recording('A voice')];
    await copyAll();
    files.kept.clear();
    const looked = await recoverFiles(db, asStorage(), null);
    expect(looked).toMatchObject({ whole: 0, broughtBack: 0 });
    expect([...looked.lost].sort()).toEqual([paper.name, audio.name].sort());
    expect(files.kept.size).toBe(0);

    const back = await recoverFiles(db, asStorage(), copies());
    expect(back).toMatchObject({ broughtBack: 2, lost: [], altered: [], unclaimed: [] });
    expect(files.kept.get(paper.key)).toEqual({
      content: paper.content,
      contentType: 'application/pdf',
    });
    expect(files.kept.get(audio.key)).toEqual({ content: audio.content, contentType: 'audio/wav' });
    expect(await recoverFiles(db, asStorage(), null)).toMatchObject({ whole: 2, lost: [] });
    const [noted] = await db.auditEvent.findMany({ where: { action: 'stored_files.recovered' } });
    expect(noted?.metadata).toEqual({ broughtBack: '2', altered: '0', lost: '0' });
  });

  it('cannot be opened, and are not brought back, once the record is erased', async () => {
    const [kept, erased] = [await recording('Kept'), await recording('Erased')];
    await copyAll();
    await db.coDesignSession.delete({ where: { id: erased.sessionId } });
    expect(await db.fileCopy.count()).toBe(1);
    files.kept.clear();
    expect(await recoverFiles(db, asStorage(), copies())).toMatchObject({ broughtBack: 1 });
    expect([...files.kept.keys()]).toEqual([kept.key]);
    // The copy itself is locked, and stays until it ends. Nothing has what opens it.
    expect(sent()).toHaveLength(2);
  });

  it('leave no key behind for a file that is deleted while it is copied', async () => {
    const paper = await resource('Deleted meanwhile');
    const add = store.add.bind(store);
    store.add = async (sealed) => {
      await add(sealed);
      await db.resource.delete({ where: { id: paper.id } });
      files.kept.delete(paper.key);
    };
    expect(await copyAll()).toEqual({ files: 0, copied: 0, problems: [] });
    expect(await db.fileCopy.count()).toBe(0);
  });

  it('do not come back after a deletion that happens at the same moment', async () => {
    const paper = await resource('Deleted while it comes back');
    await copyAll();
    files.kept.clear();
    let gone = false;
    let deletion: Promise<unknown> = Promise.resolve();
    files.onPut = async () => {
      // As the API does: the record first, and then its file.
      deletion = db.resource.delete({ where: { id: paper.id } }).then(() => {
        gone = true;
        files.kept.delete(paper.key);
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(gone).toBe(false);
    };
    await recoverFiles(db, asStorage(), copies());
    await deletion;
    expect(files.kept.size).toBe(0);
  });

  it('are never made of a file that was altered, and put the right one back when told to', async () => {
    const paper = await resource('What it said');
    await copyAll();
    files.kept.set(paper.key, { content: Buffer.from('What it sayz'), contentType: 'x' });
    // The certificate is another one, so it would be copied again.
    expect(await copyAll(new Date(), nextCertificate)).toEqual({
      ...{ files: 1, copied: 0 },
      problems: [{ file: paper.name, problem: 'altered' }],
    });
    expect(sent()).toHaveLength(1);

    const first = await recoverFiles(db, asStorage(), copies());
    expect(first).toMatchObject({ altered: [paper.name], broughtBack: 0 });
    expect(files.kept.get(paper.key)!.content.toString()).toBe('What it sayz');
    const told = await recoverFiles(db, asStorage(), copies(), { replaceAltered: true });
    expect(told).toMatchObject({ altered: [], broughtBack: 1 });
    expect(files.kept.get(paper.key)!.content).toEqual(paper.content);
  });

  it('notice every night that a file is gone, while its copy is still there', async () => {
    const paper = await resource('Lost quietly');
    await copyAll();
    await db.fileCopyState.deleteMany();
    files.kept.clear();
    expect((await copyAll()).problems).toEqual([{ file: paper.name, problem: 'missing' }]);
    expect(await db.fileCopyState.count()).toBe(0);
    expect((await inspectFiles(store, AGREED)).problems).toEqual([
      '1 stored files were gone, altered or could not be copied.',
    ]);
  });

  it('are made again before they end, and for a new certificate, with one from before kept', async () => {
    const paper = await resource('Kept for years');
    await copyAll();
    expect((await copyAll(new Date(Date.now() + 364 * DAY_MS))).copied).toBe(0);
    expect((await copyAll(new Date(Date.now() + 366 * DAY_MS))).copied).toBe(1);
    expect((await copyAll(new Date(), nextCertificate)).copied).toBe(1);
    expect(await db.fileCopy.count()).toBe(2);

    files.kept.clear();
    const [newest] = await db.fileCopy.findMany({ orderBy: { storedAt: 'desc' } });
    const closed = await recoverFiles(db, asStorage(), copies([]));
    expect(closed.lost).toEqual([paper.name]);
    expect(closed.keysNeeded).toContain(newest!.certificateSha256);
    // The newest is damaged, so the one before it is used, with the key from then.
    const at = `backups-files/rehearsal-tests/files/${newest!.sealedSha256}.sealed`;
    bucket.kept.get(at)![0]!.content = Buffer.from('WITNESS-FILE-1\nnothing');
    expect((await recoverFiles(db, asStorage(), copies(nextKeys))).lost).toEqual([paper.name]);
    const both = await recoverFiles(db, asStorage(), copies([...nextKeys, ...keys]));
    expect(both).toMatchObject({ broughtBack: 1, lost: [] });
  });

  it('come back as they were sent first, whatever was stored over them', async () => {
    const paper = await resource('The first');
    await copyAll();
    const [[, versions]] = [...bucket.kept].filter(([key]) => key.includes('/files/')) as [
      [string, FakeStore['kept'] extends Map<string, infer V> ? V : never],
    ];
    versions.push({ ...versions[0]!, id: 'second', content: Buffer.from('WITNESS-FILE-1\nx') });
    files.kept.clear();
    expect(await recoverFiles(db, asStorage(), copies())).toMatchObject({ broughtBack: 1 });
    expect(files.kept.get(paper.key)!.content).toEqual(paper.content);
    expect((await inspectFiles(store, AGREED)).problems[0]).toMatch(/was written over/u);
  });

  it('never take a name that is taken for a copy that arrived', async () => {
    await resource('One');
    const add = store.add.bind(store);
    store.add = async (sealed) => {
      const key = `backups-files/rehearsal-tests/files/${sealed.sha256}.sealed`;
      bucket.kept.set(key, []);
      await add(sealed);
    };
    expect((await copyAll()).problems).toMatchObject([{ problem: 'failed' }]);
    expect(await db.fileCopy.count()).toBe(0);
  });

  it('stop at once when the store takes nothing', async () => {
    for (const text of ['1', '2', '3', '4']) await resource(text);
    bucket.broken = true;
    await expect(copyAll()).rejects.toThrow();
    expect(await db.fileCopy.count()).toBe(0);
    expect(await db.fileCopyState.count()).toBe(0);
    bucket.broken = false;
    expect(await copyAll()).toMatchObject({ copied: 4, problems: [] });
  });

  it('learn what a file from before was, by its size, when they are first made', async () => {
    const old = await resource('From before', { checksum: false });
    const unsure = await recoverFiles(db, asStorage(), null);
    expect(unsure).toMatchObject({ whole: 0, unverified: [old.name], lost: [] });
    await copyAll();
    expect(await recoverFiles(db, asStorage(), null)).toMatchObject({ whole: 1, unverified: [] });
    const short = await resource('Cut off', { checksum: false });
    files.kept.set(short.key, { content: Buffer.from('Cut'), contentType: 'x' });
    expect((await copyAll()).problems).toEqual([{ file: short.name, problem: 'altered' }]);
  });

  it('go only by a file’s own name, and leave what no record speaks of', async () => {
    const paper = await resource('Mine');
    const foreign = `${organisationId}/resource/${randomUUID()}`;
    files.kept.set(foreign, { content: Buffer.from('Of another'), contentType: 'x' });
    await db.resource.update({ where: { id: paper.id }, data: { storageKey: foreign } });
    expect((await copyAll()).problems).toEqual([{ file: paper.name, problem: 'misnamed' }]);
    expect(sent()).toHaveLength(0);
    const found = await recoverFiles(db, asStorage(), copies());
    expect(found.altered).toEqual([paper.name]);

    await db.resource.delete({ where: { id: paper.id } });
    const after = await recoverFiles(db, asStorage(), copies());
    expect([...after.unclaimed].sort()).toEqual([foreign, paper.key].sort());
    expect(files.kept.size).toBe(2);
  });

  it('are not needed for files in the database, which are compared as well', async () => {
    const [good, bad] = [
      await resource('Inside', { stored: false }),
      await resource('Inside too', { stored: false }),
    ];
    await db.resource.update({ where: { id: bad.id }, data: { content: Buffer.from('Other') } });
    const found = await recoverFiles(db, null, null);
    expect(found).toMatchObject({ whole: 1, altered: [bad.name], lost: [] });
    expect(good.name).not.toBe(bad.name);
    await resource('Outside');
    await expect(recoverFiles(db, null, null)).rejects.toThrow(/none is configured/u);
  });

  it('are looked at from outside, without a key or this database', async () => {
    await resource('One');
    const paper = await resource('Two');
    await copyAll();
    expect(await inspectFiles(store, AGREED)).toMatchObject({
      ...{ copies: 2, relied: 2, verified: 2, problems: [] },
    });
    const said = async (agreed = AGREED, now = new Date()) =>
      (await inspectFiles(store, agreed, now)).problems.join('\n');
    expect(await said(AGREED, new Date(Date.now() + 2 * DAY_MS))).toMatch(/has not listed/u);
    // Copied so long ago that a backup from today would outlive it.
    expect(await said(AGREED, new Date(Date.now() + 400 * DAY_MS))).toMatch(/ends before the/u);
    expect(await said({ ...AGREED, days: 800 })).toMatch(/has to be at least 800/u);

    const { sealedSha256 } = await db.fileCopy.findFirstOrThrow({
      where: { resourceId: paper.id },
    });
    const at = `backups-files/rehearsal-tests/files/${sealedSha256}.sealed`;
    const [version] = bucket.kept.get(at)!;
    version!.mode = 'GOVERNANCE';
    expect(await said()).toContain(`${sealedSha256} is not locked`);
    version!.mode = 'COMPLIANCE';
    version!.content = Buffer.from('WITNESS-FILE-1\nx');
    expect(await said()).toContain(`${sealedSha256} cannot be read`);
    bucket.kept.delete(at);
    expect(await said()).toContain(`${sealedSha256} is relied on, and is not there`);
  });
});
