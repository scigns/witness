import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fakeStore, type FakeStore } from '../../test/backup-bucket.js';
import { parseBackupName } from './backup-name.js';
import { BackupStore } from './backup-store.js';
import { inspectBackups } from './inspection.js';

const DAY_MS = 24 * 60 * 60_000;
const DAYS = { daily: 30, weekly: 90, monthly: 365 };
/** As `openssl cms -encrypt -stream -aes-256-gcm` begins, and then anything. */
const encrypted = (text: string) =>
  Buffer.concat([Buffer.from('3080060b2a864886f70d0109100117a080', 'hex'), Buffer.from(text)]);
const TODAY = new Date();
const nameOf = (content: Buffer, system = 'witness', at = TODAY) =>
  `${system}-${at.toISOString().replace(/[-:]|\.\d+/gu, '')}-${createHash('sha256')
    .update(content)
    .digest('hex')}.dump.cms`;
async function* inPieces(content: Buffer, size = 7) {
  for (let from = 0; from < content.length; from += size) yield content.subarray(from, from + size);
}

let bucket: FakeStore;
let store: BackupStore;
beforeEach(async () => {
  bucket = await fakeStore();
  store = new BackupStore(bucket.config, 64);
});
afterEach(() => bucket.close());

const send = (content: Buffer, name = nameOf(content)) =>
  store.store('daily', name, inPieces(content));
const readBack = async (name: string) => {
  const [found] = (await store.list('daily')).filter((one) => one.name === name);
  const chunks: Uint8Array[] = [];
  for await (const chunk of store.read('daily', found!)) chunks.push(chunk);
  return Buffer.concat(chunks);
};

describe('a backup that is sent off the host', () => {
  it.each([
    ['in one part', 10],
    ['in several', 500],
    ['in several that come out even', 256 - 17],
  ])('arrives as it was, %s', async (_, length) => {
    const content = encrypted('x'.repeat(length));
    expect(await send(content)).toBe('stored');
    expect(await readBack(nameOf(content))).toEqual(content);
    // Again, as after an answer that got lost.
    expect(await send(content)).toBe('exists');
    expect([...bucket.kept.values()]).toHaveLength(1);
  });

  it('is not kept in part, or as something else than its name says', async () => {
    for (const length of [10, 500]) {
      const content = encrypted('x'.repeat(length));
      await expect(send(content.subarray(0, -1), nameOf(content))).rejects.toThrow(/not the one/u);
    }
    bucket.failPart = 3;
    await expect(send(encrypted('x'.repeat(500)))).rejects.toThrow();
    expect(bucket.kept.size).toBe(0);
    expect(bucket.asked.filter((what) => what.startsWith('DELETE'))).toHaveLength(2);
  });

  it('goes nowhere unless it is encrypted', async () => {
    const dump = Buffer.from('PGDMP and everything anyone said in a session');
    await expect(send(dump)).rejects.toThrow(/not an encrypted backup/u);
    await expect(send(Buffer.alloc(0))).rejects.toThrow(/empty/u);
    await expect(send(encrypted('x'), '../elsewhere')).rejects.toThrow(/not the name/u);
    expect(bucket.asked).toEqual([]);
  });

  it('is read as it was stored first, whatever was put over it, and not if damaged', async () => {
    const content = encrypted('first');
    const name = nameOf(content);
    await send(content);
    const [versions] = [...bucket.kept.values()];
    const [first] = versions!;
    versions!.push({ ...first!, id: 'second', content: encrypted('another') });
    versions!.push({ ...first!, id: 'third', deleted: true });
    expect(await readBack(name)).toEqual(content);
    first!.content = encrypted('fir5t');
    await expect(readBack(name)).rejects.toThrow(/damaged/u);
  });
});

describe('looking at the backups from outside', () => {
  const filled = async () => {
    for (const period of ['daily', 'weekly', 'monthly'] as const) {
      for (const system of ['witness', 'keycloak']) {
        const content = encrypted(`${system} today`);
        await store.store(period, nameOf(content, system), inPieces(content));
      }
    }
  };
  const problems = async (now = new Date()) => (await inspectBackups(store, DAYS, now)).problems;

  it('finds nothing wrong, and has read the newest to their end', async () => {
    await filled();
    const { periods, problems } = await inspectBackups(store, DAYS);
    expect(problems).toEqual([]);
    expect(periods.daily).toMatchObject({ count: 2, verified: { length: 2 } });
  });

  it('says when nothing has come, which a lost host cannot', async () => {
    expect(await problems()).toHaveLength(6);
    await filled();
    const later = await problems(new Date(Date.now() + 27 * 60 * 60_000));
    expect(later).toEqual([
      expect.stringMatching(/^daily: There is no backup of witness from the last 26 hours/u),
      expect.stringMatching(/^daily: There is no backup of keycloak/u),
    ]);
  });

  it('says when one is damaged, replaced, hidden, not locked, or was never ended', async () => {
    await filled();
    const [first] = [...bucket.kept.values()][0]!;
    const versions = [...bucket.kept.values()][0]!;
    const { content, lockedUntil } = first!;

    first!.content = encrypted('witness t0day');
    expect(await problems()).toEqual([expect.stringContaining('cannot be read to its end')]);
    first!.content = content;
    first!.mode = 'GOVERNANCE';
    expect(await problems()).toEqual([expect.stringContaining('not locked for 30 days')]);
    first!.mode = 'COMPLIANCE';
    first!.lockedUntil = new Date(lockedUntil!.getTime() - 2 * DAY_MS);
    expect(await problems()).toEqual([expect.stringContaining('not locked for 30 days')]);
    first!.lockedUntil = lockedUntil;

    versions.push({ ...first!, id: 'second' });
    expect(await problems()).toEqual([expect.stringContaining('written over')]);
    versions.pop();
    versions.push({ ...first!, id: 'marked', deleted: true });
    expect(await problems()).toEqual([expect.stringContaining('deleted before its time')]);
    versions.pop();

    const old = encrypted('from long ago');
    const then = new Date(Date.now() - 38 * DAY_MS);
    await send(old, nameOf(old, 'witness', then));
    [...bucket.kept.values()].at(-1)![0]!.at = then;
    expect(await problems()).toEqual([expect.stringContaining('should have ended')]);
  });

  it('says when a bucket does not keep them as agreed', async () => {
    await filled();
    bucket.days['backups-daily'] = { lock: 29, end: 32 };
    bucket.days['backups-weekly'] = { lock: 90, end: null };
    bucket.days['backups-monthly'] = { lock: 365, end: 800 };
    expect(await problems()).toEqual([
      expect.stringMatching(/^daily: .*29 days, and has to be at least 30/u),
      expect.stringMatching(/^weekly: Nothing ends/u),
      expect.stringMatching(/^monthly: .*after 800 days/u),
    ]);
  });

  it('refuses a bucket with anything else in it', async () => {
    await filled();
    bucket.kept.set('backups-daily/rehearsal-tests/notes.txt', [...bucket.kept.values()][0]!);
    await expect(problems()).rejects.toThrow(/something else among them/u);
  });
});

describe('the name of a backup', () => {
  it('says what it is of, from when, and its checksum', () => {
    const sha256 = 'a'.repeat(64);
    expect(parseBackupName(`keycloak-20261227T030005Z-${sha256}.dump.cms`)).toEqual({
      ...{ system: 'keycloak', sha256 },
      takenAt: new Date('2026-12-27T03:00:05Z'),
    });
    for (const name of [
      `witness-20261327T030005Z-${sha256}.dump.cms`,
      `witness-20261227T030005Z-${sha256}.dump`,
      'witness-20261227T030005Z.dump.cms',
      `files-20261227T030005Z-${sha256}.dump.cms`,
    ]) {
      expect(parseBackupName(name), name).toBeNull();
    }
  });
});
