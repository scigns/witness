/**
 * Where encrypted backups go, off the host they are from
 * (docs/operations/BACKUP_LIFECYCLE.md).
 *
 * A bucket for each period, because a store has one default retention for each
 * bucket. How long that is, is only ever decided there: this software neither
 * sets a period nor has the right to. The running service has none of these
 * credentials. The commands that send a backup may only add one, and see the
 * receipts of whoever verified it. Whoever fetches them has another pair, and so
 * has whoever verifies them, with a key that nobody else has: a receipt is worth
 * something only if production could not have written it.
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

/**
 * `writer` may only add, and see receipts. `reader` may only list and read.
 * `verifier` may also add receipts. The last two are never on the production host.
 */
export type BackupStoreUse = 'writer' | 'reader' | 'verifier';

const PREFIX = {
  writer: 'WITNESS_BACKUP_STORE',
  reader: 'WITNESS_BACKUP_STORE_READER',
  verifier: 'WITNESS_BACKUP_STORE_VERIFIER',
} as const;
const VERIFIER_KEY = 'WITNESS_BACKUP_VERIFIER_SIGNING_KEY';
const VERIFIER_KEYS = 'WITNESS_BACKUP_VERIFIER_KEYS';

export function hasBackupCredentials(env: Env): boolean {
  return [
    VERIFIER_KEY,
    ...Object.values(PREFIX).flatMap((prefix) => [
      `${prefix}_ACCESS_KEY_ID`,
      `${prefix}_SECRET_ACCESS_KEY`,
    ]),
  ].some((name) => (env[name] ?? '').trim() !== '');
}

/** The public keys that receipts are believed by, for whoever has no other proof. */
export function readReceiptKeys(env: Env): {
  readonly keys: readonly string[];
  readonly problems: readonly string[];
} {
  const settings = new Settings(env);
  const { problems, value } = settings;
  settings.required(VERIFIER_KEYS, 'without it no backup counts as verified by anybody');
  const keys = settings.publicKeys(VERIFIER_KEYS);
  const own = value('WITNESS_SECURITY_ARCHIVE_SIGNING_KEY');
  if (own !== '' && keys.includes(settings.ownKey('WITNESS_SECURITY_ARCHIVE_SIGNING_KEY', own))) {
    problems.push(`${VERIFIER_KEYS} has a key of the service itself, which proves nothing.`);
  }
  if (value(VERIFIER_KEY) !== '') {
    problems.push(
      `${VERIFIER_KEY} is set here. It belongs to whoever verifies the backups, on another machine.`,
    );
  }
  return { keys: problems.length > 0 ? [] : keys, problems };
}

/** What receipts are signed with, and those that are believed: its own, and any it replaced. */
export function readReceiptSigning(env: Env): {
  readonly config: { readonly signingKey: string; readonly keys: readonly string[] } | null;
  readonly problems: readonly string[];
} {
  const settings = new Settings(env);
  const { problems } = settings;
  const signingKey = settings.required(VERIFIER_KEY, 'a receipt has to be signed');
  const own = settings.ownKey(VERIFIER_KEY, signingKey);
  const keys = [...new Set([own, ...settings.publicKeys(VERIFIER_KEYS)])];
  return { config: problems.length > 0 ? null : { signingKey, keys }, problems };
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
