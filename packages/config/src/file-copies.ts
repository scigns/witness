/**
 * Where stored files are, and where their encrypted copies go
 * (docs/operations/STORED_FILE_RECOVERY.md).
 *
 * Only for the commands that copy, check or bring back files. The copies have a
 * bucket of their own beside those of the databases, in the same store and with
 * the same three pairs of credentials: how long it keeps one is another period.
 */

import { readBackupStore, type BackupStoreConfig, type BackupStoreUse } from './backup-store.js';
import { Settings, type Env } from './security-archive.js';

export interface FileStoreConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucketMedia: string;
  readonly bucketDocuments: string;
  readonly forcePathStyle: boolean;
  readonly serverSideEncryption: string;
}

/** Null where files are kept in the database, as they are in the `sovereign` profile. */
export function readFileStore(env: Env, profile: string): FileStoreConfig | null {
  const { value } = new Settings(env);
  const on = (name: string) => ['true', '1'].includes(value(name));
  // As in loadConfig: where the service does not use it, neither does this.
  const configured = ['S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'].some(
    (name) => value(name) !== '',
  );
  if (profile === 'sovereign' || !configured || !on('ALLOW_OBJECT_STORAGE_EGRESS')) return null;
  return {
    endpoint: value('S3_ENDPOINT'),
    region: value('S3_REGION') || 'auto',
    accessKeyId: value('S3_ACCESS_KEY_ID'),
    secretAccessKey: value('S3_SECRET_ACCESS_KEY'),
    bucketMedia: value('S3_BUCKET_MEDIA'),
    bucketDocuments: value('S3_BUCKET_DOCUMENTS'),
    forcePathStyle: on('S3_FORCE_PATH_STYLE'),
    serverSideEncryption: value('S3_SERVER_SIDE_ENCRYPTION'),
  };
}

export type FileCopyStoreConfig = Omit<BackupStoreConfig, 'buckets'> & { readonly bucket: string };

export function readFileCopyStore(
  env: Env,
  profile: string,
  use: BackupStoreUse,
): { readonly config: FileCopyStoreConfig | null; readonly problems: readonly string[] } {
  const { config: store, problems } = readBackupStore(env, profile, use);
  if (store === null) return { config: null, problems };
  const { value } = new Settings(env);
  const bucket = `${value('WITNESS_BACKUP_STORE_BUCKET')}-files`;
  if (
    ['WITNESS_SECURITY_ARCHIVE_BUCKET', 'S3_BUCKET_MEDIA', 'S3_BUCKET_DOCUMENTS']
      .map(value)
      .includes(bucket)
  ) {
    return {
      config: null,
      problems: ['WITNESS_BACKUP_STORE_BUCKET leads to a bucket that something else uses.'],
    };
  }
  const { environment, endpoint, region, forcePathStyle, credentials } = store;
  return {
    config: { environment, endpoint, region, forcePathStyle, credentials, bucket },
    problems,
  };
}

/** After how many days a file is copied again, so that no copy ends while it is needed. */
export function fileRecopyDays(env: Env): number | null {
  const days = Number(new Settings(env).value('WITNESS_FILE_RECOPY_DAYS') || '365');
  return Number.isInteger(days) && days >= 30 && days <= 3650 ? days : null;
}

export interface FileVerification {
  /** Within how many days each stored file is read to its end and compared again. */
  readonly days: number;
  /** How much of that is read in one night, at the most. */
  readonly limitBytes: number;
}

/** Null when either is not a number that makes sense. */
export function fileVerification(env: Env): FileVerification | null {
  const { value } = new Settings(env);
  const days = Number(value('WITNESS_FILE_VERIFY_DAYS') || '30');
  const megabytes = Number(value('WITNESS_FILE_VERIFY_LIMIT_MB') || '10240');
  const fits = (n: number, most: number) => Number.isInteger(n) && n >= 1 && n <= most;
  return fits(days, 180) && fits(megabytes, 10_485_760)
    ? { days, limitBytes: megabytes * 1024 * 1024 }
    : null;
}
