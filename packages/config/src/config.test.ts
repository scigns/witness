/**
 * Configuration tests.
 *
 * The sovereignty guarantee in P1 is only as strong as the code that refuses to
 * start when it is violated. These tests are that guarantee's regression suite —
 * if one of them fails, Witness will boot in a configuration that ADR-0009 says
 * must be impossible.
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  ConfigurationError,
  fileRecopyDays,
  fileVerification,
  loadConfig,
  publicConfig,
  readArchiveInspection,
  readArchiveRecords,
  readBackupStore,
  readFileCopyStore,
  readFileStore,
  readReceiptKeys,
  readReceiptSigning,
  recoveryCredentials,
} from './index.js';

const base = {
  DATABASE_URL: 'postgresql://witness:pw@localhost:5432/witness',
  NODE_ENV: 'development',
  WITNESS_DEPLOYMENT_PROFILE: 'development',
} satisfies NodeJS.ProcessEnv;

const keyOf = (type: 'ed25519' | 'x25519') =>
  (type === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('x25519')).privateKey
    .export({ format: 'der', type: 'pkcs8' })
    .toString('base64');

const publicOf = (privateKey: string) =>
  createPublicKey(
    createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' }),
  )
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
const checkpointSigningKey = keyOf('ed25519');

const archiveBase = {
  WITNESS_ENVIRONMENT_ID: 'production',
  WITNESS_IDENTITY_DATABASE_URL: 'postgresql://witness_identity:pw@localhost:5432/keycloak',
  WITNESS_SECURITY_ARCHIVE_SIGNING_KEY: keyOf('ed25519'),
  WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS: publicOf(checkpointSigningKey),
  WITNESS_SECURITY_ARCHIVE_ENDPOINT: 'https://archive.example.org',
  WITNESS_SECURITY_ARCHIVE_REGION: 'ap-southeast-2',
  WITNESS_SECURITY_ARCHIVE_BUCKET: 'witness-security',
  WITNESS_SECURITY_ARCHIVE_ACCESS_KEY_ID: 'writer',
  WITNESS_SECURITY_ARCHIVE_SECRET_ACCESS_KEY: 'SYNTHETIC-ARCHIVE-SECRET',
} satisfies NodeJS.ProcessEnv;

/**
 * `base`, plus everything a non-development profile requires: real
 * identity-provider config, and the two public addresses whose localhost
 * defaults are only ever right for a developer.
 */
const oidcBase = {
  ...base,
  ...archiveBase,
  WITNESS_OPERATOR_ALERT_EMAIL: 'operator@pilot.example.org',
  OIDC_ISSUER: 'https://keycloak.example.org/realms/witness',
  KEYCLOAK_CLIENT_ID: 'witness-api',
  JWT_AUDIENCE: 'witness-api',
  WITNESS_WEB_ORIGIN: 'https://pilot.example.org',
  WITNESS_PUBLIC_URL: 'https://pilot.example.org',
  WITNESS_OIDC_REDIRECT_URI: 'https://api.pilot.example.org/api/v1/auth/callback',
} satisfies NodeJS.ProcessEnv;

describe('loadConfig', () => {
  it('accepts a minimal valid development configuration', () => {
    const config = loadConfig({ ...base });
    expect(config.profile).toBe('development');
    expect(config.apiPort).toBe(3001);
    expect(config.externalInferenceEnabled).toBe(false);
    expect(config.billingProfile).toBeNull();
  });

  it('fails closed for partial billing configuration without exposing values', () => {
    expect(() =>
      loadConfig({
        ...base,
        BILLING_LEGAL_NAME: 'Supplier',
        BILLING_BANK_BSB: 'SYNTHETIC-BSB-123',
      }),
    ).toThrow(/required when billing configuration is present/i);
    try {
      loadConfig({ ...base, BILLING_EMAIL: 'not-an-email', BILLING_BANK_BSB: 'SYNTHETIC-BSB-123' });
    } catch (error) {
      expect(String(error)).not.toContain('SYNTHETIC-BSB-123');
    }
  });

  it('loads a complete reviewed billing profile but never includes it in public config', () => {
    const config = loadConfig({
      ...base,
      BILLING_LEGAL_NAME: 'Supplier',
      BILLING_ADDRESS: 'Address',
      BILLING_EMAIL: 'billing@example.invalid',
      BILLING_BANK_ACCOUNT_NAME: 'Supplier',
      BILLING_BANK_BSB: 'SYNTHETIC-BSB-123',
      BILLING_BANK_ACCOUNT_NUMBER: 'SYNTHETIC-ACCOUNT-456',
    });
    expect(config.billingProfile?.remittance.accountNumber).toBe('SYNTHETIC-ACCOUNT-456');
    expect(JSON.stringify(publicConfig(config))).not.toContain('SYNTHETIC');
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({ NODE_ENV: 'development' })).toThrow(ConfigurationError);
  });

  it('rejects an unknown deployment profile rather than defaulting to a permissive one', () => {
    expect(() => loadConfig({ ...base, WITNESS_DEPLOYMENT_PROFILE: 'cloud' })).toThrow(
      ConfigurationError,
    );
  });

  it('reports every problem at once, not one per restart', () => {
    try {
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        EXTERNAL_MODEL_PROVIDER: 'openai',
        ALLOW_EXTERNAL_MODEL_EGRESS: 'true',
        TELEMETRY_EXTERNAL_REPORTING: 'true',
      });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).problems.length).toBe(3);
    }
  });
});

describe('sovereign profile (ADR-0009, principle P1)', () => {
  it('REFUSES TO START with an external model provider configured', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        EXTERNAL_MODEL_PROVIDER: 'openai',
      }),
    ).toThrow(/zero external calls/i);
  });

  // `.invalid` is reserved by RFC 2606 and can never resolve. Using a real
  // provider hostname here would put a hard-coded external endpoint in the tree,
  // which scripts/security/verify-no-egress.sh refuses outright — correctly, and
  // the gate should not be loosened to accommodate a test.
  it('refuses a provider smuggled in via base URL alone', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        EXTERNAL_MODEL_BASE_URL: 'https://external-provider.invalid/v1',
      }),
    ).toThrow(/zero external calls/i);
  });

  it('refuses a provider smuggled in via API key alone', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        EXTERNAL_MODEL_API_KEY: 'sk-something',
      }),
    ).toThrow(/zero external calls/i);
  });

  it('refuses external telemetry reporting — telemetry egress is egress', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        TELEMETRY_EXTERNAL_REPORTING: 'true',
      }),
    ).toThrow(/telemetry egress is egress/i);
  });

  it('starts happily when nothing external is configured', () => {
    const config = loadConfig({
      ...oidcBase,
      NODE_ENV: 'production',
      WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
    });
    expect(config.externalInferenceEnabled).toBe(false);
  });

  it('REFUSES TO START with S3 object storage configured — recordings and documents are institutional content too', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        S3_ENDPOINT: 'https://example-r2-endpoint.invalid',
      }),
    ).toThrow(/zero external calls/i);
  });

  it('refuses S3 credentials smuggled in without an endpoint', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        S3_ACCESS_KEY_ID: 'not-a-real-credential',
      }),
    ).toThrow(/zero external calls/i);
  });
});

describe('OIDC identity provider (ADR-0007)', () => {
  it('REFUSES TO START outside development without OIDC_ISSUER, KEYCLOAK_CLIENT_ID, or JWT_AUDIENCE', () => {
    expect(() => loadConfig({ ...base, WITNESS_DEPLOYMENT_PROFILE: 'sovereign' })).toThrow(
      /requires OIDC_ISSUER/i,
    );
  });

  it('the development profile does not require OIDC configuration', () => {
    expect(() => loadConfig({ ...base })).not.toThrow();
  });

  it('starts with real identity-provider configuration', () => {
    const config = loadConfig({ ...oidcBase, WITNESS_DEPLOYMENT_PROFILE: 'sovereign' });
    expect(config.oidcIssuer).toBe('https://keycloak.example.org/realms/witness');
    expect(config.oidcClientId).toBe('witness-api');
    expect(config.jwtAudience).toBe('witness-api');
  });

  it('derives the redirect URI from the API port when not set explicitly', () => {
    const config = loadConfig({ ...base, WITNESS_API_PORT: '4001' });
    expect(config.oidcRedirectUri).toBe('http://localhost:4001/api/v1/auth/callback');
  });

  it('honours an explicit redirect URI', () => {
    const config = loadConfig({
      ...base,
      WITNESS_OIDC_REDIRECT_URI: 'https://witness.gov.example/api/v1/auth/callback',
    });
    expect(config.oidcRedirectUri).toBe('https://witness.gov.example/api/v1/auth/callback');
  });

  it('trims whitespace from OIDC configuration values before storing them', () => {
    const config = loadConfig({
      ...oidcBase,
      WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
      OIDC_ISSUER: '  https://keycloak.example.org/realms/witness  ',
      KEYCLOAK_CLIENT_ID: '  witness-api  ',
      KEYCLOAK_CLIENT_SECRET: '  a-secret  ',
      JWT_AUDIENCE: '  witness-api  ',
    });
    // Untrimmed, these would break `.well-known/openid-configuration` fetches
    // (built from oidcIssuer) and every ID-token audience check (jwtAudience) —
    // see the KeycloakOidcAdapter and health.controller.ts call sites.
    expect(config.oidcIssuer).toBe('https://keycloak.example.org/realms/witness');
    expect(config.oidcClientId).toBe('witness-api');
    expect(config.oidcClientSecret).toBe('a-secret');
    expect(config.jwtAudience).toBe('witness-api');
  });

  it('rejects OIDC_ISSUER that is whitespace-only outside development', () => {
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        OIDC_ISSUER: '   ',
      }),
    ).toThrow(/requires OIDC_ISSUER/i);
  });

  it('rejects KEYCLOAK_CLIENT_ID that is whitespace-only outside development', () => {
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        KEYCLOAK_CLIENT_ID: '   ',
      }),
    ).toThrow(/requires KEYCLOAK_CLIENT_ID/i);
  });

  it('rejects JWT_AUDIENCE that is whitespace-only outside development', () => {
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        JWT_AUDIENCE: '   ',
      }),
    ).toThrow(/requires JWT_AUDIENCE/i);
  });
});

describe('development profile (ADR-0013)', () => {
  it('REFUSES TO START in production', () => {
    expect(() =>
      loadConfig({ ...base, NODE_ENV: 'production', WITNESS_DEPLOYMENT_PROFILE: 'development' }),
    ).toThrow(/must never run in production/i);
  });
});

describe('hybrid profile', () => {
  it('requires an explicit egress opt-in as well as a permitting profile', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'hybrid',
        EXTERNAL_MODEL_PROVIDER: 'openai',
        ALLOW_EXTERNAL_MODEL_EGRESS: 'false',
      }),
    ).toThrow(/explicit opt-in/i);
  });

  it('enables external inference only when profile and opt-in agree', () => {
    const config = loadConfig({
      ...oidcBase,
      WITNESS_DEPLOYMENT_PROFILE: 'hybrid',
      EXTERNAL_MODEL_PROVIDER: 'openai',
      ALLOW_EXTERNAL_MODEL_EGRESS: 'true',
    });
    expect(config.externalInferenceEnabled).toBe(true);
  });

  // `.invalid` is reserved by RFC 2606 and can never resolve — same reasoning
  // as the EXTERNAL_MODEL_BASE_URL test above.
  const s3Env = {
    S3_ENDPOINT: 'https://example-r2-endpoint.invalid',
    S3_ACCESS_KEY_ID: 'not-a-real-credential',
    S3_SECRET_ACCESS_KEY: 'not-a-real-credential-either',
    S3_BUCKET_MEDIA: 'witness-media',
    S3_BUCKET_DOCUMENTS: 'witness-documents',
  } satisfies NodeJS.ProcessEnv;

  it('requires an explicit object-storage egress opt-in as well as a permitting profile', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'hybrid',
        ...s3Env,
        ALLOW_OBJECT_STORAGE_EGRESS: 'false',
      }),
    ).toThrow(/explicit opt-in/i);
  });

  it('requires both buckets once S3 is configured', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'hybrid',
        S3_ENDPOINT: s3Env.S3_ENDPOINT,
        S3_ACCESS_KEY_ID: s3Env.S3_ACCESS_KEY_ID,
        S3_SECRET_ACCESS_KEY: s3Env.S3_SECRET_ACCESS_KEY,
        ALLOW_OBJECT_STORAGE_EGRESS: 'true',
        // S3_BUCKET_MEDIA / S3_BUCKET_DOCUMENTS deliberately omitted.
      }),
    ).toThrow(/S3_BUCKET_MEDIA or S3_BUCKET_DOCUMENTS is empty/i);
  });

  it('enables object storage only when profile and opt-in agree', () => {
    const config = loadConfig({
      ...oidcBase,
      WITNESS_DEPLOYMENT_PROFILE: 'hybrid',
      ...s3Env,
      ALLOW_OBJECT_STORAGE_EGRESS: 'true',
    });
    expect(config.objectStorageEnabled).toBe(true);
    expect(config.s3.bucketMedia).toBe('witness-media');
    expect(config.s3.bucketDocuments).toBe('witness-documents');
  });

  it('object storage stays disabled without the egress opt-in, even fully configured otherwise', () => {
    const config = loadConfig({
      ...oidcBase,
      WITNESS_DEPLOYMENT_PROFILE: 'development',
      ...s3Env,
    });
    expect(config.objectStorageEnabled).toBe(false);
  });
});

describe('how long a removed address is left alone', () => {
  const days = (value?: string) =>
    loadConfig({
      ...base,
      ...(value === undefined ? {} : { WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS: value }),
    }).removedAddressQuarantineDays;

  it('is 90 days unless configured', () => {
    expect(days()).toBe(90);
    expect(days('30')).toBe(30);
  });

  it.each(['0', '-1', '1.5', 'never'])('refuses to start with %s', (value) => {
    expect(() => days(value)).toThrow(ConfigurationError);
  });
});

describe('publicConfig', () => {
  it('exposes no secret and no connection string', () => {
    const config = loadConfig({
      ...base,
      EXTERNAL_MODEL_API_KEY: 'sk-super-secret',
    });
    const serialised = JSON.stringify(publicConfig(config));

    expect(serialised).not.toContain('sk-super-secret');
    expect(serialised).not.toContain('postgresql://');
    expect(serialised).not.toMatch(/pw/);
  });
});

describe('web origin (CORS)', () => {
  it('derives from the web port when not set explicitly', () => {
    const config = loadConfig({ ...base, WITNESS_WEB_PORT: '3020' });
    expect(config.webOrigin).toBe('http://localhost:3020');
  });

  it('defaults to port 3000', () => {
    expect(loadConfig({ ...base }).webOrigin).toBe('http://localhost:3000');
  });

  it('honours an explicit origin, for reverse-proxied deployments', () => {
    const config = loadConfig({
      ...base,
      WITNESS_WEB_PORT: '3020',
      WITNESS_WEB_ORIGIN: 'https://witness.gov.example',
    });
    expect(config.webOrigin).toBe('https://witness.gov.example');
  });
});

describe('deployed public addresses', () => {
  it('accepts the independent Witness production domain contract', () => {
    const config = loadConfig({
      ...oidcBase,
      WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
      WITNESS_PUBLIC_URL: 'https://buildwithwitness.com',
      WITNESS_WEB_ORIGIN: 'https://app.buildwithwitness.com',
      WITNESS_WEB_BASE_URL: 'https://app.buildwithwitness.com',
      OIDC_ISSUER: 'https://id.buildwithwitness.com/realms/witness',
      WITNESS_OIDC_REDIRECT_URI: 'https://api.buildwithwitness.com/api/v1/auth/callback',
    });
    expect(config.publicUrl).toBe('https://buildwithwitness.com');
    expect(config.webOrigin).toBe('https://app.buildwithwitness.com');
    expect(config.oidcIssuer).toBe('https://id.buildwithwitness.com/realms/witness');
  });

  it('refuses a deployed profile that never states the product URL', () => {
    const { WITNESS_PUBLIC_URL: _omitted, ...withoutPublicUrl } = oidcBase;
    expect(() =>
      loadConfig({ ...withoutPublicUrl, WITNESS_DEPLOYMENT_PROFILE: 'sovereign' }),
    ).toThrow(/WITNESS_PUBLIC_URL must be set explicitly/);
  });

  it('rejects a malformed independent product URL', () => {
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        WITNESS_PUBLIC_URL: 'buildwithwitness.com',
      }),
    ).toThrow(/WITNESS_PUBLIC_URL is not a valid absolute URL/);
  });

  it('refuses a deployed profile that never states the browser origin', () => {
    const { WITNESS_WEB_ORIGIN: _omitted, ...withoutOrigin } = oidcBase;
    expect(() => loadConfig({ ...withoutOrigin, WITNESS_DEPLOYMENT_PROFILE: 'sovereign' })).toThrow(
      /WITNESS_WEB_ORIGIN must be set explicitly/,
    );
  });

  it('refuses a deployed profile that never states the OIDC redirect URI', () => {
    const { WITNESS_OIDC_REDIRECT_URI: _omitted, ...withoutRedirect } = oidcBase;
    expect(() =>
      loadConfig({ ...withoutRedirect, WITNESS_DEPLOYMENT_PROFILE: 'sovereign' }),
    ).toThrow(/WITNESS_OIDC_REDIRECT_URI must be set explicitly/);
  });

  it('refuses a localhost origin on a deployed instance', () => {
    // The failure this prevents is silent and misattributed: CORS refuses every
    // request from the real frontend, and the browser blames CORS rather than
    // the configuration that was copied from a developer's machine.
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        WITNESS_WEB_ORIGIN: 'https://localhost:3000',
      }),
    ).toThrow(/only reachable from the machine running Witness/);
  });

  it('refuses a plaintext redirect URI on a deployed instance', () => {
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        WITNESS_OIDC_REDIRECT_URI: 'http://pilot.example.org/api/v1/auth/callback',
      }),
    ).toThrow(/must use https/);
  });

  it('refuses a plaintext issuer on a deployed instance', () => {
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        OIDC_ISSUER: 'http://keycloak.example.org/realms/witness',
      }),
    ).toThrow(/must use https/);
  });

  it('reports both addresses at once rather than one restart at a time', () => {
    const { WITNESS_WEB_ORIGIN: _o, WITNESS_OIDC_REDIRECT_URI: _r, ...bare } = oidcBase;
    try {
      loadConfig({ ...bare, WITNESS_DEPLOYMENT_PROFILE: 'sovereign' });
      expect.unreachable('expected a ConfigurationError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as ConfigurationError).problems).toHaveLength(2);
    }
  });

  it('still derives localhost defaults in development', () => {
    const config = loadConfig({ ...base });
    expect(config.webOrigin).toBe('http://localhost:3000');
    expect(config.oidcRedirectUri).toBe('http://localhost:3001/api/v1/auth/callback');
  });
});

describe('web base URL', () => {
  it('defaults to the root of the web origin', () => {
    const config = loadConfig({ ...oidcBase, WITNESS_DEPLOYMENT_PROFILE: 'sovereign' });
    expect(config.webBaseUrl).toBe('https://pilot.example.org/');
  });

  it('carries a sub-path, with the trailing slash the callback redirect needs', () => {
    // Without the trailing slash `new URL('auth/callback', base)` replaces the
    // last segment and the callback lands on somebody else's homepage.
    const config = loadConfig({
      ...oidcBase,
      WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
      WITNESS_WEB_BASE_URL: 'https://pilot.example.org/witness',
    });
    expect(config.webBaseUrl).toBe('https://pilot.example.org/witness/');
    expect(new URL('auth/callback', config.webBaseUrl).toString()).toBe(
      'https://pilot.example.org/witness/auth/callback',
    );
  });

  it('ATTACK — refuses a base URL on a different origin', () => {
    // The callback redirect carries a live session token in its fragment.
    // A base URL pointing elsewhere would be an open redirect that hands it over.
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        WITNESS_WEB_BASE_URL: 'https://attacker.example/witness',
      }),
    ).toThrow(/different origin/i);
  });

  it('refuses a base URL that is not a URL at all', () => {
    expect(() =>
      loadConfig({
        ...oidcBase,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        WITNESS_WEB_BASE_URL: '/witness',
      }),
    ).toThrow(/not a valid absolute URL/i);
  });
});

describe('where backups go', () => {
  const env = {
    WITNESS_ENVIRONMENT_ID: 'pilot',
    WITNESS_BACKUP_STORE_ENDPOINT: 'https://backups.example.org',
    WITNESS_BACKUP_STORE_REGION: 'x',
    WITNESS_BACKUP_STORE_BUCKET: 'backups',
    WITNESS_BACKUP_STORE_ACCESS_KEY_ID: 'sender',
    WITNESS_BACKUP_STORE_SECRET_ACCESS_KEY: 'SYNTHETIC-BACKUP-SECRET',
  };
  const read = (changes: Record<string, string>, profile = 'hybrid') =>
    readBackupStore({ ...env, ...changes }, profile, 'writer');

  it('is a bucket for each period, and everything about it is needed', () => {
    expect(read({}, 'sovereign').config).toMatchObject({
      buckets: { daily: 'backups-daily', weekly: 'backups-weekly', monthly: 'backups-monthly' },
      credentials: { accessKeyId: 'sender' },
    });
    for (const name of Object.keys(env)) {
      if (name === 'WITNESS_BACKUP_STORE_ENDPOINT') continue;
      const { config, problems } = read({ [name]: '' });
      expect(config).toBeNull();
      expect(problems.join()).toContain(name);
    }
    // The sender's do not do for reading.
    const { problems } = readBackupStore(env, 'hybrid', 'reader');
    expect(problems.join()).toContain('WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID');
    expect(problems.join()).not.toContain('SYNTHETIC');
  });

  it.each([
    ['plain http', { WITNESS_BACKUP_STORE_ENDPOINT: 'http://x.example' }, 'https'],
    ['no address', { WITNESS_BACKUP_STORE_ENDPOINT: 'x' }, 'not a URL'],
    ['the archive’s bucket', { WITNESS_SECURITY_ARCHIVE_BUCKET: 'backups-weekly' }, 'else uses'],
    ['the archive’s user', { WITNESS_SECURITY_ARCHIVE_ACCESS_KEY_ID: 'sender' }, 'also used'],
  ])('is refused with %s', (_, changes, why) => {
    expect(read(changes)).toMatchObject({
      config: null,
      problems: [expect.stringContaining(why)],
    });
  });

  it('is not AWS in a sovereign deployment', () => {
    for (const endpoint of ['', 'https://s3.ap-southeast-2.amazonaws.com']) {
      const changes = { WITNESS_BACKUP_STORE_ENDPOINT: endpoint };
      expect(read(changes, 'sovereign').problems.join()).toContain('ADR-0009');
      expect(read(changes).problems).toEqual([]);
    }
  });

  it('is never told to the running service with a way in', () => {
    for (const name of [
      'WITNESS_BACKUP_STORE_SECRET_ACCESS_KEY',
      'WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID',
      'WITNESS_BACKUP_STORE_VERIFIER_ACCESS_KEY_ID',
      'WITNESS_BACKUP_VERIFIER_SIGNING_KEY',
    ]) {
      expect(() => loadConfig({ ...base, [name]: 'x' })).toThrow(/WITNESS_BACKUP_STORE_/u);
    }
  });

  it('is verified by somebody whose key production does not have', () => {
    const { WITNESS_SECURITY_ARCHIVE_SIGNING_KEY } = archiveBase;
    const verifier = keyOf('ed25519');
    const keys = { WITNESS_BACKUP_VERIFIER_KEYS: publicOf(verifier) };
    expect(readReceiptKeys(keys)).toEqual({ keys: [publicOf(verifier)], problems: [] });
    for (const [changes, why] of [
      [{ WITNESS_BACKUP_VERIFIER_KEYS: '' }, 'must be set'],
      [{ WITNESS_BACKUP_VERIFIER_KEYS: 'x' }, 'not a public key'],
      [{ WITNESS_BACKUP_VERIFIER_SIGNING_KEY: verifier }, 'on another machine'],
      [
        {
          WITNESS_SECURITY_ARCHIVE_SIGNING_KEY,
          WITNESS_BACKUP_VERIFIER_KEYS: publicOf(WITNESS_SECURITY_ARCHIVE_SIGNING_KEY),
        },
        'proves nothing',
      ],
    ] as const) {
      const refused = readReceiptKeys({ ...keys, ...changes });
      expect(refused).toEqual({ keys: [], problems: [expect.stringContaining(why)] });
    }

    const signing = { WITNESS_BACKUP_VERIFIER_SIGNING_KEY: verifier };
    expect(readReceiptSigning(signing).config?.keys).toEqual([publicOf(verifier)]);
    // Those it replaced are still believed.
    const before = { WITNESS_BACKUP_VERIFIER_KEYS: publicOf(checkpointSigningKey) };
    expect(readReceiptSigning({ ...signing, ...before }).config?.keys).toHaveLength(2);
    expect(readReceiptSigning({}).config).toBeNull();
    expect(readReceiptSigning({ WITNESS_BACKUP_VERIFIER_SIGNING_KEY: 'x' }).config).toBeNull();
    expect(readBackupStore(env, 'hybrid', 'verifier').problems.join()).toContain(
      'WITNESS_BACKUP_STORE_VERIFIER_ACCESS_KEY_ID',
    );
  });
});

describe('security archive', () => {
  const deployed = (changes: NodeJS.ProcessEnv, profile = 'hybrid') =>
    loadConfig({ ...oidcBase, WITNESS_DEPLOYMENT_PROFILE: profile, ...changes });

  it('is required wherever there are real accounts, and says nothing in development', () => {
    expect(loadConfig({ ...base }).securityArchive).toBeNull();
    const { securityArchive } = deployed({});
    expect(securityArchive).toMatchObject({
      environment: 'production',
      maxLagMinutes: 15,
      target: { kind: 's3', bucket: 'witness-security' },
    });
    // Its own key is always trusted.
    expect(securityArchive?.trustedKeys).toHaveLength(1);
    for (const name of Object.keys(archiveBase)) {
      // AWS needs no endpoint.
      if (name === 'WITNESS_SECURITY_ARCHIVE_ENDPOINT') continue;
      expect(() => deployed({ [name]: '' }), name).toThrow(name);
    }
  });

  it.each([
    ['a key of another type', { WITNESS_SECURITY_ARCHIVE_SIGNING_KEY: keyOf('x25519') }, 'Ed25519'],
    ['a public key that is none', { WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS: 'x' }, 'public key'],
    ['no limit', { WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES: '100000' }, 'from 2 to 60'],
    ['a name with a path in it', { WITNESS_ENVIRONMENT_ID: '../other' }, 'lower-case'],
    ['a folder on the host', { WITNESS_SECURITY_ARCHIVE_KIND: 'directory' }, 'rehearsal-'],
    ['an endpoint that is no address', { WITNESS_SECURITY_ARCHIVE_ENDPOINT: 's3' }, 'not a URL'],
    ['plain http', { WITNESS_SECURITY_ARCHIVE_ENDPOINT: 'http://x.example' }, 'https'],
    [
      'the bucket of the service itself',
      { WITNESS_SECURITY_ARCHIVE_BUCKET: 'media', S3_BUCKET_MEDIA: 'media' },
      'one of its own',
    ],
    [
      'credentials that only a recovery may have',
      {
        WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID: 'x',
        WITNESS_SECURITY_ARCHIVE_RECOVERY_SECRET_ACCESS_KEY: 'x',
      },
      'only for the commands that recover',
    ],
    [
      'a checkpoint key that the service could sign with itself',
      {
        WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS: publicOf(
          archiveBase.WITNESS_SECURITY_ARCHIVE_SIGNING_KEY,
        ),
      },
      'a key of the service itself',
    ],
    [
      'the key that signs checkpoints',
      { WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY: checkpointSigningKey },
      'belongs to whoever looks after the archive',
    ],
    ['nobody to tell', { WITNESS_OPERATOR_ALERT_EMAIL: '' }, 'somebody has to hear of it'],
    ['two to tell', { WITNESS_OPERATOR_ALERT_EMAIL: 'a@x.org,b@x.org' }, 'not one email address'],
  ])('refuses %s', (_, changes, reason) => {
    expect(() => deployed(changes)).toThrow(reason);
  });

  it('stays inside the boundary of a sovereign deployment', () => {
    expect(deployed({}, 'sovereign').securityArchive).not.toBeNull();
    for (const endpoint of [
      '',
      'https://s3.ap-southeast-2.amazonaws.com',
      'https://S3.AMAZONAWS.COM./bucket',
      'https://archive.example.org@s3.amazonaws.com.cn',
      'https://s3.dualstack.ap-southeast-2.api.aws',
    ]) {
      const changes = { WITNESS_SECURITY_ARCHIVE_ENDPOINT: endpoint };
      expect(() => deployed(changes, 'sovereign')).toThrow('ADR-0009');
    }
    // By the host, and not by what else is in the address.
    const own = { WITNESS_SECURITY_ARCHIVE_ENDPOINT: 'https://amazonaws.com.example.org/x' };
    expect(deployed(own, 'sovereign').securityArchive).not.toBeNull();
  });

  it('has settings for its keeper that are nothing the service has', () => {
    const { WITNESS_ENVIRONMENT_ID, WITNESS_SECURITY_ARCHIVE_SIGNING_KEY } = archiveBase;
    const keeper = {
      WITNESS_ENVIRONMENT_ID,
      WITNESS_SECURITY_ARCHIVE_ENDPOINT: 'https://archive.example.org',
      WITNESS_SECURITY_ARCHIVE_REGION: 'ap-southeast-2',
      WITNESS_SECURITY_ARCHIVE_BUCKET: 'witness-security',
      WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS: publicOf(WITNESS_SECURITY_ARCHIVE_SIGNING_KEY),
      WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY: checkpointSigningKey,
      WITNESS_SECURITY_ARCHIVE_INSPECTOR_ACCESS_KEY_ID: 'keeper',
      WITNESS_SECURITY_ARCHIVE_INSPECTOR_SECRET_ACCESS_KEY: 'x',
    };
    const problems = (changes: NodeJS.ProcessEnv) =>
      readArchiveInspection({ ...keeper, ...changes }, 'sovereign').problems.join(' ');
    expect(readArchiveInspection(keeper, 'sovereign').config).toMatchObject({
      checkpointKeys: [publicOf(checkpointSigningKey)],
      target: { credentials: { accessKeyId: 'keeper' } },
    });
    expect(problems({ WITNESS_SECURITY_ARCHIVE_SIGNING_KEY })).toContain('belongs to the service');
    const same = {
      WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY: WITNESS_SECURITY_ARCHIVE_SIGNING_KEY,
    };
    expect(problems(same)).toContain('must not be one that the service signs with');
    expect(problems({ WITNESS_SECURITY_ARCHIVE_ENDPOINT: '' })).toContain('ADR-0009');
  });

  it('says what is on record only to whoever may read all of it', () => {
    const { WITNESS_SECURITY_ARCHIVE_SIGNING_KEY, ...service } = archiveBase;
    const recovery = {
      ...service,
      WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS: publicOf(WITNESS_SECURITY_ARCHIVE_SIGNING_KEY),
      WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID: 'recovery',
      WITNESS_SECURITY_ARCHIVE_RECOVERY_SECRET_ACCESS_KEY: 'SYNTHETIC-RECOVERY',
    };
    const problems = (changes: NodeJS.ProcessEnv) =>
      readArchiveRecords({ ...recovery, ...changes }, 'hybrid').problems.join(' ');
    expect(readArchiveRecords(recovery, 'hybrid').config).toMatchObject({
      trustedKeys: [publicOf(WITNESS_SECURITY_ARCHIVE_SIGNING_KEY)],
      target: { credentials: { accessKeyId: 'recovery' } },
    });
    // On the host itself, the key that signs says the same.
    const own = { WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS: '', WITNESS_SECURITY_ARCHIVE_SIGNING_KEY };
    expect(problems(own)).toBe('');
    expect(problems({ WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS: '' })).toContain('public keys');
    expect(problems({ WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS: '' })).toContain('CHECKPOINT_KEYS');
    expect(
      problems({
        WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS: publicOf(WITNESS_SECURITY_ARCHIVE_SIGNING_KEY),
      }),
    ).toContain('a key of the service itself');
    // Its own can only add, and see one that it can name.
    expect(problems({ WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID: '' })).toContain('RECOVERY');
  });

  it('never shows a secret, not even in what it refuses', () => {
    const config = deployed({});
    expect(JSON.stringify(publicConfig(config))).not.toContain('SYNTHETIC');
    try {
      deployed({ WITNESS_ENVIRONMENT_ID: '' });
    } catch (error) {
      expect(String(error)).not.toContain('SYNTHETIC');
    }
    expect(recoveryCredentials({})).toBeNull();
  });
});

describe('where copies of stored files go', () => {
  const env = {
    WITNESS_ENVIRONMENT_ID: 'pilot',
    WITNESS_BACKUP_STORE_ENDPOINT: 'https://backups.example.org',
    WITNESS_BACKUP_STORE_REGION: 'x',
    WITNESS_BACKUP_STORE_BUCKET: 'backups',
    WITNESS_BACKUP_STORE_ACCESS_KEY_ID: 'sender',
    WITNESS_BACKUP_STORE_SECRET_ACCESS_KEY: 'x',
  };
  const files = {
    S3_ENDPOINT: 'https://files.example.org',
    S3_ACCESS_KEY_ID: 'service',
    S3_SECRET_ACCESS_KEY: 'x',
    S3_BUCKET_MEDIA: 'media',
    S3_BUCKET_DOCUMENTS: 'documents',
    ALLOW_OBJECT_STORAGE_EGRESS: 'true',
  };

  it('is a bucket of their own, and never the one the files are in', () => {
    expect(readFileCopyStore(env, 'hybrid', 'writer').config?.bucket).toBe('backups-files');
    const same = { ...env, S3_BUCKET_MEDIA: 'backups-files' };
    expect(readFileCopyStore(same, 'hybrid', 'writer')).toMatchObject({
      config: null,
      problems: [expect.stringContaining('something else uses')],
    });
    const oneKey = { ...env, ...files, S3_ACCESS_KEY_ID: 'sender' };
    expect(readFileCopyStore(oneKey, 'hybrid', 'writer').config).toBeNull();
    expect(
      readFileCopyStore(
        { ...env, WITNESS_BACKUP_STORE_ENDPOINT: '' },
        'sovereign',
        'writer',
      ).problems.join(),
    ).toContain('ADR-0009');
  });

  it('is asked only where the service itself keeps files outside the database', () => {
    for (const [changes, profile] of [
      [{}, 'hybrid'],
      [{}, 'sovereign'],
      [{ ALLOW_OBJECT_STORAGE_EGRESS: 'false' }, 'hybrid'],
      [{ S3_ENDPOINT: '', S3_ACCESS_KEY_ID: '', S3_SECRET_ACCESS_KEY: '' }, 'hybrid'],
    ] as const) {
      const settings = {
        ...{ ...files, ...changes },
        ...{ DATABASE_URL: base.DATABASE_URL, WITNESS_DEPLOYMENT_PROFILE: 'development' },
      };
      const service = profile === 'hybrid' && loadConfig(settings).objectStorageEnabled;
      expect(readFileStore(settings, profile) !== null).toBe(service);
    }
  });

  it('has them copied again after a number of days that makes sense', () => {
    expect(fileRecopyDays({})).toBe(365);
    expect(fileRecopyDays({ WITNESS_FILE_RECOPY_DAYS: '180' })).toBe(180);
    for (const days of ['0', '29', '1.5', 'x', '3651']) {
      expect(fileRecopyDays({ WITNESS_FILE_RECOPY_DAYS: days })).toBeNull();
    }
  });

  it('reads every stored file again within a month, and no more than a limit a night', () => {
    expect(fileVerification({})).toEqual({ days: 30, limitBytes: 10_240 * 1024 * 1024 });
    const set = { WITNESS_FILE_VERIFY_DAYS: '7', WITNESS_FILE_VERIFY_LIMIT_MB: '512' };
    expect(fileVerification(set)).toEqual({ days: 7, limitBytes: 512 * 1024 * 1024 });
    for (const wrong of ['0', '-1', '1.5', '181', 'never']) {
      expect(fileVerification({ WITNESS_FILE_VERIFY_DAYS: wrong })).toBeNull();
    }
    for (const wrong of ['0', 'all', '1e9']) {
      expect(fileVerification({ WITNESS_FILE_VERIFY_LIMIT_MB: wrong })).toBeNull();
    }
  });
});
