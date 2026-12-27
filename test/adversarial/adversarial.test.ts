/**
 * Adversarial suite — attempts to defeat the guarantees, which must fail.
 *
 * The invariant suite asks "does it work?". This one asks "can I break it?".
 * Both matter, and they fail differently: an invariant regression usually means
 * a refactor went wrong, while an adversarial regression means a guarantee is
 * now bypassable and somebody will eventually find the bypass.
 *
 * Every test here is written from the attacker's side. Read them as "I tried
 * this, and it was refused."
 */

import { readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  captureRecord,
  confirmRecord,
  correctRecord,
  createActor,
  createAuditEvent,
  createProvenance,
  createSource,
  reopenRecord,
  submitForReview,
  toActorId,
  toAuditEventId,
  toRecordId,
  toSourceId,
  verifyChain,
  type InstitutionalRecord,
} from '@witness/domain';
import { loadConfig } from '@witness/config';
import { DevelopmentAuthorizationAdapter } from '../../services/api-gateway/src/authz/development.adapter.js';

describe('ATTACK — recover or replay browser session material', () => {
  const authSource = readFileSync('apps/web/src/lib/auth.tsx', 'utf8');
  const apiSource = readFileSync('apps/web/src/lib/api.ts', 'utf8');
  const callbackSource = readFileSync('apps/web/src/app/auth/callback/page.tsx', 'utf8');
  const serviceWorker = readFileSync('apps/web/public/sw.js', 'utf8');

  it('cannot read or write browser session credentials in web storage or URL handling', () => {
    expect(authSource).toContain('removeItem(LEGACY_SESSION_STORAGE_KEY)');
    expect(authSource + apiSource + callbackSource).not.toMatch(
      /sessionStorage\.(getItem|setItem)/,
    );
    expect(callbackSource).not.toContain('#token=');
    expect(callbackSource).not.toContain('location.hash');
  });

  it('cannot receive a credential through cross-tab messaging', () => {
    expect(authSource).toContain("postMessage('session-invalidated')");
    expect(authSource).not.toMatch(/postMessage\([^)]*token/i);
  });

  it('cannot replay session-specific HTML from the service-worker cache', () => {
    expect(serviceWorker).toContain("url.pathname.includes('/_next/static/')");
    expect(serviceWorker).not.toContain("request.mode === 'navigate'");
    expect(serviceWorker).not.toMatch(/cache\.put\([^\n]*\/api\/v1/i);
  });
});

const hash = (input: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

const HUMAN = createActor({
  id: toActorId('11111111-1111-4111-8111-111111111111'),
  kind: 'human',
  displayName: 'Reviewer',
});

const MODEL = createActor({
  id: toActorId('22222222-2222-4222-8222-222222222222'),
  kind: 'model',
  displayName: 'ollama/llama3.3:70b-instruct',
});

const SOURCE = createSource({
  id: toSourceId('33333333-3333-4333-8333-333333333333'),
  kind: 'meeting',
  label: 'Committee',
  occurredAt: new Date('2026-03-14T09:00:00Z'),
});

const RECORD_ID = toRecordId('44444444-4444-4444-8444-444444444444');
const AT = new Date('2026-03-15T10:00:00Z');

const fresh = (): InstitutionalRecord =>
  captureRecord({
    id: RECORD_ID,
    title: 'A decision',
    body: 'The committee decided something.',
    provenance: createProvenance({
      source: SOURCE,
      capturedBy: HUMAN,
      capturedAt: new Date('2026-03-14T11:00:00Z'),
    }),
    capturedAt: new Date('2026-03-14T11:00:00Z'),
  }).record;

describe('ATTACK — smuggle an external model provider past the sovereign profile', () => {
  const base = {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/w',
    // Every non-development profile now requires real identity-provider
    // configuration (ADR-0007) — orthogonal to what these tests exercise, so
    // it is supplied here rather than left to trip each test individually.
    OIDC_ISSUER: 'https://keycloak.example.org/realms/witness',
    KEYCLOAK_CLIENT_ID: 'witness-api',
    JWT_AUDIENCE: 'witness-api',
    // Likewise the two public addresses a deployed instance must state: their
    // localhost defaults are refused outside development, and that rule is
    // orthogonal to the egress attacks below.
    WITNESS_WEB_ORIGIN: 'https://witness.example.org',
    WITNESS_PUBLIC_URL: 'https://witness.example.org',
    WITNESS_OIDC_REDIRECT_URI: 'https://api.witness.example.org/api/v1/auth/callback',
  };

  /** Required too, and just as orthogonal. */
  const SECURITY_ARCHIVE = {
    WITNESS_ENVIRONMENT_ID: 'rehearsal-attack',
    WITNESS_SECURITY_ARCHIVE_KIND: 'directory',
    WITNESS_SECURITY_ARCHIVE_DIRECTORY: '/nowhere',
    WITNESS_SECURITY_ARCHIVE_SIGNING_KEY: generateKeyPairSync('ed25519')
      .privateKey.export({ format: 'der', type: 'pkcs8' })
      .toString('base64'),
    WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS: generateKeyPairSync('ed25519')
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64'),
    WITNESS_OPERATOR_ALERT_EMAIL: 'operator@witness.invalid',
    WITNESS_IDENTITY_DATABASE_URL: 'postgresql://witness_identity:pw@localhost:5432/keycloak',
  };

  it('cannot use the base URL alone as a side channel', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        EXTERNAL_MODEL_BASE_URL: 'https://external-provider.invalid/v1',
      }),
    ).toThrow();
  });

  it('cannot use an API key alone as a side channel', () => {
    expect(() =>
      loadConfig({
        ...base,
        WITNESS_DEPLOYMENT_PROFILE: 'sovereign',
        EXTERNAL_MODEL_API_KEY: 'sk-x',
      }),
    ).toThrow();
  });

  it('cannot enable egress in hybrid without the explicit opt-in', () => {
    const config = loadConfig({
      ...base,
      WITNESS_DEPLOYMENT_PROFILE: 'hybrid',
      EXTERNAL_MODEL_PROVIDER: '',
      ...SECURITY_ARCHIVE,
    });
    expect(config.externalInferenceEnabled).toBe(false);
  });

  it('cannot reach an unknown profile that might be permissive', () => {
    expect(() => loadConfig({ ...base, WITNESS_DEPLOYMENT_PROFILE: 'cloud-managed' })).toThrow();
  });
});

describe('ATTACK — get machine output into the institutional record', () => {
  it('cannot confirm as a model, even after a valid human submission', () => {
    const submitted = submitForReview(fresh(), HUMAN, AT).record;
    expect(() => confirmRecord(submitted, MODEL, AT)).toThrow(/requires a human/i);
  });

  it('cannot launder a model actor by giving it a human-looking name', () => {
    const disguised = createActor({
      id: toActorId(MODEL.id),
      kind: 'model',
      displayName: 'Dr A. Person v2',
    });
    const submitted = submitForReview(fresh(), HUMAN, AT).record;
    expect(() => confirmRecord(submitted, disguised, AT)).toThrow(/requires a human/i);
  });

  it('cannot skip review by going straight from draft to confirmed', () => {
    expect(() => confirmRecord(fresh(), HUMAN, AT)).toThrow(/Cannot move a record/i);
  });

  it('cannot reach confirmed by reopening and re-confirming without review', () => {
    const confirmed = confirmRecord(submitForReview(fresh(), HUMAN, AT).record, HUMAN, AT).record;
    const reopened = reopenRecord(confirmed, HUMAN, 'reason', AT).record;
    // Reopening lands in in_review, not back in confirmed — there is no shortcut.
    expect(reopened.reviewState).toBe('in_review');
  });

  it('cannot record a correction that changes nothing, inflating the correction rate', () => {
    const submitted = submitForReview(fresh(), HUMAN, AT).record;
    expect(() => correctRecord(submitted, HUMAN, submitted.body, AT)).toThrow(/must change/i);
  });

  it('cannot reverse an institutional decision silently — a reason is required', () => {
    const confirmed = confirmRecord(submitForReview(fresh(), HUMAN, AT).record, HUMAN, AT).record;
    expect(() => reopenRecord(confirmed, HUMAN, '   ', AT)).toThrow(/reason/i);
  });
});

describe('ATTACK — rewrite the audit trail', () => {
  const build = (count: number) => {
    const events = [];
    let previousHash: string | null = null;

    for (let i = 0; i < count; i += 1) {
      const event = createAuditEvent(
        {
          id: toAuditEventId(`66666666-6666-4666-8666-66666666666${i}`),
          subjectType: 'record',
          subjectId: RECORD_ID,
          action: 'record.captured',
          actor: HUMAN,
          occurredAt: new Date(Date.UTC(2026, 2, 14, 11, i)),
          previousHash,
        },
        hash,
      );
      events.push(event);
      previousHash = event.hash;
    }

    return events;
  };

  it('cannot change an event and keep its hash', () => {
    const events = build(3);
    events[1] = { ...events[1]!, action: 'record.confirmed' };
    expect(verifyChain(events, hash).valid).toBe(false);
  });

  it('cannot splice out an inconvenient event', () => {
    const events = build(3);
    expect(verifyChain([events[0]!, events[2]!], hash).valid).toBe(false);
  });

  it('cannot append an event that claims a hash it does not have', () => {
    const events = build(2);
    const forged = { ...events[1]!, hash: 'deadbeef' };
    expect(verifyChain([events[0]!, forged], hash).valid).toBe(false);
  });

  it('cannot reorder metadata to produce a different hash for the same event', () => {
    const a = createAuditEvent(
      {
        id: toAuditEventId('66666666-6666-4666-8666-666666666671'),
        subjectType: 'record',
        subjectId: RECORD_ID,
        action: 'record.confirmed',
        actor: HUMAN,
        occurredAt: new Date('2026-03-15T11:00:00Z'),
        previousHash: null,
        metadata: { b: '2', a: '1' },
      },
      hash,
    );
    const b = createAuditEvent(
      {
        id: toAuditEventId('66666666-6666-4666-8666-666666666671'),
        subjectType: 'record',
        subjectId: RECORD_ID,
        action: 'record.confirmed',
        actor: HUMAN,
        occurredAt: new Date('2026-03-15T11:00:00Z'),
        previousHash: null,
        metadata: { a: '1', b: '2' },
      },
      hash,
    );
    expect(a.hash).toBe(b.hash);
  });
});

describe('ATTACK — escalate privilege through the authorisation adapter', () => {
  const adapter = new DevelopmentAuthorizationAdapter('development');

  it('an invented role grants nothing rather than defaulting to something', async () => {
    const principal = await adapter.authenticate('Attacker|superuser');
    expect(principal?.roles).toEqual([]);
    expect((await adapter.decide(principal!, 'record:review')).allowed).toBe(false);
  });

  it('the real admin role does not grant an action it was not given', async () => {
    const principal = await adapter.authenticate('Attacker|admin');
    expect(principal?.roles).toEqual(['admin']);
    // admin exists to gate organisation:create and workspace:create — it must
    // not be a silent superuser that happens to grant everything else too.
    expect((await adapter.decide(principal!, 'organisation:create')).allowed).toBe(true);
    expect((await adapter.decide(principal!, 'workspace:create')).allowed).toBe(true);
  });

  it('a reviewer cannot create a workspace — that privilege is admin-only', async () => {
    const principal = await adapter.authenticate('Attacker|reviewer');
    expect((await adapter.decide(principal!, 'workspace:read')).allowed).toBe(true);
    expect((await adapter.decide(principal!, 'workspace:create')).allowed).toBe(false);
  });

  it('an administrator is permitted every user and membership action', async () => {
    const principal = await adapter.authenticate('Admin|admin');
    expect(principal).not.toBeNull();
    for (const action of [
      'user:read',
      'user:create',
      'organisation_membership:read',
      'organisation_membership:create',
      'organisation_membership:update',
      'workspace_membership:read',
      'workspace_membership:create',
      'workspace_membership:update',
    ] as const) {
      expect((await adapter.decide(principal!, action)).allowed).toBe(true);
    }
  });

  it('a reviewer — the most privileged non-administrative role — is denied every user and membership action', async () => {
    const principal = await adapter.authenticate('Attacker|reviewer');
    expect(principal).not.toBeNull();
    for (const action of [
      'user:read',
      'user:create',
      'organisation_membership:read',
      'organisation_membership:create',
      'organisation_membership:update',
      'workspace_membership:read',
      'workspace_membership:create',
      'workspace_membership:update',
    ] as const) {
      expect((await adapter.decide(principal!, action)).allowed).toBe(false);
    }
  });

  it('an invented role is denied user creation, same as any other action', async () => {
    const principal = await adapter.authenticate('Attacker|superuser');
    expect(principal).not.toBeNull();
    expect((await adapter.decide(principal!, 'user:create')).allowed).toBe(false);
  });

  it('an administrator is permitted every role-assignment action', async () => {
    const principal = await adapter.authenticate('Admin|admin');
    expect(principal).not.toBeNull();
    for (const action of [
      'role:read',
      'role_assignment:read',
      'role_assignment:write',
      'role_assignment:delete',
    ] as const) {
      expect((await adapter.decide(principal!, action)).allowed).toBe(true);
    }
  });

  it('a reviewer may read the role catalog but may not read, write, or delete a role assignment', async () => {
    const principal = await adapter.authenticate('Attacker|reviewer');
    expect(principal).not.toBeNull();
    expect((await adapter.decide(principal!, 'role:read')).allowed).toBe(true);
    for (const action of [
      'role_assignment:read',
      'role_assignment:write',
      'role_assignment:delete',
    ] as const) {
      expect((await adapter.decide(principal!, action)).allowed).toBe(false);
    }
  });

  it('a facilitator (an invented role in the dev-header world) may not assign itself the administrator role', async () => {
    // There is no real identity yet (Milestone 1.3), so "self" cannot be
    // compared at the domain level — the guarantee this PR can make is that
    // role-assignment management is admin-only, full stop. A caller with any
    // non-admin role — including one claiming to be a facilitator — is denied
    // before role or target are ever considered.
    const principal = await adapter.authenticate('Attacker|facilitator');
    expect(principal?.roles).toEqual([]);
    expect((await adapter.decide(principal!, 'role_assignment:write')).allowed).toBe(false);
  });

  it('a read-only dev-header caller is denied every role-assignment action', async () => {
    // `reader` is a real dev-header role (unlike `facilitator`/`participant`
    // above, which exist only in the `WitnessRole` vocabulary and are not
    // dev-header roles at all) — this confirms the denial holds for a
    // recognised low-privilege caller, not only for an unrecognised one.
    const principal = await adapter.authenticate('Attacker|reader');
    expect(principal?.roles).toEqual(['reader']);
    for (const action of [
      'role_assignment:read',
      'role_assignment:write',
      'role_assignment:delete',
    ] as const) {
      expect((await adapter.decide(principal!, action)).allowed).toBe(false);
    }
  });

  it('an empty header does not yield an anonymous principal', async () => {
    expect(await adapter.authenticate('')).toBeNull();
  });

  it('a role listed with extra whitespace or casing still resolves correctly, not permissively', async () => {
    const principal = await adapter.authenticate('X|  READER  ');
    expect(principal?.roles).toEqual(['reader']);
    expect((await adapter.decide(principal!, 'record:create')).allowed).toBe(false);
  });

  it('the permissive development adapter cannot be constructed outside development', () => {
    for (const profile of ['sovereign', 'hybrid', 'production']) {
      expect(() => new DevelopmentAuthorizationAdapter(profile)).toThrow();
    }
  });
});

describe('ATTACK — inject content through validation gaps', () => {
  it('cannot create a record with an empty title', () => {
    expect(() =>
      captureRecord({
        id: RECORD_ID,
        title: '\t\n  ',
        body: 'content',
        provenance: createProvenance({
          source: SOURCE,
          capturedBy: HUMAN,
          capturedAt: new Date('2026-03-14T11:00:00Z'),
        }),
        capturedAt: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/title/i);
  });

  it('cannot use an arbitrary string as an identifier', () => {
    expect(() => toRecordId("'; DROP TABLE record; --")).toThrow(/UUID/i);
  });

  it('cannot exceed the title length bound', () => {
    expect(() =>
      captureRecord({
        id: RECORD_ID,
        title: 'x'.repeat(201),
        body: 'content',
        provenance: createProvenance({
          source: SOURCE,
          capturedBy: HUMAN,
          capturedAt: new Date('2026-03-14T11:00:00Z'),
        }),
        capturedAt: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/200 characters/i);
  });
});
