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
import type { InventoriedFile, StoredObject, StoragePort } from '../storage/storage.port.js';
import { BackupStore } from '../backups/backup-store.js';
import { changeIn } from '../operations/evidence.js';
import { Changes, importErasedFiles } from '../operations/reapply.js';
import {
  fileStateOf,
  filesAwaitComparison,
  resolveStoredContent,
} from '../storage/storage.service.js';
import { checkFilesInDatabase, copyFiles, type CopyRules } from './copy-files.js';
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
const RULES: CopyRules = { recopyDays: 365, verifyDays: 30, verifyBytes: 1024 * 1024 };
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
  /** Files in the bucket that a file of that name is not read from. */
  readonly astray = new Map<string, StoredObject>();
  readonly deleted: string[] = [];
  readonly everything = async function* (this: Files): AsyncGenerator<InventoriedFile> {
    for (const [files, bucket, atHome] of [
      [this.kept, 'files', true],
      [this.astray, 'other', false],
    ] as const) {
      for (const [key, { content }] of files) {
        yield { bucket, key, sizeBytes: content.length, atHome };
      }
    }
  };
  readonly discard = async ({ bucket, key }: InventoriedFile) => {
    this.deleted.push(`${bucket}/${key}`);
    (bucket === 'files' ? this.kept : this.astray).delete(key);
  };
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
  const copyAll = (now = new Date(), using = certificate, rules = RULES) =>
    copyFiles(db, asStorage(), store, using, rules, now);
  const inspect = (agreed = AGREED, now = new Date()) =>
    inspectFiles(store, new BackupStore(bucket.config), agreed, now);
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
    await db.fileRecovery.deleteMany();
    await db.quarantinedFile.deleteMany();
    await db.erasedFile.deleteMany();
    await db.erasure.deleteMany();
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
    expect(await copyAll()).toMatchObject({ files: 2, copied: 2, problems: [] });
    expect(await copyAll()).toMatchObject({ files: 2, copied: 0, problems: [] });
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
    expect(back).toMatchObject({ broughtBack: 2, lost: [], altered: [], quarantined: [] });
    expect(files.kept.get(paper.key)).toEqual({
      content: paper.content,
      contentType: 'application/pdf',
    });
    expect(files.kept.get(audio.key)).toEqual({ content: audio.content, contentType: 'audio/wav' });
    expect(await recoverFiles(db, asStorage(), null)).toMatchObject({ whole: 2, lost: [] });
    const noted = await db.auditEvent.findMany({ where: { action: 'stored_files.recovered' } });
    expect(noted.map(({ metadata }) => metadata)).toContainEqual({
      ...{ onlyLooked: 'false', complete: 'true', whole: '0', broughtBack: '2' },
      ...{ altered: '0', lost: '0', unverified: '0', quarantined: '0', erased: '0' },
    });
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
    expect(await copyAll()).toMatchObject({ files: 0, copied: 0, problems: [] });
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
    expect(await copyAll(new Date(), nextCertificate)).toMatchObject({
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
    expect((await inspect()).problems).toEqual([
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
    expect((await inspect()).problems[0]).toMatch(/was written over/u);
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
    expect([...after.quarantined].sort()).toEqual(
      [`files/${foreign}`, `files/${paper.key}`].sort(),
    );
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
    expect(await inspect()).toMatchObject({
      ...{ copies: 2, relied: 2, verified: 2, problems: [] },
    });
    const said = async (agreed = AGREED, now = new Date()) =>
      (await inspect(agreed, now)).problems.join('\n');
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

  // ── Read again, and not only seen ──────────────────────────────────────────

  it('notice a file that was altered and kept its size, although it has a good copy', async () => {
    const [paper, other] = [await resource('What it said'), await resource('Another one')];
    await copyAll();
    expect(await copyAll()).toMatchObject({ verified: 1, overdue: 0, problems: [] });
    files.kept.set(paper.key, { content: Buffer.from('What it sayz'), contentType: 'x' });
    const later = (days: number) => new Date(Date.now() + days * DAY_MS);
    // Within the time that was agreed, whatever its turn is.
    const found = await copyAll(later(30));
    expect(found).toMatchObject({
      copied: 0,
      problems: [{ file: paper.name, problem: 'altered' }],
    });
    expect(await db.fileProblem.findMany()).toMatchObject([
      { resourceId: paper.id, problem: 'altered' },
    ]);
    // And every night from then on, before all others, until somebody saw to it.
    const tight = { ...RULES, verifyBytes: 1 };
    expect((await copyAll(later(31), certificate, tight)).problems).toHaveLength(1);
    expect(sent()).toHaveLength(2);
    await recoverFiles(db, asStorage(), copies(), { replaceAltered: true });
    expect(await copyAll(later(32))).toMatchObject({ problems: [] });
    expect(await db.fileProblem.count()).toBe(0);
    expect(files.kept.get(paper.key)!.content).toEqual(paper.content);
    expect(files.kept.get(other.key)!.content).toEqual(other.content);
  });

  it('read each again in time, the longest unread first, and no more than the limit', async () => {
    for (let n = 0; n < 6; n += 1) await resource(`0123456${n}`);
    await copyAll();
    const night = (day: number, verifyBytes: number) =>
      copyAll(new Date(Date.now() + day * DAY_MS), certificate, {
        ...{ recopyDays: 365, verifyDays: 3, verifyBytes },
      });
    const reads: string[] = [];
    const get = files.get;
    Object.assign(files, {
      get: async (key: string) => {
        reads.push(key);
        return get(key);
      },
    });
    // A third of them every night, and never the same before all had their turn.
    for (const day of [1, 2, 3]) expect((await night(day, 1024)).verified).toBe(2);
    expect(new Set(reads).size).toBe(6);
    // Too little for all of them: then it is said, and not taken for well.
    await db.fileCopyState.deleteMany();
    const late = await night(20, 16);
    expect(late).toMatchObject({ verified: 2, overdue: 4, problems: [] });
    expect(await db.fileCopyState.count()).toBe(0);
    expect(await night(20, 1024)).toMatchObject({ verified: 4, overdue: 0 });
    expect(await db.fileCopyState.count()).toBe(1);
  });

  it('are not all there is: files in the database are read again as well', async () => {
    const paper = await resource('Inside it', { stored: false });
    const content = Buffer.from('Inside iz');
    await db.resource.update({ where: { id: paper.id }, data: { content } });
    const found: string[] = [];
    for (let day = 0; day < 7; day += 1) {
      const problems = await checkFilesInDatabase(db, 7, new Date(Date.now() + day * DAY_MS));
      found.push(...problems.map(({ file }) => file));
    }
    // From the day it was found on, every day.
    expect(new Set(found)).toEqual(new Set([paper.name]));
    expect((await checkFilesInDatabase(db, 7)).length).toBe(1);
    await db.resource.update({ where: { id: paper.id }, data: { content: paper.content } });
    expect(await checkFilesInDatabase(db, 7)).toEqual([]);
    expect(await db.fileProblem.count()).toBe(0);
  });

  // ── What no record speaks of ───────────────────────────────────────────────

  const stray = (key: string) => {
    files.kept.set(key, { content: Buffer.from('Whose?'), contentType: 'x' });
    return key;
  };

  it('leave no unclaimed file unseen, of any organisation or of none, and delete none', async () => {
    const paper = await resource('Mine');
    const gone = randomUUID();
    const strays = [
      stray(`${organisationId}/resource/${randomUUID()}`),
      stray(`${gone}/evidence-attachment/${randomUUID()}`),
      stray('backup of my laptop.zip'),
    ];
    // Its name is of a record, and its place is not.
    files.astray.set(paper.key, { content: Buffer.from('Another'), contentType: 'x' });
    // An upload that is under way.
    const uploading = stray(`${organisationId}/resource/${randomUUID()}`);
    await db.storageReservation.create({
      data: {
        ...{ id: randomUUID(), organisationId, requestKey: randomUUID(), storageKind: 'resource' },
        ...{ requestFingerprint: 'x', targetId: randomUUID(), storageKey: uploading },
        ...{ sizeBytes: 6n, state: 'WRITING', expiresAt: new Date(Date.now() + DAY_MS) },
      },
    });
    const all = [...strays.map((key) => `files/${key}`), `other/${paper.key}`].sort();
    for (const how of [null, copies(), copies()]) {
      const found = await recoverFiles(db, asStorage(), how);
      expect([...found.quarantined].sort()).toEqual(all);
      expect(found).toMatchObject({ ofUnknownOrganisations: 2, erased: [], complete: true });
    }
    expect(files.deleted).toEqual([]);
    expect(files.kept.size).toBe(5);
    const rows = await db.quarantinedFile.findMany({ orderBy: { organisationKnown: 'asc' } });
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.organisationId)).toContain(gone);

    // Nothing can be given its name, so nothing in Witness ever leads to it.
    for (const storageKey of strays) {
      await expect(
        db.resource.update({ where: { id: paper.id }, data: { storageKey } }),
      ).rejects.toThrow(/quarantine/u);
    }
    await db.storageReservation.deleteMany();
  });

  // ── What was erased ────────────────────────────────────────────────────────

  /** As the journal of a database that was lost says it, to one that knows nothing of it. */
  async function erasedElsewhere(storageKey: string): Promise<void> {
    const body = {
      ...{ environment: null, at: new Date().toISOString(), kind: 'erasure_file' },
      ...{ subject: randomUUID(), removed: false },
      detail: { erasure_id: randomUUID(), storage_key: storageKey },
    };
    const entry = { sequence: 1, hash: 'x', body: JSON.stringify(body) };
    await db.$transaction((tx) =>
      importErasedFiles(tx, new Changes([changeIn(entry as never, null as never)])),
    );
  }

  it('do not outlive an erasure that this database never knew of, and nothing else goes', async () => {
    const paper = await resource('Kept');
    // Both are of items that were made after the backup. One was erased.
    const erased = stray(`${randomUUID()}/evidence-attachment/${randomUUID()}`);
    const other = stray(`${randomUUID()}/evidence-attachment/${randomUUID()}`);
    await erasedElsewhere(erased);

    const looked = await recoverFiles(db, asStorage(), null);
    expect(looked).toMatchObject({ erased: [`files/${erased}`], complete: false });
    expect(files.kept.size).toBe(3);
    const done = await recoverFiles(db, asStorage(), copies());
    expect(done).toMatchObject({
      ...{ erased: [`files/${erased}`], quarantined: [`files/${other}`], complete: true },
    });
    expect(files.deleted).toEqual([`files/${erased}`]);
    expect([...files.kept.keys()].sort()).toEqual([other, paper.key].sort());
    expect((await db.erasedFile.findMany())[0]!.removedAt).not.toBeNull();

    // The file store is put back to an earlier state as well. It is still erased.
    stray(erased);
    expect((await recoverFiles(db, asStorage(), copies())).erased).toEqual([`files/${erased}`]);
    expect(files.kept.has(erased)).toBe(false);
  });

  it('are neither deleted nor brought back where a record contradicts an erasure', async () => {
    const paper = await resource('Contradicted');
    await copyAll();
    await erasedElsewhere(paper.key);
    const found = await recoverFiles(db, asStorage(), copies());
    expect(found).toMatchObject({ erasedButRecorded: [paper.name], erased: [], complete: false });
    expect(files.kept.has(paper.key)).toBe(true);
    files.kept.clear();
    expect((await recoverFiles(db, asStorage(), copies())).broughtBack).toBe(0);
    expect(files.kept.size).toBe(0);
    expect((await db.erasedFile.findMany())[0]!.removedAt).toBeNull();
  });

  // ── Whether a recovery is finished ─────────────────────────────────────────

  async function justRecovered(): Promise<void> {
    const unknown = { recoveredAt: new Date(), comparedAt: null, completedAt: null };
    await db.fileRecovery.upsert({ where: { id: 1 }, create: unknown, update: unknown });
  }
  const isFinished = async () => (await db.fileRecovery.findFirst())?.completedAt != null;
  /** What people are shown of it, and what they get when they open it. */
  async function seen(id: string): Promise<{ state: string; opens: string }> {
    const row = await db.resource.findUniqueOrThrow({
      where: { id },
      include: { fileProblem: true },
    });
    const owner = { organisationId, kind: 'resource' as const, id };
    const opens = await resolveStoredContent(asStorage(), row as never, owner).then(
      (content) => content.toString(),
      (error: { problem?: string }) => `refused: ${error.problem}`,
    );
    return { state: fileStateOf(row, await filesAwaitComparison(db)), opens };
  }

  it('leave a recovery unfinished, and say of which file, until all of them are back', async () => {
    const [here, lost, altered] = [
      await resource('Still here'),
      await resource('No copy of it'),
      await resource('Not the same'),
    ];
    await copyAll();
    await justRecovered();
    expect(await seen(here.id)).toEqual({ state: 'unverified', opens: 'Still here' });

    files.kept.delete(lost.key);
    files.kept.set(altered.key, { content: Buffer.from('Not teh same'), contentType: 'x' });
    const { sealedSha256 } = await db.fileCopy.findFirstOrThrow({ where: { resourceId: lost.id } });
    const at = `backups-files/rehearsal-tests/files/${sealedSha256}.sealed`;
    const copy = bucket.kept.get(at)!;
    bucket.kept.delete(at);
    // As often as it is tried.
    for (let time = 0; time < 2; time += 1) {
      const part = await recoverFiles(db, asStorage(), copies());
      expect(part).toMatchObject({
        ...{ whole: 1, lost: [lost.name], altered: [altered.name], complete: false },
      });
      expect(await isFinished()).toBe(false);
    }
    expect(await seen(here.id)).toEqual({ state: 'available', opens: 'Still here' });
    expect(await seen(lost.id)).toEqual({ state: 'missing', opens: 'refused: missing' });
    expect(await seen(altered.id)).toEqual({ state: 'altered', opens: 'refused: altered' });
    // The nightly run cannot finish it either.
    expect((await copyAll()).problems).toHaveLength(2);
    expect(await isFinished()).toBe(false);

    bucket.kept.set(at, copy);
    const all = await recoverFiles(db, asStorage(), copies(), { replaceAltered: true });
    expect(all).toMatchObject({ whole: 1, broughtBack: 2, lost: [], altered: [], complete: true });
    expect(await isFinished()).toBe(true);
    for (const one of [here, lost, altered]) {
      expect(await seen(one.id)).toEqual({ state: 'available', opens: one.content.toString() });
    }
    // Nothing is done twice, and another recovery begins from the start.
    expect(await recoverFiles(db, asStorage(), copies())).toMatchObject({
      ...{ whole: 3, broughtBack: 0, complete: true },
    });
    await justRecovered();
    expect(await isFinished()).toBe(false);
    expect((await seen(here.id)).state).toBe('unverified');
  });

  it('need their key, and nothing passes for recovered without it', async () => {
    const paper = await resource('Closed');
    await copyAll();
    await justRecovered();
    files.kept.clear();
    const closed = await recoverFiles(db, asStorage(), copies(nextKeys));
    expect(closed).toMatchObject({
      ...{ broughtBack: 0, lost: [paper.name], keysNeeded: [certificate.sha256], complete: false },
    });
    expect(await seen(paper.id)).toEqual({ state: 'missing', opens: 'refused: missing' });
    expect(await recoverFiles(db, asStorage(), copies())).toMatchObject({ complete: true });
    expect(await seen(paper.id)).toEqual({ state: 'available', opens: 'Closed' });
  });

  it('are compared in the database as well before a recovery is finished', async () => {
    const paper = await resource('Inside', { stored: false });
    await justRecovered();
    const content = Buffer.from('Outsid');
    await db.resource.update({ where: { id: paper.id }, data: { content } });
    expect(await recoverFiles(db, null, null)).toMatchObject({ complete: false });
    expect(await seen(paper.id)).toEqual({ state: 'altered', opens: 'refused: altered' });
    await db.resource.update({ where: { id: paper.id }, data: { content: paper.content } });
    expect(await recoverFiles(db, null, null)).toMatchObject({ complete: true });
    expect((await seen(paper.id)).state).toBe('available');
  });

  // ── For as long as any backup of the database ──────────────────────────────

  it('are there for every backup of the database that is still kept, and not only today’s', async () => {
    const stamp = (at: Date) => at.toISOString().replace(/[-:]|\.\d+/gu, '');
    const backup = (period: string, daysAgo: number) => {
      const at = new Date(Date.now() - daysAgo * DAY_MS);
      const name = `witness-${stamp(at)}-${sha256Of(Buffer.from(`${period}${daysAgo}`))}.dump.cms`;
      bucket.kept.set(`backups-${period}/rehearsal-tests/${name}`, [
        {
          ...{ id: 'one', at, content: Buffer.from('x'), deleted: false, mode: 'COMPLIANCE' },
          lockedUntil: new Date(at.getTime() + 365 * DAY_MS),
        },
      ]);
      return `${period}/${name}`;
    };
    /** As if all that was sent so far had been sent that long ago. */
    const agedBy = (days: number) => {
      for (const [key, versions] of [...bucket.kept]) {
        if (!key.startsWith('backups-files/')) continue;
        for (const one of versions) {
          one.at = new Date(one.at.getTime() - days * DAY_MS);
          one.lockedUntil = new Date(one.lockedUntil!.getTime() - days * DAY_MS);
        }
      }
    };
    const early = await resource('Deleted since');
    await copyAll();
    const { sealedSha256 } = await db.fileCopy.findFirstOrThrow();
    agedBy(200);
    const monthly = backup('monthly', 199);
    backup('monthly', 300);
    // Its record goes, and with it what opens the copy. The old backup still has that.
    await db.resource.delete({ where: { id: early.id } });
    files.kept.delete(early.key);
    await resource('Of today');
    await copyAll();
    backup('daily', 0);
    expect(await inspect()).toMatchObject({
      ...{ copies: 2, relied: 1, backups: 2, backupsBefore: 1, problems: [] },
    });

    const at = `backups-files/rehearsal-tests/files/${sealedSha256}.sealed`;
    const copy = bucket.kept.get(at)!;
    bucket.kept.delete(at);
    expect((await inspect()).problems).toEqual([
      `${monthly} needs 1 copies of files that are not there.`,
    ]);
    bucket.kept.set(at, copy);
    // It would end before the backup does.
    const [version] = copy;
    version!.at = new Date(version!.at.getTime() - 400 * DAY_MS);
    expect((await inspect()).problems).toContainEqual(
      `${monthly} needs 1 copies of files that end before it.`,
    );
  });

  it('are listed also when a night’s run broke off, for the backup that is taken after it', async () => {
    await resource('One');
    await copyAll();
    // Three in a row, wherever among them the first one comes.
    for (const text of ['2', '3', '4', '5', '6']) await resource(text);
    const add = store.add.bind(store);
    store.add = async () => {
      throw new Error('no route');
    };
    await expect(copyAll()).rejects.toThrow(/no route/u);
    store.add = add;
    const lists = await store.lists();
    expect(lists).toHaveLength(2);
    expect((await store.readList(lists[1]!)).copies).toHaveLength(1);
  });
});
