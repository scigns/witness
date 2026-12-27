/**
 * Where the security journal is sent, outside the host it is about
 * (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 * Required outside development: without it nobody could tell a restored or
 * stale database from the current one. Commands that recover a database read
 * the same settings, and one more pair of credentials that the running service
 * must never be given.
 *
 * Whoever looks after the archive has settings of their own, without the
 * service's signing key, and with one that nobody else has: it signs the
 * checkpoints without which nothing is recovered.
 */

import { createPrivateKey, createPublicKey } from 'node:crypto';

export interface ArchiveCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export type ArchiveTarget =
  | {
      readonly kind: 's3';
      /** Empty for AWS itself, which the region then decides. */
      readonly endpoint: string;
      readonly region: string;
      readonly bucket: string;
      readonly forcePathStyle: boolean;
      /** May add a segment and read one. Must not be able to delete or list. */
      readonly credentials: ArchiveCredentials;
    }
  | { readonly kind: 'directory'; readonly path: string };

export interface SecurityArchiveConfig {
  /** Which installation this is. In every segment, and in the database itself. */
  readonly environment: string;
  /** Ed25519, PKCS #8 DER in base64. */
  readonly signingKey: string;
  /** Ed25519, SPKI DER in base64. The signing key's own, and any it replaced. */
  readonly trustedKeys: readonly string[];
  /** The same, of whoever looks after the archive. Never one of the service's own. */
  readonly checkpointKeys: readonly string[];
  /** Nothing is served once the archive has not been heard from for this long. */
  readonly maxLagMinutes: number;
  readonly target: ArchiveTarget;
}

/** For whoever looks after the archive, on a machine of their own. */
export interface ArchiveInspectionConfig {
  readonly environment: string;
  readonly trustedKeys: readonly string[];
  /** Ed25519, PKCS #8 DER in base64. Null to look without vouching for anything. */
  readonly checkpointSigningKey: string | null;
  readonly checkpointKeys: readonly string[];
  readonly target: ArchiveTarget;
}

export type Env = Readonly<Record<string, string | undefined>>;

export const REHEARSAL = /^rehearsal-/u;

function publicKeyOf(signingKey: string): string {
  const key = createPrivateKey({
    key: Buffer.from(signingKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
}

function isEd25519(key: string): boolean {
  try {
    const from = { key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' } as const;
    return createPublicKey(from).asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

/** By whole labels of the name, a final dot and the names in China included. */
export function isAtAws(host: string): boolean {
  const name = `.${host.toLowerCase().replace(/\.$/u, '')}`;
  return ['.amazonaws.com', '.amazonaws.com.cn', '.api.aws'].some((end) => name.endsWith(end));
}

/** Every problem at once, and never a value: some of these are secrets. */
export class Settings {
  readonly problems: string[] = [];
  constructor(private readonly env: Env) {}

  readonly value = (name: string): string => (this.env[name] ?? '').trim();

  required(name: string, why: string): string {
    const found = this.value(name);
    if (found === '') this.problems.push(`${name} must be set outside development: ${why}.`);
    return found;
  }

  environment(): string {
    const environment = this.required('WITNESS_ENVIRONMENT_ID', 'it names this installation');
    if (environment !== '' && !/^[a-z0-9][a-z0-9-]{2,63}$/u.test(environment)) {
      this.problems.push(
        'WITNESS_ENVIRONMENT_ID may only have lower-case letters, digits and hyphens, 3 to 64 of them.',
      );
    }
    return environment;
  }

  /** The public key that goes with it, or an empty text. */
  ownKey(name: string, signingKey: string): string {
    if (signingKey === '') return '';
    let own = '';
    try {
      own = publicKeyOf(signingKey);
    } catch {
      own = '';
    }
    if (!isEd25519(own)) this.problems.push(`${name} is not an Ed25519 private key.`);
    return own;
  }

  publicKeys(name: string): string[] {
    const keys = this.value(name)
      .split(',')
      .map((key) => key.trim())
      .filter((key) => key !== '');
    if (!keys.every(isEd25519)) {
      this.problems.push(`${name} has something that is not a public key.`);
    }
    return keys;
  }

  /** `credentials` is how the two that go with this use are named. */
  target(environment: string, profile: string, credentials: string): ArchiveTarget {
    const { problems, value } = this;
    const kind = value('WITNESS_SECURITY_ARCHIVE_KIND') || 's3';
    if (kind === 'directory') {
      // It is on the host it should survive, so it is only for trying things out.
      if (!REHEARSAL.test(environment)) {
        problems.push(
          'WITNESS_SECURITY_ARCHIVE_KIND=directory is only for an environment named rehearsal-…: ' +
            'a folder is lost with the host.',
        );
      }
      const why = 'the directory archive needs a folder';
      return { kind, path: this.required('WITNESS_SECURITY_ARCHIVE_DIRECTORY', why) };
    }
    if (kind !== 's3') {
      problems.push('WITNESS_SECURITY_ARCHIVE_KIND must be s3 or directory.');
      return { kind: 'directory', path: '' };
    }
    const why = 'the security archive cannot be reached without it';
    const endpoint = value('WITNESS_SECURITY_ARCHIVE_ENDPOINT');
    const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
    const host = url?.hostname ?? '';
    if (profile === 'sovereign' && (endpoint === '' || isAtAws(host))) {
      problems.push(
        'WITNESS_DEPLOYMENT_PROFILE=sovereign, but the security archive is at AWS. Set ' +
          'WITNESS_SECURITY_ARCHIVE_ENDPOINT to an S3-compatible store inside your boundary, or ' +
          'choose the `hybrid` profile deliberately (ADR-0009).',
      );
    }
    if (endpoint !== '' && host === '') {
      problems.push('WITNESS_SECURITY_ARCHIVE_ENDPOINT is not a URL.');
    } else if (url !== null && url.protocol !== 'https:' && !REHEARSAL.test(environment)) {
      problems.push('WITNESS_SECURITY_ARCHIVE_ENDPOINT must use https.');
    }
    const bucket = this.required('WITNESS_SECURITY_ARCHIVE_BUCKET', why);
    const production = [value('S3_BUCKET_MEDIA'), value('S3_BUCKET_DOCUMENTS')];
    if (bucket !== '' && production.includes(bucket)) {
      problems.push(
        'WITNESS_SECURITY_ARCHIVE_BUCKET is a bucket of this service. It must be one of its own.',
      );
    }
    return {
      kind,
      endpoint,
      region: this.required('WITNESS_SECURITY_ARCHIVE_REGION', why),
      bucket,
      forcePathStyle: value('WITNESS_SECURITY_ARCHIVE_FORCE_PATH_STYLE') === 'true',
      credentials: {
        accessKeyId: this.required(`${credentials}_ACCESS_KEY_ID`, why),
        secretAccessKey: this.required(`${credentials}_SECRET_ACCESS_KEY`, why),
      },
    };
  }
}

export function readSecurityArchive(
  env: Env,
  profile: string,
): { readonly config: SecurityArchiveConfig | null; readonly problems: readonly string[] } {
  const settings = new Settings(env);
  const { problems, value } = settings;
  const environment = settings.environment();
  const signingKey = settings.required(
    'WITNESS_SECURITY_ARCHIVE_SIGNING_KEY',
    'what is sent to the security archive has to be signed',
  );
  const own = settings.ownKey('WITNESS_SECURITY_ARCHIVE_SIGNING_KEY', signingKey);
  const trustedKeys = [
    ...new Set([own, ...settings.publicKeys('WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS')]),
  ];
  settings.required(
    'WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS',
    'nothing can be recovered without a checkpoint signed by whoever looks after the archive',
  );
  const checkpointKeys = settings.publicKeys('WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS');
  if (checkpointKeys.some((key) => trustedKeys.includes(key))) {
    problems.push(
      'WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS has a key of the service itself. A checkpoint ' +
        'is worth something only if the service could not have signed it.',
    );
  }
  for (const name of [
    'WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY',
    'WITNESS_SECURITY_ARCHIVE_INSPECTOR_ACCESS_KEY_ID',
    'WITNESS_SECURITY_ARCHIVE_INSPECTOR_SECRET_ACCESS_KEY',
  ]) {
    if (value(name) !== '') {
      problems.push(
        `${name} is set here. It belongs to whoever looks after the archive, and nowhere that ` +
          'Witness runs or is recovered.',
      );
    }
  }

  const minutes = value('WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES') || '15';
  const maxLagMinutes = Number(minutes);
  // Less only where nobody relies on it, and somebody waits for it.
  const least = REHEARSAL.test(environment) ? 1 : 2;
  if (!Number.isInteger(maxLagMinutes) || maxLagMinutes < least || maxLagMinutes > 60) {
    problems.push(`WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES must be from ${least} to 60.`);
  }
  const target = settings.target(environment, profile, 'WITNESS_SECURITY_ARCHIVE');

  if (problems.length > 0) return { config: null, problems };
  return {
    config: { environment, signingKey, trustedKeys, checkpointKeys, maxLagMinutes, target },
    problems,
  };
}

/** What the archive's own keeper needs, and nothing of the service's. */
export function readArchiveInspection(
  env: Env,
  profile: string,
): { readonly config: ArchiveInspectionConfig | null; readonly problems: readonly string[] } {
  const settings = new Settings(env);
  const { problems, value } = settings;
  const environment = settings.environment();
  settings.required(
    'WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS',
    'it has the public keys that the service signs with',
  );
  const trustedKeys = settings.publicKeys('WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS');
  const signingKey = value('WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY');
  const own = settings.ownKey('WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY', signingKey);
  const checkpointKeys = [
    ...new Set([
      ...(own === '' ? [] : [own]),
      ...settings.publicKeys('WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS'),
    ]),
  ];
  if (checkpointKeys.some((key) => trustedKeys.includes(key))) {
    problems.push('The key for checkpoints must not be one that the service signs with.');
  }
  for (const name of [
    'WITNESS_SECURITY_ARCHIVE_SIGNING_KEY',
    'WITNESS_SECURITY_ARCHIVE_SECRET_ACCESS_KEY',
  ]) {
    if (value(name) !== '') {
      problems.push(`${name} is set here. It belongs to the service, and nobody else needs it.`);
    }
  }
  const target = settings.target(environment, profile, 'WITNESS_SECURITY_ARCHIVE_INSPECTOR');
  if (problems.length > 0) return { config: null, problems };
  return {
    config: {
      environment,
      trustedKeys,
      checkpointSigningKey: signingKey === '' ? null : signingKey,
      checkpointKeys,
      target,
    },
    problems,
  };
}

/** What it takes to tell what the archive has on record. Nothing here can add to it. */
export interface ArchiveRecordsConfig {
  readonly environment: string;
  readonly trustedKeys: readonly string[];
  readonly checkpointKeys: readonly string[];
  readonly target: ArchiveTarget;
}

/** For whoever recovers, before there is a database. With the credentials for a recovery only. */
export function readArchiveRecords(
  env: Env,
  profile: string,
): { readonly config: ArchiveRecordsConfig | null; readonly problems: readonly string[] } {
  const settings = new Settings(env);
  const { problems, value } = settings;
  const environment = settings.environment();
  const own = settings.ownKey(
    'WITNESS_SECURITY_ARCHIVE_SIGNING_KEY',
    value('WITNESS_SECURITY_ARCHIVE_SIGNING_KEY'),
  );
  const trustedKeys = [
    ...new Set([
      ...(own === '' ? [] : [own]),
      ...settings.publicKeys('WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS'),
    ]),
  ];
  if (trustedKeys.length === 0) {
    problems.push(
      'WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS must have the public keys that the service signs with.',
    );
  }
  settings.required(
    'WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS',
    'without a checkpoint nobody vouches for what the archive says',
  );
  const checkpointKeys = settings.publicKeys('WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS');
  if (checkpointKeys.some((key) => trustedKeys.includes(key))) {
    problems.push(
      'WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS has a key of the service itself. A checkpoint ' +
        'is worth something only if the service could not have signed it.',
    );
  }
  const target = settings.target(environment, profile, 'WITNESS_SECURITY_ARCHIVE_RECOVERY');
  return {
    config: problems.length > 0 ? null : { environment, trustedKeys, checkpointKeys, target },
    problems,
  };
}

/** Those that may read and list everything. Only for a recovery, and only while it lasts. */
export function recoveryCredentials(env: Env): ArchiveCredentials | null {
  const accessKeyId = (env['WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID'] ?? '').trim();
  const secretAccessKey = (env['WITNESS_SECURITY_ARCHIVE_RECOVERY_SECRET_ACCESS_KEY'] ?? '').trim();
  return accessKeyId === '' || secretAccessKey === '' ? null : { accessKeyId, secretAccessKey };
}
