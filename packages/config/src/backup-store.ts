/**
 * Where encrypted backups go, off the host they are from
 * (docs/operations/BACKUP_LIFECYCLE.md).
 *
 * A bucket for each period, because a store has one default retention for each
 * bucket. How long that is, is only ever decided there: this software neither
 * sets a period nor has the right to. The running service has none of these
 * credentials. The commands that send a backup may only add one, and whoever
 * checks or fetches them has another pair.
 */

import {
  isAtAws,
  REHEARSAL,
  Settings,
  type ArchiveCredentials,
  type Env,
} from './security-archive.js';

export const BACKUP_PERIODS = ['daily', 'weekly', 'monthly'] as const;
export type BackupPeriod = (typeof BACKUP_PERIODS)[number];

export interface BackupStoreConfig {
  /** Which installation the backups are of. Every name begins with it. */
  readonly environment: string;
  /** Empty for AWS itself, which the region then decides. */
  readonly endpoint: string;
  readonly region: string;
  readonly forcePathStyle: boolean;
  readonly buckets: Readonly<Record<BackupPeriod, string>>;
  readonly credentials: ArchiveCredentials;
}

/** `writer` may only add. `reader` may only list and read, and is never on the production host. */
export type BackupStoreUse = 'writer' | 'reader';

const PREFIX = {
  writer: 'WITNESS_BACKUP_STORE',
  reader: 'WITNESS_BACKUP_STORE_READER',
} as const;

export function hasBackupCredentials(env: Env): boolean {
  return Object.values(PREFIX).some((prefix) =>
    [`${prefix}_ACCESS_KEY_ID`, `${prefix}_SECRET_ACCESS_KEY`].some(
      (name) => (env[name] ?? '').trim() !== '',
    ),
  );
}

export function readBackupStore(
  env: Env,
  profile: string,
  use: BackupStoreUse,
): { readonly config: BackupStoreConfig | null; readonly problems: readonly string[] } {
  const settings = new Settings(env);
  const { problems, value } = settings;
  const why = 'a backup that stays on the host is lost with it';
  const environment = settings.environment();
  const endpoint = value('WITNESS_BACKUP_STORE_ENDPOINT');
  const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
  if (profile === 'sovereign' && (endpoint === '' || isAtAws(url?.hostname ?? ''))) {
    problems.push(
      'WITNESS_DEPLOYMENT_PROFILE=sovereign, but backups would go to AWS. Set ' +
        'WITNESS_BACKUP_STORE_ENDPOINT to an S3-compatible store inside your boundary, or choose ' +
        'the `hybrid` profile deliberately (ADR-0009).',
    );
  }
  if (endpoint !== '' && (url?.hostname ?? '') === '') {
    problems.push('WITNESS_BACKUP_STORE_ENDPOINT is not a URL.');
  } else if (url !== null && url.protocol !== 'https:' && !REHEARSAL.test(environment)) {
    problems.push('WITNESS_BACKUP_STORE_ENDPOINT must use https.');
  }
  const bucket = settings.required('WITNESS_BACKUP_STORE_BUCKET', why);
  const buckets = {
    daily: `${bucket}-daily`,
    weekly: `${bucket}-weekly`,
    monthly: `${bucket}-monthly`,
  };
  const others = ['WITNESS_SECURITY_ARCHIVE_BUCKET', 'S3_BUCKET_MEDIA', 'S3_BUCKET_DOCUMENTS'].map(
    value,
  );
  if (Object.values(buckets).some((name) => others.includes(name))) {
    problems.push('WITNESS_BACKUP_STORE_BUCKET leads to a bucket that something else uses.');
  }
  const accessKeyId = settings.required(`${PREFIX[use]}_ACCESS_KEY_ID`, why);
  if (
    accessKeyId !== '' &&
    [value('WITNESS_SECURITY_ARCHIVE_ACCESS_KEY_ID'), value('S3_ACCESS_KEY_ID')].includes(
      accessKeyId,
    )
  ) {
    problems.push(
      `${PREFIX[use]}_ACCESS_KEY_ID is also used for something else. Whoever has that one pair ` +
        'could then reach both.',
    );
  }
  const config: BackupStoreConfig = {
    environment,
    endpoint,
    region: settings.required('WITNESS_BACKUP_STORE_REGION', why),
    forcePathStyle: value('WITNESS_BACKUP_STORE_FORCE_PATH_STYLE') === 'true',
    buckets,
    credentials: {
      accessKeyId,
      secretAccessKey: settings.required(`${PREFIX[use]}_SECRET_ACCESS_KEY`, why),
    },
  };
  return { config: problems.length > 0 ? null : config, problems };
}
