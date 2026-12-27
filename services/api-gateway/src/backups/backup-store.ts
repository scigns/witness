/**
 * Encrypted backups in S3 buckets of their own, one for each period they are
 * kept, or in a store that speaks S3 and has versioning, Object Lock and
 * conditional writes. Retention is each bucket's default and is not set here.
 * There is nothing here to delete or replace one with.
 */

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetBucketLifecycleConfigurationCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  type ListObjectVersionsCommandOutput,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';

import type { BackupPeriod, BackupStoreConfig } from '@witness/config';

import { S3Archive } from '../security-journal/s3-archive.js';
import { looksEncrypted, parseBackupName, type BackupName } from './backup-name.js';

const MIB = 1024 * 1024;
/** S3 takes at most 10,000 parts, so this is enough for 600 GB. */
const PART_BYTES = 64 * MIB;
/** For one part, on a slow line. */
const TIMEOUT_MS = 15 * 60_000;
const limit = () => ({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
const answered = (error: unknown, status: number) =>
  error instanceof S3ServiceException && error.$metadata.httpStatusCode === status;

/** Said to whoever runs the command. It holds nothing but names, times and sizes. */
export class BackupRefusedError extends Error {}

export interface StoredBackup extends BackupName {
  /** Without the environment. */
  readonly name: string;
  /** The first of that name, which nobody could replace. */
  readonly versionId: string | undefined;
  readonly storedAt: Date;
  readonly bytes: number;
  /** More than one means that somebody wrote over it. */
  readonly versions: number;
  /** When it was marked as deleted. It is still there, and can still be fetched. */
  readonly deletedAt: Date | null;
}

export interface Expiry {
  /** From when it was stored until it is really gone. Null when nothing ends it. */
  readonly days: number | null;
}

export class BackupStore {
  private readonly client: S3Client;

  constructor(
    private readonly config: BackupStoreConfig,
    private readonly partBytes = PART_BYTES,
  ) {
    this.client = new S3Client({
      ...(config.endpoint === '' ? {} : { endpoint: config.endpoint }),
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: { ...config.credentials },
    });
  }

  /**
   * Keeps exactly the file its name speaks of, or nothing. `exists` when there is
   * something of that name already. That may be this one, sent before, or not:
   * whoever put it there chose the name. Only a receipt says (`receipt.ts`).
   */
  async store(
    period: BackupPeriod,
    name: string,
    content: AsyncIterable<Uint8Array>,
  ): Promise<'stored' | 'exists'> {
    const expected = parseBackupName(name);
    if (expected === null) throw new BackupRefusedError('That is not the name of a backup.');
    const target = { Bucket: this.config.buckets[period], Key: this.keyOf(name) };
    const hash = createHash('sha256');
    const requireWhole = () => {
      if (hash.digest('hex') !== expected.sha256) {
        throw new BackupRefusedError('The file is not the one that its name speaks of.');
      }
    };
    const parts = this.partsOf(content, hash);
    const first = await parts.next();
    if (first.done === true) throw new BackupRefusedError('The backup is empty.');
    if (!looksEncrypted(first.value)) {
      throw new BackupRefusedError('This is not an encrypted backup, so it goes nowhere.');
    }
    const second = await parts.next();
    // The store decides, in one step, that there is none of this name.
    const once = { IfNoneMatch: '*' } as const;
    try {
      if (second.done === true) {
        requireWhole();
        await this.client.send(
          new PutObjectCommand({
            ...target,
            ...once,
            Body: first.value,
            ContentType: 'application/pkcs7-mime',
            ChecksumAlgorithm: 'SHA256',
          }),
          limit(),
        );
        return 'stored';
      }
      const { UploadId } = await this.client.send(
        new CreateMultipartUploadCommand({
          ...target,
          ContentType: 'application/pkcs7-mime',
          ChecksumAlgorithm: 'SHA256',
        }),
        limit(),
      );
      try {
        const sent: { PartNumber: number; ETag?: string; ChecksumSHA256?: string }[] = [];
        const send = async (Body: Uint8Array) => {
          const PartNumber = sent.length + 1;
          const { ETag, ChecksumSHA256 } = await this.client.send(
            new UploadPartCommand({
              ...target,
              ...{ UploadId, PartNumber, Body, ChecksumAlgorithm: 'SHA256' },
            }),
            limit(),
          );
          sent.push({
            PartNumber,
            ...(ETag === undefined ? {} : { ETag }),
            ...(ChecksumSHA256 === undefined ? {} : { ChecksumSHA256 }),
          });
        };
        await send(first.value);
        await send(second.value);
        for await (const part of parts) await send(part);
        requireWhole();
        await this.client.send(
          new CompleteMultipartUploadCommand({
            ...{ ...target, ...once, UploadId },
            MultipartUpload: { Parts: sent },
          }),
          limit(),
        );
      } catch (error) {
        // What is left of it is never a backup, and the bucket ends it in any case.
        await this.client
          .send(new AbortMultipartUploadCommand({ ...target, UploadId }), limit())
          .catch(() => undefined);
        throw error;
      }
      return 'stored';
    } catch (error) {
      if (answered(error, 412)) return 'exists';
      throw error;
    }
  }

  /** The oldest first. Refuses a bucket with anything else in it. */
  async list(period: BackupPeriod): Promise<StoredBackup[]> {
    const prefix = this.keyOf('');
    const found = new Map<string, { id: string | undefined; at: Date; bytes: number }[]>();
    const deleted = new Map<string, Date>();
    let from: { KeyMarker?: string; VersionIdMarker?: string } | null = {};
    while (from !== null) {
      const page: ListObjectVersionsCommandOutput = await this.client.send(
        new ListObjectVersionsCommand({
          Bucket: this.config.buckets[period],
          Prefix: prefix,
          ...from,
        }),
        limit(),
      );
      for (const { Key, VersionId, LastModified, Size } of page.Versions ?? []) {
        if (Key === undefined || LastModified === undefined) {
          throw new BackupRefusedError('The store’s list cannot be read.');
        }
        found.set(Key, [
          ...(found.get(Key) ?? []),
          { id: VersionId, at: LastModified, bytes: Size ?? 0 },
        ]);
      }
      for (const { Key, LastModified } of page.DeleteMarkers ?? []) {
        if (Key !== undefined && LastModified !== undefined) deleted.set(Key, LastModified);
      }
      if (page.IsTruncated !== true) from = null;
      else if (page.NextKeyMarker === undefined) {
        throw new BackupRefusedError('The store’s list broke off.');
      } else {
        from = {
          KeyMarker: page.NextKeyMarker,
          ...(page.NextVersionIdMarker ? { VersionIdMarker: page.NextVersionIdMarker } : {}),
        };
      }
    }
    return [...found]
      .map(([key, versions]) => {
        const name = key.slice(prefix.length);
        const parsed = parseBackupName(name);
        if (parsed === null) {
          throw new BackupRefusedError(`The ${period} backups have something else among them.`);
        }
        // The list has the newest of a name first, also where two have the same second.
        const original = versions.at(-1)!;
        return {
          ...{ name, ...parsed, versionId: original.id, storedAt: original.at },
          ...{ bytes: original.bytes, versions: versions.length },
          deletedAt: deleted.get(key) ?? null,
        };
      })
      .sort((a, b) => a.takenAt.getTime() - b.takenAt.getTime());
  }

  /** What was stored first under that name. The end of it fails if it is not what the name says. */
  async *read(period: BackupPeriod, backup: StoredBackup): AsyncGenerator<Uint8Array> {
    const { Body } = await this.client.send(
      new GetObjectCommand({
        Bucket: this.config.buckets[period],
        Key: this.keyOf(backup.name),
        ...(backup.versionId === undefined ? {} : { VersionId: backup.versionId }),
      }),
      { abortSignal: AbortSignal.timeout(24 * 60 * 60_000) },
    );
    const hash = createHash('sha256');
    let begun = false;
    for await (const chunk of (Body ?? []) as AsyncIterable<Uint8Array>) {
      if (!begun && !looksEncrypted(chunk)) {
        throw new BackupRefusedError(`${backup.name} is not an encrypted backup.`);
      }
      begun = true;
      hash.update(chunk);
      yield chunk;
    }
    if (hash.digest('hex') !== backup.sha256) {
      throw new BackupRefusedError(`${backup.name} is damaged: it is not what was sent.`);
    }
  }

  /** What was signed about that one, or null where there is nothing. */
  async receipt(period: BackupPeriod, name: string): Promise<string | null> {
    try {
      const { Body } = await this.client.send(
        new GetObjectCommand({
          Bucket: this.config.buckets[period],
          Key: this.receiptOf(name),
        }),
        limit(),
      );
      return (await Body?.transformToString()) ?? null;
    } catch (error) {
      // Who may not list is not told that there is none, only that they may not see it.
      if (answered(error, 404) || answered(error, 403)) return null;
      throw error;
    }
  }

  /** Never over another. `exists` when there is one. */
  async addReceipt(
    period: BackupPeriod,
    name: string,
    content: string,
  ): Promise<'stored' | 'exists'> {
    try {
      await this.client.send(
        new PutObjectCommand({
          ...{ Bucket: this.config.buckets[period], Key: this.receiptOf(name), Body: content },
          ...{ IfNoneMatch: '*', ContentType: 'application/json', ChecksumAlgorithm: 'SHA256' },
        }),
        limit(),
      );
      return 'stored';
    } catch (error) {
      if (answered(error, 412)) return 'exists';
      throw error;
    }
  }

  /** Until when nobody at all can remove it. Null for one that somebody could. */
  async lockedUntil(period: BackupPeriod, backup: StoredBackup): Promise<Date | null> {
    const { ObjectLockMode, ObjectLockRetainUntilDate } = await this.client.send(
      new HeadObjectCommand({
        Bucket: this.config.buckets[period],
        Key: this.keyOf(backup.name),
        ...(backup.versionId === undefined ? {} : { VersionId: backup.versionId }),
      }),
      limit(),
    );
    return ObjectLockMode === 'COMPLIANCE' ? (ObjectLockRetainUntilDate ?? null) : null;
  }

  /** How the bucket falls short of protecting what is in it. */
  async shortcomings(period: BackupPeriod, retentionDays: number): Promise<readonly string[]> {
    const { endpoint, region, forcePathStyle, credentials, buckets } = this.config;
    const bucket = buckets[period];
    return new S3Archive({
      ...{ kind: 's3', endpoint, region, forcePathStyle, credentials, bucket },
    }).shortcomings(retentionDays);
  }

  /** What the bucket itself does with a backup whose time is over. */
  async expiry(period: BackupPeriod): Promise<Expiry> {
    try {
      const { Rules } = await this.client.send(
        new GetBucketLifecycleConfigurationCommand({ Bucket: this.config.buckets[period] }),
        limit(),
      );
      const days = (Rules ?? [])
        .filter(
          ({ Status, Filter, Prefix }) =>
            Status === 'Enabled' &&
            // One for only some of them does not count.
            (Prefix ?? '') === '' &&
            (Filter === undefined || Object.values(Filter).every((only) => (only ?? '') === '')),
        )
        // With versions, the first only hides it, and the second removes it.
        .flatMap(({ Expiration, NoncurrentVersionExpiration }) =>
          Expiration?.Days === undefined ||
          NoncurrentVersionExpiration?.NoncurrentDays === undefined
            ? []
            : [Expiration.Days + NoncurrentVersionExpiration.NoncurrentDays],
        );
      return { days: days.length === 0 ? null : Math.min(...days) };
    } catch (error) {
      if (answered(error, 404)) return { days: null };
      throw error;
    }
  }

  /** No environment can have such a name, so what may add a backup can add none of these. */
  private receiptOf(name: string): string {
    return `_receipts/${this.config.environment}/${name}.json`;
  }

  private keyOf(name: string): string {
    return `${this.config.environment}/${name}`;
  }

  private async *partsOf(
    content: AsyncIterable<Uint8Array>,
    hash: ReturnType<typeof createHash>,
  ): AsyncGenerator<Uint8Array> {
    let waiting: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of content) {
      hash.update(chunk);
      let rest = chunk;
      while (bytes + rest.length >= this.partBytes) {
        const taken = this.partBytes - bytes;
        yield Buffer.concat([...waiting, rest.subarray(0, taken)]);
        rest = rest.subarray(taken);
        [waiting, bytes] = [[], 0];
      }
      if (rest.length > 0) {
        waiting.push(rest);
        bytes += rest.length;
      }
    }
    if (bytes > 0) yield Buffer.concat(waiting);
  }
}
