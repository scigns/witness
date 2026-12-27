/**
 * The bucket that has the encrypted copies of stored files, and the lists of
 * which of them are relied on. A name is a checksum and says nothing of whose
 * file it is. There is nothing here to delete or replace one with.
 */

import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import type { FileCopyStoreConfig } from '@witness/config';

import {
  answered,
  BackupRefusedError,
  expiryOf,
  listStored,
  type Expiry,
  type StoredObjectVersion,
} from '../backups/bucket.js';
import { S3Archive } from '../security-journal/s3-archive.js';
import { looksSealed, sha256Of } from './sealed-file.js';

const TIMEOUT_MS = 15 * 60_000;
const limit = () => ({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) });

/** Which copies the database relied on when it was made. For whoever looks from outside. */
export interface CopyList {
  readonly at: string;
  /** Of the copies, as they are stored. */
  readonly copies: readonly string[];
  /** Files that were gone, altered or could not be copied. The host says which. */
  readonly problems: number;
}

export interface StoredList extends StoredObjectVersion {
  readonly sha256: string;
}

const COPY = /^([\da-f]{64})\.sealed$/u;
const LIST = /^\d{8}T\d{6}Z-([\da-f]{64})\.json$/u;

export class FileCopyStore {
  private readonly client: S3Client;

  constructor(private readonly config: FileCopyStoreConfig) {
    this.client = new S3Client({
      ...(config.endpoint === '' ? {} : { endpoint: config.endpoint }),
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: { ...config.credentials },
    });
  }

  async add(sealed: { readonly content: Buffer; readonly sha256: string }): Promise<void> {
    if (!looksSealed(sealed.content)) {
      throw new BackupRefusedError('This file is not encrypted, so it goes nowhere.');
    }
    await this.put(`files/${sealed.sha256}.sealed`, sealed.content, 'application/octet-stream');
  }

  async addList(list: CopyList): Promise<void> {
    const content = Buffer.from(JSON.stringify(list));
    const at = list.at.replace(/[-:]|\.\d+/gu, '');
    await this.put(`lists/${at}-${sha256Of(content)}.json`, content, 'application/json');
  }

  /** By their checksums. Refuses a bucket that has anything else in it. */
  async copies(): Promise<Map<string, StoredObjectVersion>> {
    const listed = await listStored(this.client, this.config.bucket, this.keyOf('files/'));
    return new Map(
      listed.map((one) => {
        const sha256 = COPY.exec(one.name)?.[1];
        if (sha256 === undefined) {
          throw new BackupRefusedError('The copies of files have something else among them.');
        }
        return [sha256, one];
      }),
    );
  }

  async newestList(): Promise<StoredList | null> {
    const listed = await listStored(this.client, this.config.bucket, this.keyOf('lists/'));
    const names = listed.flatMap((one) => {
      const sha256 = LIST.exec(one.name)?.[1];
      return sha256 === undefined ? [] : [{ ...one, sha256 }];
    });
    // By the store's own clock, and not by what the host said.
    return names.sort((a, b) => a.storedAt.getTime() - b.storedAt.getTime()).at(-1) ?? null;
  }

  async readList(list: StoredList): Promise<CopyList> {
    const content = await this.get(`lists/${list.name}`, list.versionId);
    if (content === null || sha256Of(content) !== list.sha256) {
      throw new BackupRefusedError('The list of the copies of files is damaged.');
    }
    return JSON.parse(content.toString('utf8')) as CopyList;
  }

  /** What was stored first under that name. Null if it is gone or is not what was sent. */
  async read(sha256: string): Promise<Buffer | null> {
    const name = `files/${sha256}.sealed`;
    const [original] = await listStored(this.client, this.config.bucket, this.keyOf(name));
    if (original === undefined) return null;
    const content = await this.get(name, original.versionId);
    return content !== null && sha256Of(content) === sha256 ? content : null;
  }

  /** Until when nobody at all can remove it. Null for one that somebody could. */
  async lockedUntil(sha256: string, { versionId }: StoredObjectVersion): Promise<Date | null> {
    const { ObjectLockMode, ObjectLockRetainUntilDate } = await this.client.send(
      new HeadObjectCommand({
        Bucket: this.config.bucket,
        Key: this.keyOf(`files/${sha256}.sealed`),
        ...(versionId === undefined ? {} : { VersionId: versionId }),
      }),
      limit(),
    );
    return ObjectLockMode === 'COMPLIANCE' ? (ObjectLockRetainUntilDate ?? null) : null;
  }

  /** How the bucket falls short of protecting what is in it. */
  async shortcomings(retentionDays: number): Promise<readonly string[]> {
    const { endpoint, region, forcePathStyle, credentials, bucket } = this.config;
    return new S3Archive({
      ...{ kind: 's3', endpoint, region, forcePathStyle, credentials, bucket },
    }).shortcomings(retentionDays);
  }

  async expiry(): Promise<Expiry> {
    return expiryOf(this.client, this.config.bucket);
  }

  private keyOf(name: string): string {
    return `${this.config.environment}/${name}`;
  }

  private async get(name: string, versionId: string | undefined): Promise<Buffer | null> {
    try {
      const { Body } = await this.client.send(
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: this.keyOf(name),
          ...(versionId === undefined ? {} : { VersionId: versionId }),
        }),
        limit(),
      );
      return Body === undefined ? null : Buffer.from(await Body.transformToByteArray());
    } catch (error) {
      if (answered(error, 404)) return null;
      throw error;
    }
  }

  private async put(name: string, content: Buffer, contentType: string): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: this.keyOf(name),
          Body: content,
          ContentType: contentType,
          IfNoneMatch: '*',
          // The store refuses what did not arrive whole.
          ChecksumAlgorithm: 'SHA256',
        }),
        limit(),
      );
    } catch (error) {
      // Never taken for having arrived: every copy is encrypted afresh, so nothing
      // that this host sent before can have its name.
      if (answered(error, 412)) {
        throw new BackupRefusedError('The store has something of that name already.');
      }
      throw error;
    }
  }
}
