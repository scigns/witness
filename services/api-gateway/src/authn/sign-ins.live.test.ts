/**
 * A second sign-in, against real PostgreSQL and the real sign-in round trip:
 * only the identity provider is the development double. Skips itself when
 * DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { PrismaService } from '../infrastructure/prisma.service.js';
import { AuthenticationService } from './authentication.service.js';
import { DevelopmentIdentityProviderAdapter } from './development-identity-provider.adapter.js';
import type { VerifiedIdentity } from './identity-provider.port.js';
import { SessionService } from './session.service.js';
import { SignInsService } from './sign-ins.service.js';

const REDIRECT_URI = 'http://localhost:3001/api/v1/auth/callback';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') return null;
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch {
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

describe.skipIf(prisma === null)('sign-ins on one’s own account (live)', () => {
  const db = prisma!;
  const provider = new DevelopmentIdentityProviderAdapter('development', 'http://localhost', '');
  const sessions = new SessionService(db);
  const authentication = new AuthenticationService(db, provider, sessions, REDIRECT_URI, 60);
  const signIns = new SignInsService(db);
  const userIds: string[] = [];

  /** What the provider says instead, for one test. */
  let claims: Partial<VerifiedIdentity> = {};
  const verify = provider.verifyIdToken.bind(provider);
  provider.verifyIdToken = async (token, nonce) => ({ ...(await verify(token, nonce)), ...claims });

  beforeEach(() => {
    claims = {};
  });

  afterAll(async () => {
    await db.authSession.deleteMany({ where: { userId: { in: userIds } } });
    await db.identityLink.deleteMany({ where: { userId: { in: userIds } } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.$disconnect();
  });

  const address = () => `sign-in-${randomUUID()}@example.org`;

  async function invited(email = address()): Promise<{ id: string; email: string }> {
    const id = randomUUID();
    await db.user.create({
      data: {
        id,
        email,
        displayName: 'Ana',
        accountState: 'invited',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    userIds.push(id);
    return { id, email };
  }

  /** The person goes to the provider, proves who they are there, and comes back. */
  async function goAndProve(redirectUrl: string, email: string, token: string | null = null) {
    const url = new URL(redirectUrl);
    const code = provider.registerAuthorizationAttempt({
      nonce: url.searchParams.get('nonce')!,
      codeChallenge: url.searchParams.get('code_challenge')!,
      redirectUri: REDIRECT_URI,
      subject: `subject-of-${email}`,
      email,
      name: 'Ana',
    });
    return authentication.handleCallback(code, url.searchParams.get('state')!, token);
  }

  async function signIn(email: string): Promise<string> {
    const { redirectUrl } = await authentication.startLogin();
    const { token } = await goAndProve(redirectUrl, email);
    if (token === null) throw new Error('nobody was signed in');
    return token;
  }

  async function add(userId: string, token: string | null, email: string): Promise<string> {
    const { redirectUrl } = await authentication.startLogin('login', undefined, userId);
    const result = await goAndProve(redirectUrl, email, token);
    expect(result.token).toBeNull();
    return result.returnPath.replace('/profile?signIn=', '');
  }

  /** Ana, signed in with her work address, with a home one added. */
  async function withTwo() {
    const work = await invited();
    const home = address();
    const atWork = await signIn(work.email);
    expect(await add(work.id, atWork, home)).toBe('added');
    return { id: work.id, work: work.email, home, atWork };
  }

  const linkOf = async (userId: string, email: string) =>
    (await db.identityLink.findFirstOrThrow({ where: { userId, email } })).id;

  it('lets the second sign-in open the same account, and the first be removed for good', async () => {
    const { id, work, home, atWork } = await withTwo();
    const lateAtWork = await authentication.startLogin();
    const atHome = await signIn(home);
    expect(await sessions.resolveUserId(atHome)).toBe(id);

    const view = await signIns.list(id, atHome);
    expect(view.confirmed).toBe(true);
    expect(view.signIns.map((s) => [s.email, s.current])).toEqual([
      [work, false],
      [home, true],
    ]);

    const left = await signIns.remove(id, atHome, await linkOf(id, work));
    expect(left.signIns.map((s) => s.email)).toEqual([home]);

    // The old employer still has the mailbox, and so the password.
    expect(await sessions.resolveUserId(atWork)).toBeNull();
    await expect(goAndProve(lateAtWork.redirectUrl, work)).rejects.toMatchObject({
      reason: 'unknown_identity',
    });
    expect(await sessions.resolveUserId(atHome)).toBe(id);

    const history = await db.auditEvent.findMany({
      where: { subjectType: 'user', subjectId: id, action: { startsWith: 'identity_link.' } },
      orderBy: { sequence: 'asc' },
    });
    expect(history.map((e) => e.action)).toEqual([
      'identity_link.created',
      'identity_link.removed',
    ]);
    expect(JSON.stringify(history.map((e) => e.metadata))).not.toContain(home);
  });

  it('keeps the sign-in in use, so nobody locks themselves out', async () => {
    const { id, work, home, atWork } = await withTwo();
    await expect(signIns.remove(id, atWork, await linkOf(id, work))).rejects.toMatchObject({
      response: { error: { code: 'SIGN_IN_IN_USE' } },
    });
    const atHome = await signIn(home);
    await expect(signIns.remove(id, atHome, await linkOf(id, home))).rejects.toMatchObject({
      response: { error: { code: 'SIGN_IN_IN_USE' } },
    });
    expect(await db.identityLink.count({ where: { userId: id } })).toBe(2);
  });

  it('leaves one when two sessions each remove the other’s sign-in at once', async () => {
    const { id, work, home, atWork } = await withTwo();
    const atHome = await signIn(home);
    const [workLink, homeLink] = [await linkOf(id, work), await linkOf(id, home)];
    const results = await Promise.allSettled([
      signIns.remove(id, atWork, homeLink),
      signIns.remove(id, atHome, workLink),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await db.identityLink.count({ where: { userId: id } })).toBe(1);
  });

  it.each([
    ['old', new Date(Date.now() - 11 * 60_000)],
    ['unknown', null],
  ])('changes nothing when the last proof of who it is is %s', async (_which, authenticatedAt) => {
    const { id, work, home } = await withTwo();
    claims = { authenticatedAt };
    const atHome = await signIn(home);
    expect((await signIns.list(id, atHome)).confirmed).toBe(false);
    const refused = { response: { error: { code: 'CONFIRM_IT_IS_YOU' } } };
    await expect(signIns.assertConfirmed(id, atHome)).rejects.toMatchObject(refused);
    await expect(signIns.remove(id, atHome, await linkOf(id, work))).rejects.toMatchObject(refused);
    expect(await db.identityLink.count({ where: { userId: id } })).toBe(2);
  });

  it('refuses a sign-in that was remembered and not proved', async () => {
    const { id, email } = await invited();
    const token = await signIn(email);
    claims = { authenticatedAt: new Date(Date.now() - 2 * 60_000) };
    expect(await add(id, token, address())).toBe('not_confirmed');
    claims = { authenticatedAt: null };
    expect(await add(id, token, address())).toBe('not_confirmed');
    claims = { emailVerified: false };
    expect(await add(id, token, address())).toBe('unverified');
    expect(await db.identityLink.count({ where: { userId: id } })).toBe(1);
  });

  it('adds nothing unless the browser holds a live session of whoever began', async () => {
    const attacker = await invited();
    const atAttacker = await signIn(attacker.email);
    const victim = await invited();
    const atVictim = await signIn(victim.email);

    // A link the attacker began, opened by the victim or by somebody signed out.
    expect(await add(attacker.id, atVictim, address())).toBe('signed_out');
    expect(await add(attacker.id, null, address())).toBe('signed_out');

    // A session that ended while they were away.
    const { redirectUrl } = await authentication.startLogin('login', undefined, attacker.id);
    await sessions.revoke(atAttacker);
    const back = await goAndProve(redirectUrl, address(), atAttacker);
    expect(back.returnPath).toBe('/profile?signIn=signed_out');

    // An account suspended in the meantime.
    await db.user.update({ where: { id: victim.id }, data: { accountState: 'suspended' } });
    expect(await add(victim.id, atVictim, address())).toBe('signed_out');

    expect(await db.identityLink.count({ where: { userId: attacker.id } })).toBe(1);
    expect(await db.identityLink.count({ where: { userId: victim.id } })).toBe(1);
  });

  it('never moves a sign-in between accounts, or takes one that is waiting for somebody', async () => {
    const { id, home, atWork } = await withTwo();
    const other = await invited();
    const atOther = await signIn(other.email);
    const waiting = await invited();

    expect(await add(id, atWork, home)).toBe('already_yours');
    expect(await add(other.id, atOther, home)).toBe('taken');
    expect(await add(id, atWork, waiting.email)).toBe('taken');

    const wanted = address();
    const results = await Promise.all([add(id, atWork, wanted), add(other.id, atOther, wanted)]);
    expect(results.sort()).toEqual(['added', 'taken']);

    // Another account's sign-in is not found, rather than refused.
    await expect(signIns.remove(other.id, atOther, await linkOf(id, home))).rejects.toMatchObject({
      response: { error: { code: 'NOT_FOUND' } },
    });
  });
});
