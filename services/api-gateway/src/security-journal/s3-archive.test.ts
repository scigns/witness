/** Against a server that answers as the documentation of S3 says it does. */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { S3Archive } from './s3-archive.js';

const asked: string[] = [];
const kept = new Map<string, string>();
let lock: Record<string, string> = {};
let settings: Record<string, string | null> = {};
let server: Server;
let archive: S3Archive;

const PROTECTED = {
  versioning: '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
  'object-lock':
    '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule>' +
    '<DefaultRetention><Mode>COMPLIANCE</Mode><Days>120</Days></DefaultRetention></Rule>' +
    '</ObjectLockConfiguration>',
  encryption:
    '<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault>' +
    '<SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule>' +
    '</ServerSideEncryptionConfiguration>',
};

beforeAll(async () => {
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const key = url.pathname.replace('/security/', '');
    asked.push(`${request.method} ${url.searchParams.has('versions') ? 'versions' : key}`);
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const answer = (status: number, text = '', headers = {}) => {
        response.writeHead(status, { 'content-type': 'application/xml', ...headers });
        response.end(text);
      };
      for (const [name, text] of Object.entries(settings)) {
        if (!url.searchParams.has(name)) continue;
        return text === null
          ? answer(404, '<Error><Code>NoSuchThing</Code></Error>')
          : answer(200, text);
      }
      if (url.searchParams.has('versions')) {
        const second = url.searchParams.get('key-marker') !== null;
        return answer(
          200,
          `<ListVersionsResult><IsTruncated>${!second}</IsTruncated>${
            second
              ? '<DeleteMarker><Key>e/2</Key><LastModified>2026-12-26T00:02:00.000Z</LastModified></DeleteMarker>'
              : '<NextKeyMarker>e/2</NextKeyMarker><Version><Key>e/1</Key><LastModified>2026-12-26T00:00:00.000Z</LastModified></Version><Version><Key>e/2</Key><LastModified>2026-12-26T00:01:00.000Z</LastModified></Version>'
          }</ListVersionsResult>`,
        );
      }
      if (request.method === 'PUT') {
        if (request.headers['if-none-match'] !== '*') return answer(400);
        if (request.headers['x-amz-checksum-sha256'] === undefined) return answer(400);
        if (kept.has(key)) return answer(412, '<Error><Code>PreconditionFailed</Code></Error>');
        kept.set(key, Buffer.concat(chunks).toString());
        return answer(200);
      }
      const found = kept.get(key);
      return found === undefined
        ? answer(404, '<Error><Code>NoSuchKey</Code></Error>')
        : answer(200, found, lock);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  archive = new S3Archive({
    ...{ kind: 's3', region: 'ap-southeast-2', bucket: 'security', forcePathStyle: true },
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    credentials: { accessKeyId: 'x', secretAccessKey: 'x' },
  });
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  asked.length = 0;
  settings = {};
  lock = {};
});

describe('the archive in S3', () => {
  it('adds, never replaces, and asks the store to see to that', async () => {
    expect(await archive.create('e/1', 'first')).toBe('created');
    expect(await archive.create('e/1', 'second')).toBe('exists');
    expect(await archive.read('e/1')).toBe('first');
    expect(await archive.read('e/9')).toBeNull();
  });

  it('says until when one is locked, and only where nobody can lift that', async () => {
    await archive.create('e/7', 'kept');
    const until = '2027-12-26T00:00:00.000Z';
    const locked = async (mode: string) => {
      lock = { 'x-amz-object-lock-mode': mode, 'x-amz-object-lock-retain-until-date': until };
      return (await archive.readLocked('e/7'))?.lockedUntil;
    };
    expect(await locked('COMPLIANCE')).toEqual(new Date(until));
    expect(await locked('GOVERNANCE')).toBeNull();
    lock = {};
    expect(await archive.readLocked('e/7')).toEqual({ content: 'kept', lockedUntil: null });
    expect(await archive.readLocked('e/8')).toBeNull();
  });

  it('counts what was written over or marked as deleted, on every page', async () => {
    expect(await archive.list('e/')).toEqual([
      { name: 'e/1', versions: 1, storedAt: new Date('2026-12-26T00:00:00Z') },
      { name: 'e/2', versions: 2, storedAt: new Date('2026-12-26T00:02:00Z') },
    ]);
  });

  it('says how a bucket falls short', async () => {
    settings = PROTECTED;
    expect(await archive.shortcomings(90)).toEqual([]);
    expect(await archive.shortcomings(400)).toEqual([expect.stringContaining('120 days')]);
    for (const [change, reason] of [
      [{ versioning: '<VersioningConfiguration/>' }, 'Versioning'],
      [{ encryption: null }, 'encryption'],
      [{ 'object-lock': PROTECTED['object-lock'].replace('COMPLIANCE', 'GOVERNANCE') }, 'mode'],
    ] as const) {
      settings = { ...PROTECTED, ...change };
      expect(await archive.shortcomings(90)).toEqual([expect.stringContaining(reason)]);
    }
    settings = {
      versioning: '<VersioningConfiguration/>',
      'object-lock': null,
      encryption: null,
    };
    expect(await archive.shortcomings(90)).toHaveLength(5);
  });

  it('does not take a refusal for an answer', async () => {
    settings = { versioning: null };
    const shut = new S3Archive({
      ...{ kind: 's3', region: 'x', bucket: 'security', forcePathStyle: true },
      ...{
        endpoint: 'http://127.0.0.1:9',
        credentials: { accessKeyId: 'x', secretAccessKey: 'x' },
      },
    });
    await expect(shut.create('e/3', 'x')).rejects.toThrow();
    await expect(shut.read('e/3')).rejects.toThrow();
  }, 20_000);
});
