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
import { inspectArchive, requireCheckpoint } from './checkpoint.js';
import { changeIn, readEvidence } from './evidence.js';
import { Changes, DETAIL, lesserRole } from './reapply.js';
import { ROLE_GRANTS } from '../authz/role-grants.js';
import { permissionsOf } from '../authz/role-resolution.service.js';
import { WITNESS_ROLES } from '@witness/domain';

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
      maxLagMinutes: 15,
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
    readLocked: async (name) => {
      const content = files.get(name);
      return content === undefined ? null : { content, lockedUntil: null };
    },
    list: async (): Promise<ArchivedItem[]> =>
      [...files.keys()].map((name) => ({ name, versions, storedAt: new Date(0) })),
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
});

describe('a checkpoint', () => {
  const MINUTE = 60_000;
  const keeper = generateKeyPairSync('ed25519');
  const keyPair = ({ privateKey: own, publicKey: other }: typeof keeper) => ({
    checkpointSigningKey: own.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    checkpointKeys: [other.export({ format: 'der', type: 'spki' }).toString('base64')],
  });
  const keys = keyPair(keeper);

  /** The keeper's view of a store with a clock of its own. */
  function store(sizes: readonly number[]) {
    const files = new Map<string, { text: string; storedAt: Date; versions: number }>();
    /** How the store protects what is in it. */
    const guard = { shortcomings: [] as string[], lockedDays: 90 as number | null, except: '' };
    for (const [name, text] of history(sizes)) {
      files.set(name, { text, storedAt: new Date(0), versions: 1 });
    }
    const clock = { now: 0 };
    const archive = {
      read: async (name: string) => files.get(name)?.text ?? null,
      readLocked: async (name: string) => {
        const file = files.get(name);
        if (file === undefined) return null;
        const days = guard.except !== '' && name.includes(guard.except) ? null : guard.lockedDays;
        const lockedUntil =
          days === null ? null : new Date(file.storedAt.getTime() + days * 24 * 60 * MINUTE);
        return { content: file.text, lockedUntil };
      },
      list: async (prefix: string): Promise<ArchivedItem[]> =>
        [...files]
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, { storedAt, versions }]) => ({ name, versions, storedAt }))
          .sort((a, b) => (a.name < b.name ? -1 : 1)),
      shortcomings: async () => guard.shortcomings,
      create: async (name: string, text: string) => {
        files.set(name, { text, storedAt: new Date(clock.now), versions: 1 });
        return 'created' as const;
      },
    };
    const check = async (minutes: number, by = keys) => {
      clock.now = minutes * MINUTE;
      return inspectArchive(archive, { ...config, ...by }, 90);
    };
    const accept = async (checkpointKeys = keys.checkpointKeys) =>
      requireCheckpoint(
        archive,
        { environment, checkpointKeys },
        await readEvidence(archive, config, null),
      );
    return { files, guard, check, accept };
  }

  it.each([
    ['versioning is off', { shortcomings: ['Versioning is not on.'] }],
    ['encryption is off', { shortcomings: ['Default encryption is not on.'] }],
    ['Object Lock is off', { shortcomings: ['Object Lock is not on.'], lockedDays: null }],
    ['retention is too short', { shortcomings: ['Default retention is 30 days.'] }],
    ['its segments were locked for too short a time', { lockedDays: 30 }],
    ['one segment is not locked, whatever the settings say now', { except: '000002.json' }],
  ])('is not made where %s', async (_, change) => {
    const bad = store([1, 1]);
    Object.assign(bad.guard, change);
    const found = await bad.check(20);
    expect(found).toMatchObject({
      checkpoint: null,
      shortcomings: expect.arrayContaining([expect.any(String)]),
    });
    expect([...bad.files.keys()].filter((name) => name.startsWith('_checkpoints'))).toEqual([]);
    await expect(bad.accept()).rejects.toThrow('has no checkpoint');
  });

  it.each([
    ['falls short now', { shortcomings: ['Versioning is not on.'] }, 'Versioning is not on.'],
    ['has a segment that nobody locked', { except: '000002.json' }, 'Segment 2 of the archive'],
    ['has only segments whose lock had run out', { lockedDays: 0 }, 'Segment 1 of the archive'],
    ['does not lock the checkpoint', { except: '_checkpoints' }, 'The last checkpoint was not'],
  ])('does not vouch for an archive that %s', async (_, change, reason) => {
    const { guard, check, accept } = store([1, 1]);
    expect((await check(20)).checkpoint).not.toBeNull();
    await expect(accept()).resolves.toMatchObject({ storedAt: new Date(20 * MINUTE) });
    Object.assign(guard, change);
    await expect(accept()).rejects.toThrow(reason);
  });

  it('is needed, of the very last segment, from when the service had to have closed', async () => {
    const { files, check, accept } = store([1, 1]);
    await expect(accept()).rejects.toThrow('has no checkpoint');
    // By the store's clock it could have answered until then.
    await check(15);
    await expect(accept()).rejects.toThrow('could still have been answering');
    const { checkpoint } = await check(16);
    expect(await accept()).toMatchObject({ name: checkpoint });
    // As many segments, and not the ones that were checked.
    for (const [name, text] of history([1, 1])) {
      files.set(name, { text, storedAt: new Date(0), versions: 1 });
    }
    await expect(accept()).rejects.toThrow('another history');
  });

  it('shows that the archive went on after it, or has lost its end', async () => {
    const { files, check, accept } = store([1, 1, 1]);
    const third = nameOf(environment, 3);
    const kept = files.get(third)!;
    files.delete(third);
    await check(16);
    files.set(third, kept);
    await expect(accept()).rejects.toThrow('went on to segment 3');
    await check(32);
    expect(await accept()).toBeTruthy();
    files.delete(third);
    // Whole in itself, and signed: only the checkpoint knows of the third.
    await expect(accept()).rejects.toThrow('Something is missing');
    await expect(check(48)).rejects.toThrow('missing');
  });

  it('is worth nothing from another key, altered, renamed or written over', async () => {
    const { files, check, accept } = store([1]);
    const { checkpoint } = await check(16, keyPair(generateKeyPairSync('ed25519')));
    await expect(accept()).rejects.toThrow('not signed by a trusted checkpoint key');
    // Not from the service's own key either, whatever it is said to be trusted for.
    files.delete(checkpoint!);
    const { checkpoint: own } = await check(16);
    const good = files.get(own!)!;
    files.set(own!, { ...good, text: good.text.replace('production', 'elsewhere') });
    await expect(accept()).rejects.toThrow('damaged');
    files.set(own!, { ...good, versions: 2 });
    await expect(accept()).rejects.toThrow('written over');
    files.delete(own!);
    files.set(own!.replace(/-\d+/u, '-9999999999999'), good);
    await expect(accept()).rejects.toThrow('about something else');
  });

  it('tells its keeper that the service has gone quiet, though it is whole', async () => {
    const { files, check } = store([1]);
    expect(await check(16)).toMatchObject({ serviceSilent: true, lastSegment: 1 });
    const name = nameOf(environment, 1);
    files.set(name, { ...files.get(name)!, storedAt: new Date() });
    expect(await check(17)).toMatchObject({ serviceSilent: false });
  });
});

describe('a role after a restoration', () => {
  const scopes = ['organisation', 'workspace', 'platform'];
  const pairs = scopes.flatMap((scope) =>
    WITNESS_ROLES.flatMap((had) => WITNESS_ROLES.map((has) => [scope, had, has] as const)),
  );

  it.each(pairs)('in %s, from %s to %s, never permits more than either', (scope, had, has) => {
    const left = lesserRole(had, has, scope);
    const [before, after] = [permissionsOf(had, scope)!, permissionsOf(has, scope)!];
    const permitted = left === null ? new Set<string>() : permissionsOf(left, scope)!;
    for (const permission of permitted) {
      expect(before.has(permission) && after.has(permission), permission).toBe(true);
    }
    // Withheld only where neither is the lesser.
    const within = (one: ReadonlySet<string>, other: ReadonlySet<string>) =>
      [...one].every((permission) => other.has(permission));
    expect(left === null).toBe(!within(before, after) && !within(after, before));
  });

  it('is withheld between two that a number would have called equal', () => {
    expect(lesserRole('contributor', 'reviewer', 'workspace')).toBeNull();
    expect(lesserRole('facilitator', 'billing_manager', 'organisation')).toBeNull();
    expect(lesserRole('contributor', 'reader', 'workspace')).toBe('reader');
    expect(lesserRole('reader', 'admin', 'workspace')).toBe('reader');
  });

  it('is withheld when nobody knows what it permits', () => {
    expect(lesserRole('admin', 'something', 'workspace')).toBeNull();
    expect(lesserRole('something', 'reader', 'workspace')).toBeNull();
    // Otherwise a tier that is left out of the table would permit nothing, and be the lesser.
    expect(Object.keys(ROLE_GRANTS)).toContain('steward');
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
