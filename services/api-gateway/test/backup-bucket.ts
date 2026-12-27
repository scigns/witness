/**
 * A store that answers as the documentation of S3 says it does, with versions
 * and conditional writes, for what is sent off the host. What a real one lets
 * whom do is tried in `scripts/release/rehearse_recovery.py`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { BackupStoreConfig } from '@witness/config';

interface Version {
  readonly id: string;
  at: Date;
  content: Buffer;
  /** Null when it is only a mark that says deleted. */
  lockedUntil: Date | null;
  readonly deleted: boolean;
  mode: string;
}

export interface FakeStore {
  readonly url: string;
  readonly config: BackupStoreConfig;
  /** The oldest first, by `<bucket>/<key>`. */
  readonly kept: Map<string, Version[]>;
  readonly asked: string[];
  /** Days that each bucket locks what it is given, and after which it ends it. */
  readonly days: Record<string, { lock: number; end: number | null }>;
  /** Answers to nothing while it is set. */
  broken: boolean;
  /** Fails the part with this number, as a line that breaks would. */
  failPart: number | null;
  close(): Promise<void>;
}

const DAY_MS = 24 * 60 * 60_000;

export async function fakeStore(environment = 'rehearsal-tests'): Promise<FakeStore> {
  const uploads = new Map<string, Map<number, Buffer>>();
  const store = {
    kept: new Map<string, Version[]>(),
    asked: [] as string[],
    days: {
      'backups-daily': { lock: 30, end: 32 },
      'backups-weekly': { lock: 90, end: 92 },
      'backups-monthly': { lock: 365, end: 367 },
      'backups-files': { lock: 750, end: 752 },
    } as FakeStore['days'],
    broken: false,
    failPart: null as number | null,
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = decodeURIComponent(url.pathname.slice(1)).replace(/\/$/u, '');
    const [bucket = ''] = path.split('/');
    const query = url.searchParams;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const answer = (status: number, content: string | Buffer = '', headers = {}) => {
        response.writeHead(status, { 'content-type': 'application/xml', ...headers });
        response.end(request.method === 'HEAD' ? undefined : content);
      };
      const refuse = (status: number, code: string) =>
        answer(status, `<Error><Code>${code}</Code><Message>secret detail</Message></Error>`);
      store.asked.push(`${request.method} ${path}`);
      if (store.broken) return refuse(403, 'AccessDenied');
      const days = store.days[bucket];
      if (days === undefined) return refuse(404, 'NoSuchBucket');
      const keep = (content: Buffer) => {
        if (request.headers['if-none-match'] !== '*') return refuse(400, 'InvalidRequest');
        if (store.kept.has(path)) return refuse(412, 'PreconditionFailed');
        const at = new Date();
        store.kept.set(path, [
          {
            ...{ id: randomUUID(), at, content, deleted: false, mode: 'COMPLIANCE' },
            lockedUntil: new Date(at.getTime() + days.lock * DAY_MS),
          },
        ]);
        return answer(200, '<CompleteMultipartUploadResult/>');
      };
      if (query.has('versioning')) {
        return answer(
          200,
          '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
        );
      }
      if (query.has('object-lock')) {
        return answer(
          200,
          '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention>' +
            `<Mode>COMPLIANCE</Mode><Days>${days.lock}</Days></DefaultRetention></Rule></ObjectLockConfiguration>`,
        );
      }
      if (query.has('encryption')) {
        return answer(
          200,
          '<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256' +
            '</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>',
        );
      }
      if (query.has('lifecycle')) {
        if (days.end === null) return refuse(404, 'NoSuchLifecycleConfiguration');
        return answer(
          200,
          '<LifecycleConfiguration><Rule><Status>Enabled</Status><Filter><Prefix></Prefix></Filter>' +
            `<Expiration><Days>${days.end - 1}</Days></Expiration><NoncurrentVersionExpiration>` +
            '<NoncurrentDays>1</NoncurrentDays></NoncurrentVersionExpiration></Rule></LifecycleConfiguration>',
        );
      }
      if (query.has('versions')) {
        const listed = [...store.kept]
          .filter(([key]) => key.startsWith(`${bucket}/${query.get('prefix') ?? ''}`))
          .flatMap(([key, versions]) =>
            [...versions].reverse().map((version) => {
              const kind = version.deleted ? 'DeleteMarker' : 'Version';
              return (
                `<${kind}><Key>${key.slice(bucket.length + 1)}</Key><VersionId>${version.id}</VersionId>` +
                `<LastModified>${version.at.toISOString()}</LastModified><Size>${version.content.length}</Size></${kind}>`
              );
            }),
          );
        return answer(
          200,
          `<ListVersionsResult><IsTruncated>false</IsTruncated>${listed.join('')}</ListVersionsResult>`,
        );
      }
      const upload = query.get('uploadId') ?? '';
      if (request.method === 'POST' && query.has('uploads')) {
        const id = randomUUID();
        uploads.set(id, new Map());
        return answer(
          200,
          `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      if (request.method === 'DELETE' && upload !== '') {
        uploads.delete(upload);
        return answer(204);
      }
      if (request.method === 'PUT') {
        const sum = createHash('sha256').update(body).digest('base64');
        if (request.headers['x-amz-checksum-sha256'] !== sum) return refuse(400, 'BadDigest');
        if (upload === '') return keep(body);
        const part = Number(query.get('partNumber'));
        if (part === store.failPart) return refuse(403, 'RequestTimeTooSkewed');
        uploads.get(upload)!.set(part, body);
        return answer(200, '', { etag: `"${part}"`, 'x-amz-checksum-sha256': sum });
      }
      if (request.method === 'POST') {
        const parts = [...uploads.get(upload)!].sort(([a], [b]) => a - b);
        uploads.delete(upload);
        return keep(Buffer.concat(parts.map(([, content]) => content)));
      }
      const wanted = query.get('versionId');
      const versions = store.kept.get(path) ?? [];
      const version = wanted === null ? versions.at(-1) : versions.find(({ id }) => id === wanted);
      if (version === undefined) return refuse(404, 'NoSuchVersion');
      return answer(200, version.content, {
        ...(version.lockedUntil === null
          ? {}
          : {
              'x-amz-object-lock-mode': version.mode,
              'x-amz-object-lock-retain-until-date': version.lockedUntil.toISOString(),
            }),
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(store, {
    url,
    config: {
      ...{ environment, endpoint: url, region: 'x', forcePathStyle: true },
      buckets: { daily: 'backups-daily', weekly: 'backups-weekly', monthly: 'backups-monthly' },
      credentials: { accessKeyId: 'x', secretAccessKey: 'x' },
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  });
}
