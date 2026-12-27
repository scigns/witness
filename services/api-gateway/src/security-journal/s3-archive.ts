/**
 * An archive in an S3 bucket of its own, or in a store that speaks S3 and has
 * versioning, Object Lock and conditional writes. Retention is the bucket's
 * default and is not set here, so the service needs no right to decide it.
 */

import {
  GetBucketEncryptionCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  GetObjectLockConfigurationCommand,
  ListObjectVersionsCommand,
  type ListObjectVersionsCommandOutput,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';

import type { ArchiveCredentials, ArchiveTarget } from '@witness/config';

import type { ArchivedItem, ArchiveReader, ArchiveWriter } from './archive.port.js';

const TIMEOUT_MS = 20_000;
const limit = () => ({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
const answered = (error: unknown, status: number) =>
  error instanceof S3ServiceException && error.$metadata.httpStatusCode === status;

export class S3Archive implements ArchiveWriter, ArchiveReader {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(
    target: Extract<ArchiveTarget, { kind: 's3' }>,
    credentials: ArchiveCredentials = target.credentials,
  ) {
    this.bucket = target.bucket;
    this.client = new S3Client({
      ...(target.endpoint === '' ? {} : { endpoint: target.endpoint }),
      region: target.region,
      forcePathStyle: target.forcePathStyle,
      credentials: { ...credentials },
    });
  }

  async create(name: string, content: string): Promise<'created' | 'exists'> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: name,
          Body: content,
          ContentType: 'application/json',
          // The store decides, in one step, that there is none of this name.
          IfNoneMatch: '*',
          // Object Lock needs one, and it stops a damaged upload from being kept.
          ChecksumAlgorithm: 'SHA256',
        }),
        limit(),
      );
      return 'created';
    } catch (error) {
      if (answered(error, 412)) return 'exists';
      throw error;
    }
  }

  async read(name: string): Promise<string | null> {
    return (await this.readLocked(name))?.content ?? null;
  }

  async readLocked(name: string): Promise<{ content: string; lockedUntil: Date | null } | null> {
    try {
      const { Body, ObjectLockMode, ObjectLockRetainUntilDate } = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: name }),
        limit(),
      );
      if (Body === undefined) return null;
      return {
        content: await Body.transformToString('utf-8'),
        // Whoever administers the store can lift any other mode.
        lockedUntil: ObjectLockMode === 'COMPLIANCE' ? (ObjectLockRetainUntilDate ?? null) : null,
      };
    } catch (error) {
      if (answered(error, 404)) return null;
      throw error;
    }
  }

  async list(prefix: string): Promise<ArchivedItem[]> {
    const found = new Map<string, ArchivedItem>();
    let from: { KeyMarker?: string; VersionIdMarker?: string } | null = {};
    while (from !== null) {
      const page: ListObjectVersionsCommandOutput = await this.client.send(
        new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: prefix, ...from }),
        limit(),
      );
      for (const { Key, LastModified } of [
        ...(page.Versions ?? []),
        ...(page.DeleteMarkers ?? []),
      ]) {
        if (Key === undefined) continue;
        if (LastModified === undefined) throw new Error('The archive’s list has no times.');
        const { versions, storedAt } = found.get(Key) ?? { versions: 0, storedAt: LastModified };
        found.set(Key, {
          name: Key,
          versions: versions + 1,
          storedAt: storedAt > LastModified ? storedAt : LastModified,
        });
      }
      if (page.IsTruncated !== true) from = null;
      else if (page.NextKeyMarker === undefined) throw new Error('The archive’s list broke off.');
      else {
        from = {
          KeyMarker: page.NextKeyMarker,
          ...(page.NextVersionIdMarker ? { VersionIdMarker: page.NextVersionIdMarker } : {}),
        };
      }
    }
    return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async shortcomings(minimumRetentionDays: number): Promise<string[]> {
    const Bucket = this.bucket;
    const [versioning, lock, encryption] = await Promise.all([
      this.client.send(new GetBucketVersioningCommand({ Bucket }), limit()),
      this.setting(() =>
        this.client.send(new GetObjectLockConfigurationCommand({ Bucket }), limit()),
      ),
      this.setting(() => this.client.send(new GetBucketEncryptionCommand({ Bucket }), limit())),
    ]);
    const { Mode, Days, Years } =
      lock?.ObjectLockConfiguration?.Rule?.DefaultRetention ?? ({} as Record<string, undefined>);
    const days = Days ?? (Years ?? 0) * 365;
    return [
      ...(versioning.Status === 'Enabled' ? [] : ['Versioning is not on.']),
      ...(lock?.ObjectLockConfiguration?.ObjectLockEnabled === 'Enabled'
        ? []
        : ['Object Lock is not on.']),
      ...(Mode === 'COMPLIANCE' ? [] : ['Default retention is not in compliance mode.']),
      ...(days >= minimumRetentionDays
        ? []
        : [`Default retention is ${days} days, and has to be at least ${minimumRetentionDays}.`]),
      ...((encryption?.ServerSideEncryptionConfiguration?.Rules ?? []).length > 0
        ? []
        : ['Default encryption is not on.']),
    ];
  }

  /** A store answers 404 for a setting nobody has made. */
  private async setting<T>(ask: () => Promise<T>): Promise<T | null> {
    try {
      return await ask();
    } catch (error) {
      if (answered(error, 404)) return null;
      throw error;
    }
  }
}
