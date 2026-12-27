/**
 * @witness/config — environment validation and deployment profile enforcement.
 *
 * ADR-0013 makes the deployment profile a first-class architectural concept that
 * is validated at startup, and states that an inconsistent configuration **exits
 * the process** rather than starting in a state the operator misunderstands.
 * This module is that enforcement point.
 *
 * The rule that matters most: a `sovereign` instance with an external model
 * provider configured refuses to start. ADR-0009 is explicit that a
 * misconfiguration must not be able to silently become a data leak, and the only
 * way to guarantee that is to fail closed before the process accepts traffic.
 */

import { z } from 'zod';

import { hasBackupCredentials } from './backup-store.js';
import {
  readSecurityArchive,
  recoveryCredentials,
  type SecurityArchiveConfig,
} from './security-archive.js';

export {
  readArchiveInspection,
  readArchiveRecords,
  readSecurityArchive,
  recoveryCredentials,
  type ArchiveCredentials,
  type ArchiveInspectionConfig,
  type ArchiveRecordsConfig,
  type ArchiveTarget,
  type SecurityArchiveConfig,
} from './security-archive.js';
export * from './backup-store.js';
export * from './file-copies.js';

export const DEPLOYMENT_PROFILES = ['sovereign', 'hybrid', 'development'] as const;
export type DeploymentProfile = (typeof DEPLOYMENT_PROFILES)[number];

/**
 * Thrown when configuration is invalid. Callers exit; they do not recover.
 *
 * The problems are composed into `message` as well as exposed on `problems`.
 * Anything that catches this will almost certainly log `error.message`, and a
 * summary with no detail — "Configuration is invalid" — sends an operator back
 * to guessing at 2am.
 */
export class ConfigurationError extends Error {
  public override readonly name = 'ConfigurationError';

  constructor(
    summary: string,
    public readonly problems: readonly string[],
  ) {
    super(
      problems.length > 0 ? `${summary}\n${problems.map((p) => `  • ${p}`).join('\n')}` : summary,
    );
  }
}

const booleanish = z
  .string()
  .optional()
  .transform((value) => value === 'true' || value === '1');

const booleanishDefault = (fallback: 'true' | 'false') =>
  z
    .string()
    .optional()
    .default(fallback)
    .transform((value) => value === 'true' || value === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  WITNESS_DEPLOYMENT_PROFILE: z.enum(DEPLOYMENT_PROFILES).default('development'),
  WITNESS_INSTANCE_NAME: z.string().min(1).default('Witness'),
  // Canonical product landing URL. This is public metadata; service routing
  // continues to use WITNESS_WEB_ORIGIN and WITNESS_OIDC_REDIRECT_URI.
  WITNESS_PUBLIC_URL: z.string().optional().default(''),
  WITNESS_DATA_RESIDENCY: z.string().min(1).default('not declared'),
  WITNESS_API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  WITNESS_WEB_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  // Explicit override for deployments where the browser reaches the web app at
  // something other than localhost. Left empty, it is derived from the web port.
  WITNESS_WEB_ORIGIN: z.string().optional().default(''),
  // Where the web application actually lives, when that is not the root of its
  // origin. Witness is served at `/witness` on a domain whose `/` belongs to
  // something else, and the API has to send a signed-in browser back to the
  // application rather than to that something else. Empty means "the root",
  // which is what a dedicated hostname gives you.
  WITNESS_WEB_BASE_URL: z.string().optional().default(''),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),

  // ── OIDC / Keycloak (ADR-0007) ─────────────────────────────────────────────
  // Names match the ones already scaffolded in .env.example — reused rather than
  // reinvented. Empty is valid only in the development profile (validated below);
  // every other profile refuses to start without real identity-provider config.
  OIDC_ISSUER: z.string().optional().default(''),
  WITNESS_IDENTITY_DATABASE_URL: z.string().optional().default(''),
  KEYCLOAK_CLIENT_ID: z.string().optional().default(''),
  KEYCLOAK_CLIENT_SECRET: z.string().optional().default(''),
  JWT_AUDIENCE: z.string().optional().default(''),
  // Where Keycloak redirects back to after sign-in. Derived from the API port
  // when empty, same pattern as WITNESS_WEB_ORIGIN below.
  WITNESS_OIDC_REDIRECT_URI: z.string().optional().default(''),
  WITNESS_SESSION_TTL_MINUTES: z.coerce.number().int().min(1).default(480),
  // How long an address that somebody took off their account is invited by
  // nobody. Applies to addresses removed from then on.
  WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS: z.coerce.number().int().min(1).max(3650).default(90),

  // Application notifications use the same approved Brevo relay as Keycloak.
  // Credentials are optional in development so local tests do not need mail;
  // production delivery failures are recorded on the invitation instead.
  KEYCLOAK_SMTP_HOST: z.string().optional().default('smtp-relay.brevo.com'),
  KEYCLOAK_SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(2525),
  KEYCLOAK_SMTP_FROM: z.string().optional().default('support@buildwithwitness.com'),
  KEYCLOAK_SMTP_FROM_DISPLAY_NAME: z.string().optional().default('Witness'),
  KEYCLOAK_SMTP_REPLY_TO: z.string().optional().default('support@buildwithwitness.com'),
  KEYCLOAK_SMTP_USER: z.string().optional().default(''),
  KEYCLOAK_SMTP_PASSWORD: z.string().optional().default(''),
  WITNESS_OPERATOR_ALERT_EMAIL: z.string().optional().default(''),
  KEYCLOAK_SMTP_STARTTLS: booleanishDefault('true'),
  KEYCLOAK_SMTP_SSL: booleanishDefault('false'),

  // Evidence attachments are stored as bytes in Postgres (ADR-0011: the
  // database is the whole system of record, so `scripts/ops/backup.sh`
  // backs them up for free — no second, unbacked-up volume to lose). This
  // caps a single upload; multer enforces it before the bytes reach the
  // database at all.
  WITNESS_MAX_EVIDENCE_ATTACHMENT_MB: z.coerce.number().int().min(1).default(200),

  // Local text generation (session summaries, candidate outcome extraction —
  // Phases 4-5), served by the `ollama` sidecar over the compose network.
  // Not `EXTERNAL_MODEL_*`: that family is specifically the sovereign-profile
  // egress gate (see the ADR-0009 block below), and a same-network sidecar
  // with no route out of this deployment is not what that gate is for.
  WITNESS_LOCAL_LLM_URL: z.string().optional().default('http://ollama:11434'),
  WITNESS_LOCAL_LLM_MODEL: z.string().optional().default('qwen2.5:1.5b'),

  // How many transcription/summarisation/candidate-extraction jobs may run
  // their local model at once. This is a single-node deployment (ADR-0013)
  // with no worker pool — every job runs in this same process, competing for
  // the same CPU whisper.cpp and Ollama both need, so an unbounded fan-out
  // (e.g. several recordings uploaded back to back) degrades every
  // in-flight job's latency together rather than one at a time. 2 is
  // conservative for the pilot host's core count; raise it once real load
  // data justifies more.
  WITNESS_LOCAL_INFERENCE_CONCURRENCY: z.coerce.number().int().min(1).default(2),

  // Egress-related. Empty is the sovereign default.
  EXTERNAL_MODEL_PROVIDER: z.string().optional().default(''),
  EXTERNAL_MODEL_API_KEY: z.string().optional().default(''),
  EXTERNAL_MODEL_BASE_URL: z.string().optional().default(''),
  ALLOW_EXTERNAL_MODEL_EGRESS: booleanish,

  TELEMETRY_EXTERNAL_REPORTING: booleanish,

  // S3-compatible object storage (StoragePort — Cloudflare R2 in production,
  // MinIO in the `full` local dev profile). Also egress-related: empty is
  // the sovereign default, same shape as EXTERNAL_MODEL_*.
  S3_ENDPOINT: z.string().optional().default(''),
  S3_REGION: z.string().optional().default('auto'),
  S3_ACCESS_KEY_ID: z.string().optional().default(''),
  S3_SECRET_ACCESS_KEY: z.string().optional().default(''),
  S3_BUCKET_MEDIA: z.string().optional().default(''),
  S3_BUCKET_DOCUMENTS: z.string().optional().default(''),
  S3_FORCE_PATH_STYLE: booleanish,
  S3_SERVER_SIDE_ENCRYPTION: z.string().optional().default(''),
  ALLOW_OBJECT_STORAGE_EGRESS: booleanish,

  // Optional Revenue Gate B billing profile. Presence never enables billing;
  // the later issuance service must explicitly consume a complete reviewed profile.
  BILLING_LEGAL_NAME: z.string().optional().default(''),
  BILLING_BUSINESS_IDENTIFIER: z.string().optional().default(''),
  BILLING_ADDRESS: z.string().optional().default(''),
  BILLING_EMAIL: z.string().optional().default(''),
  BILLING_BANK_ACCOUNT_NAME: z.string().optional().default(''),
  BILLING_BANK_BSB: z.string().optional().default(''),
  BILLING_BANK_ACCOUNT_NUMBER: z.string().optional().default(''),
  BILLING_PAYMENT_INSTRUCTIONS: z.string().optional().default(''),
});

export interface WitnessConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly profile: DeploymentProfile;
  readonly instanceName: string;
  /** Public product URL; distinct from the authenticated application origin. */
  readonly publicUrl: string;
  readonly dataResidency: string;
  readonly apiPort: number;
  /**
   * The exact origin the browser will send. Used for CORS, so a mismatch means
   * every request from the web application is refused by the browser before it
   * reaches Witness at all — with an error that names CORS rather than the port
   * that was actually changed.
   */
  readonly webOrigin: string;
  /**
   * The web application's base URL, always with a trailing slash so that
   * `new URL('auth/callback', webBaseUrl)` resolves *under* it. Without the
   * slash, `new URL` replaces the last path segment and the callback lands on
   * whatever else is served at that origin.
   *
   * Same origin as `webOrigin`, enforced at load: these are the only redirect
   * targets `AuthenticationController` produces, and that file's promise that
   * it cannot be used as an open redirect rests on it.
   */
  readonly webBaseUrl: string;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly databaseUrl: string;
  /** True only when the profile permits egress AND a provider is configured. */
  readonly externalInferenceEnabled: boolean;
  readonly externalModelProvider: string;

  /** Empty in the development profile — validated non-empty everywhere else. */
  readonly oidcIssuer: string;
  readonly oidcClientId: string;
  /** Empty for a public PKCE-only client; set for a confidential client. */
  readonly oidcClientSecret: string;
  readonly jwtAudience: string;
  readonly oidcRedirectUri: string;
  /** The realm that the issuer names, or an empty text. */
  readonly oidcRealm: string;
  /** Keycloak's own database, as a role that may only ask whether it is the current one. */
  readonly identityDatabaseUrl: string | null;
  readonly sessionTtlMinutes: number;
  readonly removedAddressQuarantineDays: number;
  readonly smtp: {
    readonly host: string;
    readonly port: number;
    readonly from: string;
    readonly fromDisplayName: string;
    readonly replyTo: string;
    readonly user: string;
    readonly password: string;
    readonly starttls: boolean;
    readonly ssl: boolean;
  };
  /** Who is told when Witness closes itself. Null only in the development profile. */
  readonly operatorAlertEmail: string | null;
  readonly maxEvidenceAttachmentMb: number;
  readonly localLlmUrl: string;
  readonly localLlmModel: string;
  /** Caps simultaneous local-inference jobs (whisper.cpp transcription, Ollama summarisation/candidate extraction) sharing this node's CPU. */
  readonly localInferenceConcurrency: number;
  /** True only when the profile permits egress AND S3 credentials and buckets are configured. */
  readonly objectStorageEnabled: boolean;
  readonly s3: {
    readonly endpoint: string;
    readonly region: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly bucketMedia: string;
    readonly bucketDocuments: string;
    readonly forcePathStyle: boolean;
    readonly serverSideEncryption: string;
  };
  /** Null only in the development profile, where nothing is sent anywhere. */
  readonly securityArchive: SecurityArchiveConfig | null;
  /** Null means Revenue Gate B invoice issuance is unavailable. */
  readonly billingProfile: BillingProfile | null;
}

/** `https://identity.example/realms/witness` is about the realm `witness`. */
export function realmOf(issuer: string): string {
  return /\/realms\/([^/?#]+)\/?$/u.exec(issuer.trim())?.[1] ?? '';
}

export interface BillingProfile {
  readonly legalName: string;
  readonly businessIdentifier: string | null;
  readonly address: string;
  readonly email: string;
  /** Sensitive remittance values; never pass to publicConfig or audit metadata. */
  readonly remittance: {
    readonly accountName: string;
    readonly routingIdentifier: string;
    readonly accountNumber: string;
    readonly paymentInstructions: string | null;
  };
}

function billingFieldProblems(name: string, value: string, max: number): string[] {
  const trimmed = value.trim();
  if (trimmed === '') return [];
  const hasControlCharacter = Array.from(trimmed).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
  if (trimmed.length > max || hasControlCharacter) {
    return [`${name} is too long or contains control characters.`];
  }
  return [];
}

/**
 * Hostnames that only ever mean "this machine". A deployed instance that names
 * one of these has been handed a developer's configuration.
 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

/**
 * Check one URL that a browser or an identity provider has to reach.
 *
 * Returns every problem rather than the first, matching `loadConfig`'s promise
 * that an operator gets the whole list in one restart.
 */
function deployedUrlProblems(
  name: string,
  raw: string,
  options: { readonly requirement?: string; readonly skipWhenEmpty?: boolean } = {},
): string[] {
  const value = raw.trim();

  if (value === '') {
    // OIDC_ISSUER's emptiness is already reported, with a better message, by the
    // identity check above. Reporting it twice would just be noise.
    return options.skipWhenEmpty === true
      ? []
      : [
          `${name} must be set explicitly outside the development profile — ` +
            `${options.requirement ?? 'it has no safe default for a deployed instance'}.`,
        ];
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return [`${name} is not a valid absolute URL: ${value}`];
  }

  const problems: string[] = [];

  if (url.protocol !== 'https:') {
    problems.push(
      `${name} must use https outside the development profile (got ${url.protocol.replace(':', '')}). ` +
        'Session tokens and authorization codes travel over these URLs.',
    );
  }

  if (LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    problems.push(
      `${name} points at ${url.hostname}, which is only reachable from the machine running ` +
        'Witness. Set it to the address the browser actually uses.',
    );
  }

  return problems;
}

/**
 * Validate configuration, or throw with every problem found.
 *
 * Reports all problems at once. An operator fixing a misconfigured deployment at
 * 2am should get the full list, not discover the next one after each restart.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): WitnessConfig {
  const parsed = schema.safeParse(env);

  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new ConfigurationError('Configuration is invalid.', problems);
  }

  const value = parsed.data;
  const problems: string[] = [];

  const billingValues = [
    ['BILLING_LEGAL_NAME', value.BILLING_LEGAL_NAME, 200],
    ['BILLING_BUSINESS_IDENTIFIER', value.BILLING_BUSINESS_IDENTIFIER, 100],
    ['BILLING_ADDRESS', value.BILLING_ADDRESS, 1000],
    ['BILLING_EMAIL', value.BILLING_EMAIL, 320],
    ['BILLING_BANK_ACCOUNT_NAME', value.BILLING_BANK_ACCOUNT_NAME, 200],
    ['BILLING_BANK_BSB', value.BILLING_BANK_BSB, 100],
    ['BILLING_BANK_ACCOUNT_NUMBER', value.BILLING_BANK_ACCOUNT_NUMBER, 100],
    ['BILLING_PAYMENT_INSTRUCTIONS', value.BILLING_PAYMENT_INSTRUCTIONS, 1000],
  ] as const;
  for (const [name, field, max] of billingValues)
    problems.push(...billingFieldProblems(name, field, max));
  const billingConfigured = billingValues.some(([, field]) => field.trim() !== '');
  if (billingConfigured) {
    const requiredBilling = [
      ['BILLING_LEGAL_NAME', value.BILLING_LEGAL_NAME],
      ['BILLING_ADDRESS', value.BILLING_ADDRESS],
      ['BILLING_EMAIL', value.BILLING_EMAIL],
      ['BILLING_BANK_ACCOUNT_NAME', value.BILLING_BANK_ACCOUNT_NAME],
      ['BILLING_BANK_BSB', value.BILLING_BANK_BSB],
      ['BILLING_BANK_ACCOUNT_NUMBER', value.BILLING_BANK_ACCOUNT_NUMBER],
    ] as const;
    for (const [name, field] of requiredBilling)
      if (field.trim() === '')
        problems.push(`${name} is required when billing configuration is present.`);
    if (
      value.BILLING_EMAIL.trim() !== '' &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.BILLING_EMAIL.trim())
    )
      problems.push('BILLING_EMAIL must be a valid email address.');
  }

  const providerConfigured =
    value.EXTERNAL_MODEL_PROVIDER.trim() !== '' ||
    value.EXTERNAL_MODEL_BASE_URL.trim() !== '' ||
    value.EXTERNAL_MODEL_API_KEY.trim() !== '';

  const s3Configured =
    value.S3_ENDPOINT.trim() !== '' ||
    value.S3_ACCESS_KEY_ID.trim() !== '' ||
    value.S3_SECRET_ACCESS_KEY.trim() !== '';

  if (
    value.NODE_ENV === 'production' &&
    !value.KEYCLOAK_SMTP_STARTTLS &&
    !value.KEYCLOAK_SMTP_SSL
  ) {
    problems.push(
      'Production SMTP must use TLS: set KEYCLOAK_SMTP_STARTTLS=true or KEYCLOAK_SMTP_SSL=true.',
    );
  }

  // ── ADR-0009: the sovereign profile makes zero external calls ──────────────
  if (value.WITNESS_DEPLOYMENT_PROFILE === 'sovereign') {
    if (providerConfigured) {
      problems.push(
        'WITNESS_DEPLOYMENT_PROFILE=sovereign, but an external model provider is configured ' +
          '(EXTERNAL_MODEL_PROVIDER / EXTERNAL_MODEL_BASE_URL / EXTERNAL_MODEL_API_KEY). ' +
          'The sovereign profile makes zero external calls by definition (ADR-0009, principle P1). ' +
          'Either clear these values or set the profile to `hybrid` — deliberately, and knowing ' +
          'that institutional deliberation will leave your network boundary.',
      );
    }

    if (value.ALLOW_EXTERNAL_MODEL_EGRESS) {
      problems.push(
        'WITNESS_DEPLOYMENT_PROFILE=sovereign, but ALLOW_EXTERNAL_MODEL_EGRESS is true. ' +
          'These cannot both be correct.',
      );
    }

    if (value.TELEMETRY_EXTERNAL_REPORTING) {
      problems.push(
        'WITNESS_DEPLOYMENT_PROFILE=sovereign, but TELEMETRY_EXTERNAL_REPORTING is true. ' +
          'Telemetry egress is egress (ADR-0014).',
      );
    }

    if (s3Configured) {
      problems.push(
        'WITNESS_DEPLOYMENT_PROFILE=sovereign, but S3 object storage is configured ' +
          '(S3_ENDPOINT / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY). Recordings and documents are ' +
          'institutional content, and the sovereign profile makes zero external calls by ' +
          'definition (ADR-0009, principle P1) — that applies to where they are stored, not just ' +
          'to AI inference. Either clear these values or set the profile to `hybrid` — ' +
          'deliberately.',
      );
    }

    if (value.ALLOW_OBJECT_STORAGE_EGRESS) {
      problems.push(
        'WITNESS_DEPLOYMENT_PROFILE=sovereign, but ALLOW_OBJECT_STORAGE_EGRESS is true. ' +
          'These cannot both be correct.',
      );
    }
  }

  if (
    s3Configured &&
    (value.S3_BUCKET_MEDIA.trim() === '' || value.S3_BUCKET_DOCUMENTS.trim() === '')
  ) {
    problems.push(
      'S3 object storage has an endpoint and credentials configured but S3_BUCKET_MEDIA or ' +
        'S3_BUCKET_DOCUMENTS is empty. Both buckets are required once object storage is in use — ' +
        'audio and documents are kept separate so an operator can apply different retention rules ' +
        'to each without touching application code.',
    );
  }

  // ── ADR-0013: the development profile is refused in production ─────────────
  if (value.WITNESS_DEPLOYMENT_PROFILE === 'development' && value.NODE_ENV === 'production') {
    problems.push(
      'WITNESS_DEPLOYMENT_PROFILE=development with NODE_ENV=production. The development ' +
        'profile enables conveniences that must never run in production, including the ' +
        'development authorisation adapter. Set the profile to `sovereign` or `hybrid`.',
    );
  }

  // ── ADR-0007: real identity is required outside development ────────────────
  // The development profile is the only one permitted to run without a real
  // identity provider (KeycloakOidcAdapter's development-only double stands in).
  // Every other profile fails closed here, before the process accepts traffic —
  // the same "refuse to start rather than serve requests with no identity"
  // posture ADR-0013 already applies to the deployment-profile contract itself.
  if (value.WITNESS_DEPLOYMENT_PROFILE !== 'development') {
    if (value.OIDC_ISSUER.trim() === '') {
      problems.push(
        `WITNESS_DEPLOYMENT_PROFILE=${value.WITNESS_DEPLOYMENT_PROFILE} requires OIDC_ISSUER ` +
          '(the Keycloak realm issuer URL) — real authentication cannot start without it.',
      );
    }
    if (value.KEYCLOAK_CLIENT_ID.trim() === '') {
      problems.push(
        `WITNESS_DEPLOYMENT_PROFILE=${value.WITNESS_DEPLOYMENT_PROFILE} requires ` +
          'KEYCLOAK_CLIENT_ID.',
      );
    }
    if (value.JWT_AUDIENCE.trim() === '') {
      problems.push(
        `WITNESS_DEPLOYMENT_PROFILE=${value.WITNESS_DEPLOYMENT_PROFILE} requires JWT_AUDIENCE ` +
          '— ID tokens are refused unless their audience is checked against a known value.',
      );
    }
  }

  // ── Deployed instances must be told their real public addresses ────────────
  // `webOrigin` and `oidcRedirectUri` both fall back to a localhost URL derived
  // from a port. That default is right for a developer and catastrophic for a
  // deployment: CORS would refuse every request from the real frontend, and the
  // OIDC callback would send an authenticated user's authorization code to a
  // host that is not the API. Both failures surface as something else — a CORS
  // error, an "invalid redirect_uri" from Keycloak — so outside development the
  // values are required, and required to be the addresses a browser can
  // actually reach over TLS.
  if (value.WITNESS_DEPLOYMENT_PROFILE !== 'development') {
    problems.push(
      ...(value.WITNESS_PUBLIC_URL.trim() === ''
        ? [
            'WITNESS_PUBLIC_URL must be set explicitly outside the development profile — ' +
              'the product identity must not be derived from the application origin.',
          ]
        : []),
      ...deployedUrlProblems('WITNESS_WEB_ORIGIN', value.WITNESS_WEB_ORIGIN, {
        requirement:
          'the exact origin the browser sends, used for the CORS policy — the localhost ' +
          'default derived from WITNESS_WEB_PORT is never correct for a deployed instance',
      }),
      ...deployedUrlProblems('WITNESS_OIDC_REDIRECT_URI', value.WITNESS_OIDC_REDIRECT_URI, {
        requirement:
          'where the identity provider returns the authorization code — it must match the ' +
          'redirect URI registered on the Keycloak client',
      }),
      ...deployedUrlProblems('OIDC_ISSUER', value.OIDC_ISSUER, { skipWhenEmpty: true }),
    );
  }

  // ── So must the identity provider's (docs/operations/IDENTITY_PROVIDER_RECOVERY.md)
  const identityDatabaseUrl = value.WITNESS_IDENTITY_DATABASE_URL.trim();
  if (value.WITNESS_DEPLOYMENT_PROFILE !== 'development') {
    if (identityDatabaseUrl === '') {
      problems.push(
        'WITNESS_IDENTITY_DATABASE_URL must be set outside development: without it nobody could ' +
          'tell a restored Keycloak, with passwords that were replaced since, from the current one.',
      );
    } else if (!/^postgres(?:ql)?:\/\/[^:@/]+:[^@/]+@/u.test(identityDatabaseUrl)) {
      problems.push(
        'WITNESS_IDENTITY_DATABASE_URL must be a PostgreSQL URL with a role and its password.',
      );
    }
    if (value.OIDC_ISSUER.trim() !== '' && realmOf(value.OIDC_ISSUER) === '') {
      problems.push('OIDC_ISSUER does not end in /realms/ and the name of a Keycloak realm.');
    }
  }
  if ((env['WITNESS_IDENTITY_ADMIN_DATABASE_URL'] ?? '').trim() !== '') {
    problems.push(
      'WITNESS_IDENTITY_ADMIN_DATABASE_URL is set for the running service. It is only for the ' +
        'commands that enrol or recover the identity provider.',
    );
  }

  // ── A deployed database must be recognisable as the current one ───────────
  const archive =
    value.WITNESS_DEPLOYMENT_PROFILE === 'development'
      ? { config: null, problems: [] }
      : readSecurityArchive(env, value.WITNESS_DEPLOYMENT_PROFILE);
  problems.push(...archive.problems);
  const alertEmail = value.WITNESS_OPERATOR_ALERT_EMAIL.trim();
  if (value.WITNESS_DEPLOYMENT_PROFILE !== 'development' && alertEmail === '') {
    problems.push(
      'WITNESS_OPERATOR_ALERT_EMAIL must be set outside development: Witness closes itself when ' +
        'it cannot vouch for its database, and somebody has to hear of it.',
    );
  } else if (alertEmail !== '' && !/^[^\s@,;]+@[^\s@,;]+$/u.test(alertEmail)) {
    problems.push('WITNESS_OPERATOR_ALERT_EMAIL is not one email address.');
  }
  if (recoveryCredentials(env) !== null) {
    problems.push(
      'WITNESS_SECURITY_ARCHIVE_RECOVERY_… is set for the running service. Those credentials are ' +
        'only for the commands that recover a database.',
    );
  }

  if (hasBackupCredentials(env)) {
    problems.push(
      'WITNESS_BACKUP_STORE_… credentials, or the key that receipts are signed with, are set for ' +
        'the running service. Only the commands that send, verify or fetch a backup need them.',
    );
  }

  if (value.WITNESS_PUBLIC_URL.trim() !== '') {
    if (value.WITNESS_DEPLOYMENT_PROFILE === 'development') {
      try {
        new URL(value.WITNESS_PUBLIC_URL.trim());
      } catch {
        problems.push(
          `WITNESS_PUBLIC_URL is not a valid absolute URL: ${value.WITNESS_PUBLIC_URL.trim()}`,
        );
      }
    } else {
      problems.push(...deployedUrlProblems('WITNESS_PUBLIC_URL', value.WITNESS_PUBLIC_URL));
    }
  }

  // ── Hybrid must be deliberate, not accidental ──────────────────────────────
  if (
    value.WITNESS_DEPLOYMENT_PROFILE === 'hybrid' &&
    providerConfigured &&
    !value.ALLOW_EXTERNAL_MODEL_EGRESS
  ) {
    problems.push(
      'WITNESS_DEPLOYMENT_PROFILE=hybrid with a provider configured but ' +
        'ALLOW_EXTERNAL_MODEL_EGRESS=false. Egress requires an explicit opt-in as well as a ' +
        'permitting profile; refusing to guess which you meant.',
    );
  }

  if (
    value.WITNESS_DEPLOYMENT_PROFILE === 'hybrid' &&
    s3Configured &&
    !value.ALLOW_OBJECT_STORAGE_EGRESS
  ) {
    problems.push(
      'WITNESS_DEPLOYMENT_PROFILE=hybrid with S3 object storage configured but ' +
        'ALLOW_OBJECT_STORAGE_EGRESS=false. Egress requires an explicit opt-in as well as a ' +
        'permitting profile; refusing to guess which you meant.',
    );
  }

  const webOrigin =
    value.WITNESS_WEB_ORIGIN.trim() !== ''
      ? value.WITNESS_WEB_ORIGIN.trim()
      : `http://localhost:${value.WITNESS_WEB_PORT}`;

  const webBaseUrl = (() => {
    const raw = value.WITNESS_WEB_BASE_URL.trim();
    if (raw === '') return `${webOrigin.replace(/\/$/, '')}/`;

    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      problems.push(`WITNESS_WEB_BASE_URL is not a valid absolute URL: ${raw}`);
      return `${webOrigin.replace(/\/$/, '')}/`;
    }

    // A base URL on a different origin would turn the OIDC callback into an
    // open redirect carrying a live session token in its fragment.
    if (parsed.origin !== new URL(webOrigin).origin) {
      problems.push(
        `WITNESS_WEB_BASE_URL (${parsed.origin}) is on a different origin from ` +
          `WITNESS_WEB_ORIGIN (${webOrigin}). The callback redirect must stay on the ` +
          'origin the CORS policy admits.',
      );
    }

    return parsed.pathname.endsWith('/') ? parsed.toString() : `${parsed.toString()}/`;
  })();

  if (problems.length > 0) {
    throw new ConfigurationError(
      'Configuration violates the deployment profile contract.',
      problems,
    );
  }

  return {
    nodeEnv: value.NODE_ENV,
    profile: value.WITNESS_DEPLOYMENT_PROFILE,
    instanceName: value.WITNESS_INSTANCE_NAME,
    publicUrl: value.WITNESS_PUBLIC_URL.trim() !== '' ? value.WITNESS_PUBLIC_URL.trim() : webOrigin,
    dataResidency: value.WITNESS_DATA_RESIDENCY,
    apiPort: value.WITNESS_API_PORT,
    webOrigin,
    webBaseUrl,
    logLevel: value.LOG_LEVEL,
    databaseUrl: value.DATABASE_URL,
    externalInferenceEnabled:
      value.WITNESS_DEPLOYMENT_PROFILE !== 'sovereign' &&
      providerConfigured &&
      value.ALLOW_EXTERNAL_MODEL_EGRESS,
    externalModelProvider: value.EXTERNAL_MODEL_PROVIDER,
    oidcIssuer: value.OIDC_ISSUER.trim(),
    oidcClientId: value.KEYCLOAK_CLIENT_ID.trim(),
    oidcClientSecret: value.KEYCLOAK_CLIENT_SECRET.trim(),
    jwtAudience: value.JWT_AUDIENCE.trim(),
    oidcRedirectUri:
      value.WITNESS_OIDC_REDIRECT_URI.trim() !== ''
        ? value.WITNESS_OIDC_REDIRECT_URI.trim()
        : `http://localhost:${value.WITNESS_API_PORT}/api/v1/auth/callback`,
    oidcRealm: realmOf(value.OIDC_ISSUER),
    identityDatabaseUrl:
      value.WITNESS_DEPLOYMENT_PROFILE === 'development' || identityDatabaseUrl === ''
        ? null
        : identityDatabaseUrl,
    sessionTtlMinutes: value.WITNESS_SESSION_TTL_MINUTES,
    removedAddressQuarantineDays: value.WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS,
    smtp: {
      host: value.KEYCLOAK_SMTP_HOST,
      port: value.KEYCLOAK_SMTP_PORT,
      from: value.KEYCLOAK_SMTP_FROM.trim(),
      fromDisplayName: value.KEYCLOAK_SMTP_FROM_DISPLAY_NAME.trim(),
      replyTo: value.KEYCLOAK_SMTP_REPLY_TO.trim(),
      user: value.KEYCLOAK_SMTP_USER.trim(),
      password: value.KEYCLOAK_SMTP_PASSWORD,
      starttls: value.KEYCLOAK_SMTP_STARTTLS,
      ssl: value.KEYCLOAK_SMTP_SSL,
    },
    maxEvidenceAttachmentMb: value.WITNESS_MAX_EVIDENCE_ATTACHMENT_MB,
    localLlmUrl: value.WITNESS_LOCAL_LLM_URL,
    localLlmModel: value.WITNESS_LOCAL_LLM_MODEL,
    localInferenceConcurrency: value.WITNESS_LOCAL_INFERENCE_CONCURRENCY,
    objectStorageEnabled:
      value.WITNESS_DEPLOYMENT_PROFILE !== 'sovereign' &&
      s3Configured &&
      value.ALLOW_OBJECT_STORAGE_EGRESS,
    s3: {
      endpoint: value.S3_ENDPOINT,
      region: value.S3_REGION,
      accessKeyId: value.S3_ACCESS_KEY_ID,
      secretAccessKey: value.S3_SECRET_ACCESS_KEY,
      bucketMedia: value.S3_BUCKET_MEDIA,
      bucketDocuments: value.S3_BUCKET_DOCUMENTS,
      forcePathStyle: value.S3_FORCE_PATH_STYLE,
      serverSideEncryption: value.S3_SERVER_SIDE_ENCRYPTION,
    },
    operatorAlertEmail: alertEmail === '' ? null : alertEmail,
    securityArchive: archive.config,
    billingProfile:
      value.BILLING_LEGAL_NAME.trim() === '' && !billingConfigured
        ? null
        : {
            legalName: value.BILLING_LEGAL_NAME.trim(),
            businessIdentifier: value.BILLING_BUSINESS_IDENTIFIER.trim() || null,
            address: value.BILLING_ADDRESS.trim(),
            email: value.BILLING_EMAIL.trim(),
            remittance: {
              accountName: value.BILLING_BANK_ACCOUNT_NAME.trim(),
              routingIdentifier: value.BILLING_BANK_BSB.trim(),
              accountNumber: value.BILLING_BANK_ACCOUNT_NUMBER.trim(),
              paymentInstructions: value.BILLING_PAYMENT_INSTRUCTIONS.trim() || null,
            },
          },
  };
}

/**
 * Load configuration or terminate the process.
 *
 * ADR-0013 says an inconsistent configuration exits rather than starting in a
 * state the operator misunderstands. Starting anyway with a warning is how a
 * sovereignty guarantee quietly becomes a sovereignty aspiration.
 */
export function loadConfigOrExit(env: NodeJS.ProcessEnv = process.env): WitnessConfig {
  try {
    return loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      process.stderr.write(`\n${error.message}\n`);
      process.stderr.write('\nRefusing to start. See .env.example and ADR-0013.\n\n');
      process.exit(78); // EX_CONFIG
    }
    throw error;
  }
}

/** Values safe to expose over the network. Never add a secret to this. */
export function publicConfig(config: WitnessConfig): Record<string, string | boolean> {
  return {
    instanceName: config.instanceName,
    publicUrl: config.publicUrl,
    profile: config.profile,
    dataResidency: config.dataResidency,
    externalInferenceEnabled: config.externalInferenceEnabled,
    objectStorageEnabled: config.objectStorageEnabled,
  };
}
