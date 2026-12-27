/** One connection, one exit code, and no content in what is printed. */

import { PrismaClient } from '@prisma/client';

import {
  readArchiveInspection,
  readArchiveRecords,
  readSecurityArchive,
  realmOf,
  type ArchiveInspectionConfig,
  type ArchiveRecordsConfig,
  type SecurityArchiveConfig,
} from '@witness/config';

import { DatabaseNotUsableError } from '../infrastructure/database-checks.js';
import type { IdentityConfig } from '../identity-provider/settlement.js';
import { describeFailure } from '../observability/safe-error.js';
import { archiveWriter } from '../security-journal/archive.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { shipAll } from '../security-journal/ship.js';

export async function runOperation(
  operation: (db: PrismaClient, args: readonly string[]) => Promise<boolean>,
): Promise<void> {
  const db = new PrismaClient();
  try {
    if (!(await operation(db, process.argv.slice(2)))) process.exitCode = 1;
  } catch (error) {
    const ours = error instanceof DatabaseNotUsableError || error instanceof EvidenceRefusedError;
    process.stderr.write(`${ours ? error.message : describeFailure(error)}\n`);
    process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

/** The settings the service has, without what a profile of its own would let it leave out. */
export function archiveSettings(): SecurityArchiveConfig {
  const profile = process.env['WITNESS_DEPLOYMENT_PROFILE'] ?? 'sovereign';
  const { config, problems } = readSecurityArchive(process.env, profile);
  if (config === null) throw new EvidenceRefusedError(problems.join('\n'));
  return config;
}

/** Those of whoever looks after the archive. */
export function inspectionSettings(): ArchiveInspectionConfig {
  const profile = process.env['WITNESS_DEPLOYMENT_PROFILE'] ?? 'sovereign';
  const { config, problems } = readArchiveInspection(process.env, profile);
  if (config === null) throw new EvidenceRefusedError(problems.join('\n'));
  return config;
}

/** Those that say what is on record, with the credentials for a recovery. */
export function recordsSettings(): ArchiveRecordsConfig {
  const profile = process.env['WITNESS_DEPLOYMENT_PROFILE'] ?? 'sovereign';
  const { config, problems } = readArchiveRecords(process.env, profile);
  if (config === null) throw new EvidenceRefusedError(problems.join('\n'));
  return config;
}

export function quarantineDays(): number {
  const days = Number(process.env['WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS'] ?? 90);
  if (!Number.isInteger(days) || days < 1) {
    throw new EvidenceRefusedError(
      'WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS is not a number of days.',
    );
  }
  return days;
}

/** Keycloak's own database, with the rights to change it: only for these commands. */
export async function withProvider<T>(work: (provider: PrismaClient) => Promise<T>): Promise<T> {
  const url = required('WITNESS_IDENTITY_ADMIN_DATABASE_URL');
  if (!URL.canParse(url)) {
    throw new EvidenceRefusedError('WITNESS_IDENTITY_ADMIN_DATABASE_URL is not a URL.');
  }
  const one = new URL(url);
  // Any other connection there is then somebody else's.
  one.searchParams.set('connection_limit', '1');
  const provider = new PrismaClient({ datasourceUrl: one.toString(), log: [] });
  try {
    return await work(provider);
  } finally {
    await provider.$disconnect();
  }
}

/** The same settings that the running service has. */
export function identitySettings(db: PrismaClient): IdentityConfig {
  const archive = archiveSettings();
  const issuer = required('OIDC_ISSUER');
  const realm = realmOf(issuer);
  if (realm === '') throw new EvidenceRefusedError('OIDC_ISSUER names no realm.');
  const redirectUri = required('WITNESS_OIDC_REDIRECT_URI');
  const serviceUrl = required('WITNESS_IDENTITY_DATABASE_URL');
  if (!URL.canParse(serviceUrl) || new URL(serviceUrl).password === '') {
    throw new EvidenceRefusedError('WITNESS_IDENTITY_DATABASE_URL has no role with a password.');
  }
  return {
    environment: archive.environment,
    realm,
    serviceUrl,
    client: {
      clientId: required('KEYCLOAK_CLIENT_ID'),
      secret: (process.env['KEYCLOAK_CLIENT_SECRET'] ?? '').trim(),
      redirectUri,
      webOrigin: required('WITNESS_WEB_ORIGIN'),
    },
    isAnswering: () => isKeycloakAnswering(issuer),
    ship: async () => {
      if ((await shipAll(db, archiveWriter(archive), archive)) === 'superseded') {
        throw new EvidenceRefusedError(
          'The security archive holds a later history than Witness’s own database. Recover that one ' +
            'first, with recover-database.js.',
        );
      }
    },
  };
}

/** Not a page that somebody put in its place, nor a proxy that finds nothing behind it. */
async function isKeycloakAnswering(issuer: string): Promise<boolean> {
  try {
    const url = `${issuer.replace(/\/$/u, '')}/.well-known/openid-configuration`;
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    // What it says while it cannot reach its database.
    if (response.status === 500) return true;
    const found = (await response.json()) as { issuer?: unknown } | null;
    return typeof found?.issuer === 'string';
  } catch {
    return false;
  }
}

function required(name: string): string {
  const value = (process.env[name] ?? '').trim();
  if (value === '') throw new EvidenceRefusedError(`${name} must be set for this.`);
  return value;
}

export function option(args: readonly string[], name: string): string | null {
  const index = args.indexOf(name);
  return index === -1 ? null : (args[index + 1] ?? '');
}
