/**
 * `objectKey()` and `resolveStoredContent()` are the two functions every
 * StoragePort consumer goes through — see storage.service.ts's file header.
 * A bug in either is a bug in every consumer at once, which is exactly why
 * these are tested directly rather than only indirectly through
 * evidence-attachment.service.test.ts and resources.service.ts's callers.
 */

import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import type { StoragePort } from './storage.port.js';
import {
  asStoredFileResponse,
  fileStateOf,
  objectKey,
  resolveStoredContent,
  StoredFileError,
} from './storage.service.js';

const ORG_1 = '11111111-1111-4111-8111-111111111111';
const ORG_2 = '22222222-2222-4222-8222-222222222222';

describe('objectKey', () => {
  it('prefixes by organisation, then kind, then id', () => {
    expect(objectKey({ organisationId: ORG_1, kind: 'evidence-attachment', id: 'abc' })).toBe(
      `${ORG_1}/evidence-attachment/abc`,
    );
  });

  it('ATTACK — two organisations never produce the same key for the same id and kind', () => {
    const a = objectKey({ organisationId: ORG_1, kind: 'resource', id: 'same-id' });
    const b = objectKey({ organisationId: ORG_2, kind: 'resource', id: 'same-id' });
    expect(a).not.toBe(b);
  });
});

function fakeStorage(objects: Record<string, { content: Buffer; contentType: string }>) {
  return {
    put: async () => {},
    get: async (key: string) => objects[key] ?? null,
    delete: async () => {},
  } as unknown as StoragePort;
}

/** What its record says of a file. */
const recordOf = (content: Buffer) => ({
  sizeBytes: content.length,
  checksumSha256: createHash('sha256').update(content).digest('hex'),
});
const UNKNOWN = { sizeBytes: null, checksumSha256: null };

const OWNER = { organisationId: 'org', kind: 'resource' as const, id: 'id' };

describe('resolveStoredContent', () => {
  it('returns the inline content column when storageKey is null', async () => {
    const content = Buffer.from('inline bytes');
    const result = await resolveStoredContent(
      null,
      { content, storageKey: null, ...recordOf(content) },
      OWNER,
    );
    expect(result).toBe(content);
  });

  it('fetches from StoragePort when storageKey is set', async () => {
    const content = Buffer.from('object store bytes');
    const storage = fakeStorage({ 'org/resource/id': { content, contentType: 'audio/wav' } });
    const result = await resolveStoredContent(
      storage,
      {
        content: null,
        storageKey: 'org/resource/id',
        ...recordOf(content),
      },
      OWNER,
    );
    expect(result).toBe(content);
  });

  it('throws when storageKey is set but StoragePort is not configured', async () => {
    await expect(
      resolveStoredContent(
        null,
        { content: null, storageKey: 'org/resource/id', ...UNKNOWN },
        OWNER,
      ),
    ).rejects.toThrow(/not configured/i);
  });

  it('throws when storageKey is set but the object is missing from the store', async () => {
    const storage = fakeStorage({});
    await expect(
      resolveStoredContent(
        storage,
        { content: null, storageKey: 'org/resource/id', ...UNKNOWN },
        OWNER,
      ),
    ).rejects.toThrow(/missing from storage/i);
  });

  it('throws when neither content nor storageKey is set — a row that should never exist', async () => {
    await expect(
      resolveStoredContent(null, { content: null, storageKey: null, ...UNKNOWN }, OWNER),
    ).rejects.toThrow(/no content in either storage/i);
  });

  it('never returns a file that is not what was stored, also when it has the same size', async () => {
    const stored = Buffer.from('what was stored');
    for (const found of ['what was sTored', 'what was', '']) {
      const content = Buffer.from(found);
      const record = { ...recordOf(stored), storageKey: 'org/resource/id' };
      const inStore = resolveStoredContent(
        fakeStorage({ 'org/resource/id': { content, contentType: 'x' } }),
        { content: null, ...record },
        OWNER,
      );
      await expect(inStore).rejects.toMatchObject({ problem: 'altered' });
      const inDatabase = resolveStoredContent(
        null,
        { content, ...record, storageKey: null },
        OWNER,
      );
      await expect(inDatabase).rejects.toMatchObject({ problem: 'altered' });
    }
  });
});

it('rejects a foreign object pointer before contacting storage', async () => {
  const get = vi.fn();
  const storage = { get } as unknown as StoragePort;
  await expect(
    resolveStoredContent(
      storage,
      { content: null, storageKey: 'foreign/resource/id', ...UNKNOWN },
      OWNER,
    ),
  ).rejects.toThrow(/ownership/);
  expect(get).not.toHaveBeenCalled();
});

describe('what people are told of a file', () => {
  it('tells one that is gone from one that is damaged and from a store out of reach', () => {
    const said = (error: unknown) => {
      const answer = asStoredFileResponse(error, 'OTHER');
      return [answer.getStatus(), (answer.getResponse() as { error: { code: string } }).error.code];
    };
    expect(said(new StoredFileError('missing', ''))).toEqual([404, 'STORED_FILE_MISSING']);
    expect(said(new StoredFileError('altered', ''))).toEqual([409, 'STORED_FILE_ALTERED']);
    expect(said(new StoredFileError('unavailable', ''))).toEqual([503, 'FILE_STORAGE_UNAVAILABLE']);
    expect(said(new Error('ownership'))).toEqual([404, 'OTHER']);
  });

  it('takes none for recovered before it was compared to its record', () => {
    expect(fileStateOf({ fileProblem: null }, true)).toBe('unverified');
    expect(fileStateOf({ fileProblem: null }, false)).toBe('available');
    for (const problem of ['missing', 'altered', 'unverified']) {
      expect(fileStateOf({ fileProblem: { problem } }, false)).toBe(problem);
      expect(fileStateOf({ fileProblem: { problem } }, true)).toBe(problem);
    }
  });
});
