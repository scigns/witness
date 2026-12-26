import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { ArchivedItem, ArchiveReader } from '../security-journal/archive.port.js';
import {
  hashOfEntry,
  hashOfSegment,
  nameOf,
  NO_HASH,
  signSegment,
  type JournalEntry,
  type Segment,
} from '../security-journal/segment.js';
import { changeIn, readEvidence, requireFresh } from './evidence.js';
import { Changes, DETAIL } from './reapply.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const signingKey = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
const trustedKeys = [publicKey.export({ format: 'der', type: 'spki' }).toString('base64')];
const environment = 'production';
const config = { environment, trustedKeys };
const body = (kind: string, detail: object) =>
  JSON.stringify({
    ...{ environment, at: '2026-12-26T00:00:00.000Z', kind, subject: randomUUID() },
    ...{ removed: false, detail },
  });

/** Segments with the given numbers of entries, and what the last says there were. */
function history(sizes: readonly number[], change: (segment: Segment) => Segment = (s) => s) {
  let head = { sequence: 0, hash: NO_HASH };
  let previous = NO_HASH;
  const files = new Map<string, string>();
  sizes.forEach((size, index) => {
    const entries: JournalEntry[] = Array.from({ length: size }, () => {
      const sequence = head.sequence + 1;
      const said = body('account', { account_state: 'suspended' });
      const entry = { sequence, hash: hashOfEntry(sequence, head.hash, said), body: said };
      head = { sequence, hash: entry.hash };
      return entry;
    });
    const number = index + 1;
    const incarnation = '00000000-0000-4000-8000-000000000001';
    const at = `2026-12-26T00:0${number}:00.000Z`;
    const segment = change({
      ...{ version: 1, environment, incarnation, number, previous, at, head, entries },
    });
    const text = signSegment(segment, signingKey);
    previous = hashOfSegment(text);
    files.set(nameOf(environment, number), text);
  });
  return files;
}
function archiveOf(files: ReadonlyMap<string, string>, versions = 1): ArchiveReader {
  return {
    read: async (name) => files.get(name) ?? null,
    list: async (): Promise<ArchivedItem[]> =>
      [...files.keys()].map((name) => ({ name, versions })),
    shortcomings: async () => [],
  };
}
const read = (files: ReadonlyMap<string, string>, versions?: number) =>
  readEvidence(archiveOf(files, versions), config, null);

describe('what the archive says', () => {
  it('is taken whole and in order', async () => {
    const { entries, last, segments } = await read(history([2, 0, 3]));
    expect(entries.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5]);
    expect({ segments, number: last.number }).toEqual({ segments: 3, number: 3 });
  });

  it.each([
    ['none in between', 2, 'Segment 2 of the archive is missing'],
    ['none at the start that this database knows of', 1, 'Segment 1 of the archive is missing'],
  ])('is refused with %s', async (_, number, reason) => {
    const files = history([1, 1, 1]);
    files.delete(nameOf(environment, number));
    const known = { number: 1, hash: NO_HASH };
    await expect(readEvidence(archiveOf(files), config, known)).rejects.toThrow(reason);
  });

  it('is refused if it ends before what this database already sent', async () => {
    const known = { number: 5, hash: NO_HASH };
    await expect(readEvidence(archiveOf(history([1])), config, known)).rejects.toThrow('missing');
  });

  it('is refused if something was written over, or marked as deleted', async () => {
    await expect(read(history([1]), 2)).rejects.toThrow('written over');
  });

  it('is refused if a segment is from a different line, though signed', async () => {
    const files = history([1, 1]);
    const other = history([1, 1]);
    files.set(nameOf(environment, 2), other.get(nameOf(environment, 2))!);
    await expect(read(files)).rejects.toThrow('does not follow');
  });

  it('is refused if an entry is missing or altered, though signed', async () => {
    const without = history([3], (s) => ({ ...s, entries: s.entries.filter((_, i) => i !== 1) }));
    await expect(read(without)).rejects.toThrow('Entry 2 of the journal is missing');
    const altered = history([3], (s) => ({
      ...s,
      entries: s.entries.map((e) => ({ ...e, body: e.body.replace('suspended', 'active') })),
    }));
    await expect(read(altered)).rejects.toThrow('altered');
  });

  it('is refused under another segment’s name, or from another environment', async () => {
    const renamed = history([1, 1]);
    renamed.set(nameOf(environment, 2), renamed.get(nameOf(environment, 1))!);
    await expect(read(renamed)).rejects.toThrow('another segment’s name');
    const foreign = history([1], (s) => ({ ...s, environment: 'staging' }));
    await expect(read(foreign)).rejects.toThrow('another environment');
  });

  it('is too old when the service cannot have gone without it for so long', async () => {
    const { last } = await read(history([1]));
    const after = (minutes: number) => new Date(new Date(last.at).getTime() + minutes * 60_000);
    expect(() => requireFresh(last, after(15), 15)).not.toThrow();
    expect(() => requireFresh(last, after(17), 15)).toThrow('something is missing');
  });
});

describe('what is applied again', () => {
  it('is everything that the database writes down', () => {
    const directory = fileURLToPath(new URL('../../prisma/migrations', import.meta.url));
    const kinds = new Set<string>();
    for (const name of readdirSync(directory).filter((entry) => !entry.endsWith('.toml'))) {
      const sql = readFileSync(`${directory}/${name}/migration.sql`, 'utf8');
      for (const [, kind] of sql.matchAll(/"journal_change"\('(\w+)'/gu)) kinds.add(kind!);
    }
    expect([...kinds].sort()).toEqual(Object.keys(DETAIL).sort());
  });

  it('is refused when it is of a kind, or in a form, this release does not know', () => {
    const entry = (kind: string, detail: object): JournalEntry => ({
      ...{ sequence: 1, hash: NO_HASH, body: body(kind, detail) },
    });
    const apply = (kind: string, detail: object) =>
      new Changes([changeIn(entry(kind, detail), environment)]);
    expect(() => apply('account', { account_state: 'suspended' })).not.toThrow();
    expect(() => apply('from_later', {})).toThrow("kind 'from_later'");
    expect(() => apply('account', {})).toThrow("kind 'account'");
    expect(() => changeIn(entry('account', {}), 'staging')).toThrow('from elsewhere');
  });
});
