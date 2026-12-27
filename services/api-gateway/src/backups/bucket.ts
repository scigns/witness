/**
 * What there is to ask of any bucket that has backups in it, of a database or
 * of a file.
 */

import {
  GetBucketLifecycleConfigurationCommand,
  ListObjectVersionsCommand,
  type ListObjectVersionsCommandOutput,
  type S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';

const TIMEOUT_MS = 60_000;
const limit = () => ({ abortSignal: AbortSignal.timeout(TIMEOUT_MS) });

export const answered = (error: unknown, status: number) =>
  error instanceof S3ServiceException && error.$metadata.httpStatusCode === status;

/** Said to whoever runs the command. It holds nothing but names, times and sizes. */
export class BackupRefusedError extends Error {}

export interface StoredObjectVersion {
  /** Without the prefix that was asked for. */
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

export async function listStored(
  client: S3Client,
  bucket: string,
  prefix: string,
): Promise<StoredObjectVersion[]> {
  const found = new Map<string, { id: string | undefined; at: Date; bytes: number }[]>();
  const deleted = new Map<string, Date>();
  let from: { KeyMarker?: string; VersionIdMarker?: string } | null = {};
  while (from !== null) {
    const page: ListObjectVersionsCommandOutput = await client.send(
      new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, ...from }),
      limit(),
    );
    for (const { Key, VersionId, LastModified, Size } of page.Versions ?? []) {
      if (Key === undefined || LastModified === undefined) {
        throw new BackupRefusedError('The store’s list cannot be read.');
      }
      const versions = found.get(Key) ?? [];
      versions.push({ id: VersionId, at: LastModified, bytes: Size ?? 0 });
      found.set(Key, versions);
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
  return [...found].map(([key, versions]) => {
    // The list has the newest of a name first, also where two have the same second.
    const original = versions.at(-1)!;
    return {
      ...{ name: key.slice(prefix.length), versionId: original.id, storedAt: original.at },
      ...{ bytes: original.bytes, versions: versions.length },
      deletedAt: deleted.get(key) ?? null,
    };
  });
}

export interface Expiry {
  /** From when it was stored until it is really gone. Null when nothing ends it. */
  readonly days: number | null;
}

/** What the bucket itself does with a backup whose time is over. */
export async function expiryOf(client: S3Client, bucket: string): Promise<Expiry> {
  try {
    const { Rules } = await client.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }),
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
        Expiration?.Days === undefined || NoncurrentVersionExpiration?.NoncurrentDays === undefined
          ? []
          : [Expiration.Days + NoncurrentVersionExpiration.NoncurrentDays],
      );
    return { days: days.length === 0 ? null : Math.min(...days) };
  } catch (error) {
    if (answered(error, 404)) return { days: null };
    throw error;
  }
}
