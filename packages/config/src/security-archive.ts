/**
 * Where the security journal is sent, outside the host it is about
 * (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 * Required outside development: without it nobody could tell a restored or
 * stale database from the current one. Commands that recover a database read
 * the same settings, and one more pair of credentials that the running service
 * must never be given.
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
  /** Nothing is served once the archive has not been heard from for this long. */
  readonly maxLagMinutes: number;
  readonly target: ArchiveTarget;
}

type Env = Readonly<Record<string, string | undefined>>;

const REHEARSAL = /^rehearsal-/u;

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

/** Every problem at once, and never a value: some of these are secrets. */
export function readSecurityArchive(
  env: Env,
  profile: string,
): { readonly config: SecurityArchiveConfig | null; readonly problems: readonly string[] } {
  const value = (name: string) => (env[name] ?? '').trim();
  const problems: string[] = [];
  const required = (name: string, why: string): string => {
    const found = value(name);
    if (found === '') problems.push(`${name} must be set outside development: ${why}.`);
    return found;
  };

  const environment = required('WITNESS_ENVIRONMENT_ID', 'it names this installation');
  if (environment !== '' && !/^[a-z0-9][a-z0-9-]{2,63}$/u.test(environment)) {
    problems.push(
      'WITNESS_ENVIRONMENT_ID may only have lower-case letters, digits and hyphens, 3 to 64 of them.',
    );
  }

  const signingKey = required(
    'WITNESS_SECURITY_ARCHIVE_SIGNING_KEY',
    'what is sent to the security archive has to be signed',
  );
  let own = '';
  if (signingKey !== '') {
    try {
      own = publicKeyOf(signingKey);
    } catch {
      own = '';
    }
    if (!isEd25519(own)) {
      problems.push('WITNESS_SECURITY_ARCHIVE_SIGNING_KEY is not an Ed25519 private key.');
    }
  }
  const trustedKeys = value('WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS')
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key !== '');
  if (!trustedKeys.every(isEd25519)) {
    problems.push('WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS has something that is not a public key.');
  }

  const minutes = value('WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES') || '15';
  const maxLagMinutes = Number(minutes);
  if (!Number.isInteger(maxLagMinutes) || maxLagMinutes < 2 || maxLagMinutes > 60) {
    problems.push('WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES must be from 2 to 60.');
  }

  const kind = value('WITNESS_SECURITY_ARCHIVE_KIND') || 's3';
  let target: ArchiveTarget = { kind: 'directory', path: '' };
  if (kind === 'directory') {
    // It is on the host it should survive, so it is only for trying things out.
    if (!REHEARSAL.test(environment)) {
      problems.push(
        'WITNESS_SECURITY_ARCHIVE_KIND=directory is only for an environment named rehearsal-…: ' +
          'a folder is lost with the host.',
      );
    }
    const why = 'the directory archive needs a folder';
    target = { kind, path: required('WITNESS_SECURITY_ARCHIVE_DIRECTORY', why) };
  } else if (kind === 's3') {
    const why = 'the security archive cannot be reached without it';
    const endpoint = value('WITNESS_SECURITY_ARCHIVE_ENDPOINT');
    if (profile === 'sovereign' && (endpoint === '' || /amazonaws\.com/iu.test(endpoint))) {
      problems.push(
        'WITNESS_DEPLOYMENT_PROFILE=sovereign, but the security archive is at AWS. Set ' +
          'WITNESS_SECURITY_ARCHIVE_ENDPOINT to an S3-compatible store inside your boundary, or ' +
          'choose the `hybrid` profile deliberately (ADR-0009).',
      );
    }
    if (endpoint !== '' && !/^https:\/\//iu.test(endpoint) && !REHEARSAL.test(environment)) {
      problems.push('WITNESS_SECURITY_ARCHIVE_ENDPOINT must use https.');
    }
    target = {
      kind,
      endpoint,
      region: required('WITNESS_SECURITY_ARCHIVE_REGION', why),
      bucket: required('WITNESS_SECURITY_ARCHIVE_BUCKET', why),
      forcePathStyle: value('WITNESS_SECURITY_ARCHIVE_FORCE_PATH_STYLE') === 'true',
      credentials: {
        accessKeyId: required('WITNESS_SECURITY_ARCHIVE_ACCESS_KEY_ID', why),
        secretAccessKey: required('WITNESS_SECURITY_ARCHIVE_SECRET_ACCESS_KEY', why),
      },
    };
    const production = [value('S3_BUCKET_MEDIA'), value('S3_BUCKET_DOCUMENTS')];
    if (target.bucket !== '' && production.includes(target.bucket)) {
      problems.push(
        'WITNESS_SECURITY_ARCHIVE_BUCKET is a bucket of this service. It must be one of its own.',
      );
    }
  } else {
    problems.push('WITNESS_SECURITY_ARCHIVE_KIND must be s3 or directory.');
  }

  if (problems.length > 0) return { config: null, problems };
  return {
    config: {
      environment,
      signingKey,
      trustedKeys: [...new Set([own, ...trustedKeys])],
      maxLagMinutes,
      target,
    },
    problems,
  };
}

/** Those that may read and list everything. Only for a recovery, and only while it lasts. */
export function recoveryCredentials(env: Env): ArchiveCredentials | null {
  const accessKeyId = (env['WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID'] ?? '').trim();
  const secretAccessKey = (env['WITNESS_SECURITY_ARCHIVE_RECOVERY_SECRET_ACCESS_KEY'] ?? '').trim();
  return accessKeyId === '' || secretAccessKey === '' ? null : { accessKeyId, secretAccessKey };
}
