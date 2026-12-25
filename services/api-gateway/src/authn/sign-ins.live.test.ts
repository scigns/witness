/**
 * A second sign-in, against real PostgreSQL and the real sign-in round trip:
 * only the identity provider is the development double. Skips itself when
 * DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Principal } from '../authz/authorization.port.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { notificationAddress } from '../infrastructure/addresses.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import type { MailerService } from '../infrastructure/mailer.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { OrganisationInvitationsService } from '../organisation-invitations/organisation-invitations.service.js';
import { PersonalWorkspacesService } from '../personal-workspaces/personal-workspaces.service.js';
import { WorkspaceInvitationsService } from '../workspace-invitations/workspace-invitations.service.js';
import { liveSession } from '../../test/live-session.js';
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
  /** Everything sent, in place of a mail server. */
  const sent: { to: string; kind: 'notice' | 'invitation' }[] = [];
  const invite = async ({ to }: { to: string }) => {
    sent.push({ to, kind: 'invitation' });
    return { messageId: null };
  };
  const mailer = {
    sendSecurityNotice: async (to: string) => {
      sent.push({ to, kind: 'notice' });
      return { messageId: null };
    },
    sendInvitation: invite,
    sendWorkspaceInvitation: invite,
  } as unknown as MailerService;
  /** Notices are not waited for by whoever caused them. */
  const noticesTo = (...addresses: string[]) =>
    vi.waitFor(() => {
      const to = sent.filter(({ kind }) => kind === 'notice').map((mail) => mail.to);
      expect(to.sort()).toEqual([...addresses].sort());
    });
  const signIns = new SignInsService(db, mailer);
  const authentication = new AuthenticationService(
    db,
    provider,
    sessions,
    REDIRECT_URI,
    60,
    signIns,
  );
  const userIds: string[] = [];

  /** What the provider says instead, for one test. */
  let claims: Partial<VerifiedIdentity> = {};
  const verify = provider.verifyIdToken.bind(provider);
  provider.verifyIdToken = async (token, nonce) => ({ ...(await verify(token, nonce)), ...claims });

  beforeEach(() => {
    claims = {};
    sent.length = 0;
  });

  afterAll(async () => {
    const mine = { userId: { in: userIds } };
    const containers = await db.organisation.findMany({
      where: { personalOwnerId: { in: userIds } },
      select: { id: true },
    });
    const organisationId = { in: containers.map(({ id }) => id) };
    await db.roleAssignment.deleteMany({ where: mine });
    await db.workspaceMembership.deleteMany({ where: mine });
    await db.organisationMembership.deleteMany({ where: mine });
    await db.workspace.deleteMany({ where: { organisationId } });
    await db.subscription.deleteMany({ where: { organisationId } });
    await db.billingAccount.deleteMany({ where: { organisationId } });
    await db.organisation.deleteMany({ where: { id: organisationId } });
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

  const sessionOf = async (token: string) => {
    const session = await sessions.resolveSession(token);
    if (session.status !== 'valid') throw new Error(session.status);
    return { userId: session.userId, sessionId: session.sessionId };
  };
  const adding = async (token: string, linkingPersonal = true) =>
    authentication.startLogin('login', undefined, {
      linkingSessionId: (await sessionOf(token)).sessionId,
      linkingPersonal,
    });

  /** Begun with one session, and finished in a browser that holds `token`. */
  async function add(
    begunWith: string,
    email: string,
    personal = true,
    token: string | null = begunWith,
  ): Promise<string> {
    const { redirectUrl } = await adding(begunWith, personal);
    const result = await goAndProve(redirectUrl, email, token);
    expect(result.token).toBeNull();
    return result.returnPath.replace('/profile?signIn=', '');
  }

  /** Ana, signed in with a work address, and a home one added as the personal one. */
  async function withTwo() {
    const work = await invited();
    const home = address();
    const atWork = await signIn(work.email);
    expect(await add(atWork, home)).toBe('added');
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
    const { id, home } = await withTwo();
    const atHome = await signIn(home);
    await expect(signIns.remove(id, atHome, await linkOf(id, home))).rejects.toMatchObject({
      response: { error: { code: 'SIGN_IN_IN_USE' } },
    });
    expect(await db.identityLink.count({ where: { userId: id } })).toBe(2);
  });

  it('leaves one when two personal sign-ins remove each other at once', async () => {
    const { id, home } = await withTwo();
    const atHome = await signIn(home);
    const other = address();
    expect(await add(atHome, other)).toBe('added');
    const atOther = await signIn(other);
    const [homeLink, otherLink] = [await linkOf(id, home), await linkOf(id, other)];
    const results = await Promise.allSettled([
      signIns.remove(id, atOther, homeLink),
      signIns.remove(id, atHome, otherLink),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await db.identityLink.count({ where: { userId: id, personal: true } })).toBe(1);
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
    await expect(signIns.assertMayChange(id, atHome)).rejects.toMatchObject(refused);
    await expect(signIns.remove(id, atHome, await linkOf(id, work))).rejects.toMatchObject(refused);
    expect(await db.identityLink.count({ where: { userId: id } })).toBe(2);
  });

  it('refuses a sign-in that was remembered and not proved', async () => {
    const { id, email } = await invited();
    const token = await signIn(email);
    claims = { authenticatedAt: new Date(Date.now() - 2 * 60_000) };
    expect(await add(token, address())).toBe('not_confirmed');
    claims = { authenticatedAt: null };
    expect(await add(token, address())).toBe('not_confirmed');
    claims = { emailVerified: false };
    expect(await add(token, address())).toBe('unverified');
    expect(await db.identityLink.count({ where: { userId: id } })).toBe(1);
  });

  it('adds nothing unless the browser holds a live session of whoever began', async () => {
    const attacker = await invited();
    const atAttacker = await signIn(attacker.email);
    const victim = await invited();
    const atVictim = await signIn(victim.email);

    // A link the attacker began, opened by the victim or by somebody signed out.
    expect(await add(atAttacker, address(), true, atVictim)).toBe('signed_out');
    expect(await add(atAttacker, address(), true, null)).toBe('signed_out');
    // Nor by another session of the same account, whoever has that one.
    expect(await add(atAttacker, address(), true, await signIn(attacker.email))).toBe('signed_out');

    // A session that ended while they were away takes what it began with it.
    const { redirectUrl } = await adding(atAttacker);
    await sessions.revoke(atAttacker);
    await expect(goAndProve(redirectUrl, address(), atAttacker)).rejects.toMatchObject({
      reason: 'invalid_callback',
    });

    // An account suspended in the meantime.
    await db.user.update({ where: { id: victim.id }, data: { accountState: 'suspended' } });
    expect(await add(atVictim, address())).toBe('signed_out');

    expect(await db.identityLink.count({ where: { userId: attacker.id } })).toBe(1);
    expect(await db.identityLink.count({ where: { userId: victim.id } })).toBe(1);
  });

  it('asks everything again at the end, not only when it began', async () => {
    const work = await invited();
    const atWork = await signIn(work.email);
    const alsoAtWork = await signIn(work.email);
    const began = await adding(alsoAtWork);
    const { sessionId } = await sessionOf(alsoAtWork);
    const finish = async (email = address()) => {
      const { redirectUrl } = await adding(alsoAtWork);
      return (await goAndProve(redirectUrl, email, alsoAtWork)).returnPath;
    };

    // Too long at the provider.
    const at = (authenticatedAt: Date) =>
      db.authSession.update({ where: { id: sessionId }, data: { authenticatedAt } });
    await at(new Date(Date.now() - 11 * 60_000));
    expect(await finish()).toBe('/profile?signIn=not_confirmed');
    await at(new Date());

    // A personal one was added from elsewhere while this was under way.
    expect(await add(atWork, address())).toBe('added');
    expect((await goAndProve(began.redirectUrl, address(), alsoAtWork)).returnPath).toBe(
      '/profile?signIn=read_only',
    );
    expect(await db.identityLink.count({ where: { userId: work.id } })).toBe(2);
  });

  it('lets only one of two people at the work address set up the personal one', async () => {
    const work = await invited();
    const [owner, employer] = [await signIn(work.email), await signIn(work.email)];
    const results = await Promise.all([add(owner, address()), add(employer, address())]);
    expect(results.sort()).toEqual(['added', 'read_only']);
    expect(await db.identityLink.count({ where: { userId: work.id, personal: true } })).toBe(1);
  });

  it('is not added by a session signed out at the same moment', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { id, email } = await invited();
      const token = await signIn(email);
      const { redirectUrl } = await adding(token);
      const [result] = await Promise.allSettled([
        goAndProve(redirectUrl, address(), token),
        sessions.revoke(token),
      ]);
      const added = result.status === 'fulfilled' && result.value.returnPath.endsWith('=added');
      expect(await db.identityLink.count({ where: { userId: id } })).toBe(added ? 2 : 1);
      expect(await sessions.resolveUserId(token)).toBeNull();
    }
  });

  it('never moves a sign-in between accounts, or takes one that is waiting for somebody', async () => {
    const { id, home } = await withTwo();
    const atHome = await signIn(home);
    const other = await invited();
    const atOther = await signIn(other.email);
    const waiting = await invited();

    expect(await add(atHome, home)).toBe('already_yours');
    expect(await add(atOther, home)).toBe('taken');
    expect(await add(atHome, waiting.email)).toBe('taken');

    const wanted = address();
    const results = await Promise.all([add(atHome, wanted), add(atOther, wanted, false)]);
    expect(results.sort()).toEqual(['added', 'taken']);

    // Another account's sign-in is not found, rather than refused.
    await expect(signIns.remove(other.id, atOther, await linkOf(id, home))).rejects.toMatchObject({
      response: { error: { code: 'NOT_FOUND' } },
    });
  });

  it('shuts out a former employer who still has the work mailbox', async () => {
    const { id, work, home } = await withTwo();
    // They reset the password, so they pass any check of it.
    const intruder = await signIn(work);
    const refused = { response: { error: { code: 'USE_PERSONAL_SIGN_IN' } } };
    expect((await signIns.list(id, intruder)).readOnly).toBe(true);
    for (const attempt of [
      () => signIns.assertMayChange(id, intruder),
      async () => signIns.remove(id, intruder, await linkOf(id, home)),
      async () => signIns.setNotified(id, intruder, await linkOf(id, work)),
    ]) {
      await expect(attempt()).rejects.toMatchObject(refused);
    }
    // Nor by going to the provider without asking first.
    expect(await add(intruder, address())).toBe('read_only');

    await signIns.remove(id, await signIn(home), await linkOf(id, work));
    expect(await sessions.resolveUserId(intruder)).toBeNull();
    await expect(signIn(work)).rejects.toMatchObject({ reason: 'unknown_identity' });
    // Registering the address afresh gives another identity, and still no account.
    claims = { subject: `again-${work}` };
    await expect(signIn(work)).rejects.toMatchObject({ reason: 'unknown_identity' });
  });

  it('can have the one already in use marked as personal instead', async () => {
    const { id, email } = await invited();
    const atHome = await signIn(email);
    const work = address();
    expect(await add(atHome, work, false)).toBe('added');
    const { signIns: both } = await signIns.list(id, atHome);
    expect(both.map((s) => [s.email, s.personal])).toEqual([
      [email, true],
      [work, false],
    ]);
    expect((await signIns.list(id, await signIn(work))).readOnly).toBe(true);
  });

  it('leaves a removed sign-in no session, however close together the two happen', async () => {
    for (let round = 0; round < 8; round += 1) {
      const { id, work, home } = await withTwo();
      const atHome = await signIn(home);
      const workLink = await linkOf(id, work);
      const [removal, ...entries] = await Promise.allSettled([
        signIns.remove(id, atHome, workLink),
        signIn(work),
        signIn(work),
        signIn(work),
      ]);
      expect(removal.status).toBe('fulfilled');
      for (const entry of entries) {
        if (entry.status === 'fulfilled') {
          expect(await sessions.resolveUserId(entry.value)).toBeNull();
        }
      }
      expect(await db.authSession.count({ where: { userId: id } })).toBe(1);
      // Getting back in with the one that is left works straight away.
      expect(await sessions.resolveUserId(await signIn(home))).toBe(id);
    }
  });

  it('opens a suspended or closed account from neither sign-in', async () => {
    const { id, work, home } = await withTwo();
    const atHome = await signIn(home);
    for (const [accountState, reason] of [
      ['suspended', 'account_suspended'],
      ['deactivated', 'account_deactivated'],
    ] as const) {
      await db.user.update({ where: { id }, data: { accountState } });
      for (const email of [work, home]) {
        await expect(signIn(email)).rejects.toMatchObject({ reason });
      }
      expect(await add(atHome, address())).toBe('signed_out');
      await expect(signIns.remove(id, atHome, await linkOf(id, work))).rejects.toMatchObject({
        status: 403,
      });
      expect(
        (await authentication.getCurrentUser(id, (await sessionOf(atHome)).sessionId)).status,
      ).toBe(accountState);
    }
  });

  it('is one account whichever is used, and losing them all hands it to nobody', async () => {
    const { id, work, home } = await withTwo();
    const atHome = await signIn(home);
    const { sessionId } = await sessionOf(atHome);
    const person = async () => {
      const result = await authentication.getCurrentUser(id, sessionId);
      if (result.status !== 'ok') throw new Error(result.status);
      return result.view;
    };
    await new PersonalWorkspacesService(db).ensure(await person());
    const container = () =>
      db.organisation.findUniqueOrThrow({
        where: { personalOwnerId: id },
        include: { memberships: true, workspaces: { include: { memberships: true } } },
      });
    const actorId = async () =>
      (await resolveActor(db, { subject: `user:${id}`, displayName: 'Ana', kind: 'human' })).id;
    const [before, actorBefore] = [await container(), await actorId()];
    expect((await person()).addresses.sort()).toEqual([work, home].sort());

    await signIns.remove(id, atHome, await linkOf(id, work));
    expect(await container()).toEqual(before);
    expect(await actorId()).toBe(actorBefore);
    expect((await person()).workspaces.map((w) => w.personal)).toEqual([true]);
    // Invitations are matched against these, so none to the old one is theirs.
    expect((await person()).addresses).toEqual([home]);

    // Nothing in Witness does this. If it ever happened, the workspace waits.
    await db.identityLink.deleteMany({ where: { userId: id } });
    await expect(signIn(home)).rejects.toMatchObject({ reason: 'unknown_identity' });
    expect(await container()).toEqual(before);
    const heir = await invited();
    await expect(
      db.organisation.update({ where: { id: before.id }, data: { personalOwnerId: heir.id } }),
    ).rejects.toThrow();
  });

  describe('where Witness writes to', () => {
    it('is an address its owner chose, never one that was removed', async () => {
      const { id, work, home } = await withTwo();
      await noticesTo(work, home);
      const atHome = await signIn(home);
      const notified = async () =>
        (await signIns.list(id, atHome)).signIns.filter((s) => s.notified).map((s) => s.email);
      expect(await notified()).toEqual([work]);

      sent.length = 0;
      await signIns.setNotified(id, atHome, await linkOf(id, home));
      expect(await notified()).toEqual([home]);
      await noticesTo(work, home);
      // Organisations are not shown the address chosen.
      expect((await db.user.findUniqueOrThrow({ where: { id } })).email).toBe(work);

      sent.length = 0;
      await signIns.remove(id, atHome, await linkOf(id, work));
      // The former address is told once that something changed, and no more.
      await noticesTo(work, home);
      expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({
        email: null,
        notificationEmail: home,
      });
      const kept = { where: { addressHash: sha256(work) } };
      expect(await db.removedAddress.count(kept)).toBe(1);

      // Proving it again brings it back.
      expect(await add(atHome, work, false)).toBe('added');
      expect(await db.removedAddress.count(kept)).toBe(0);
    });

    it('moves by itself when the address it was is removed', async () => {
      const { id, work, home } = await withTwo();
      const view = await signIns.remove(id, await signIn(home), await linkOf(id, work));
      expect(view.signIns).toMatchObject([{ email: home, notified: true }]);
    });

    it('follows a sign-in to another address only once the provider has verified it', async () => {
      const { id, email } = await invited();
      await signIn(email);
      const now = address();
      // Saying nothing about an address is not saying it is no longer theirs.
      claims = { email: null, emailVerified: false };
      await signIn(email);
      expect(await notificationAddress(db, id)).toBe(email);
      claims = { email: now, emailVerified: false };
      await signIn(email);
      expect(await notificationAddress(db, id)).toBeNull();
      claims = { email: now };
      await signIn(email);
      expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({
        email: null,
        notificationEmail: now,
      });
    });

    it('is decided when an invitation is sent, not when it was made', async () => {
      const { id, work, home } = await withTwo();
      const atHome = await signIn(home);
      const administrator = await invited();
      await db.user.update({ where: { id: administrator.id }, data: { accountState: 'active' } });
      const [organisationId, workspaceId, membershipId] = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ];
      const inOrganisation = { organisationId, scopeType: 'organisation' };
      await db.organisation.create({ data: { id: organisationId, name: 'Host' } });
      await db.workspace.create({ data: { id: workspaceId, organisationId, name: 'Program' } });
      await db.organisationMembership.createMany({
        data: [
          { id: randomUUID(), organisationId, userId: administrator.id, state: 'active' },
          { id: membershipId, organisationId, userId: id, state: 'on_hold' },
        ],
      });
      await db.roleAssignment.createMany({
        data: [
          { id: randomUUID(), ...inOrganisation, userId: administrator.id, role: 'admin' },
          { id: randomUUID(), ...inOrganisation, userId: id, role: 'reader' },
        ],
      });
      await db.invitationNotification.create({
        data: {
          id: randomUUID(),
          organisationId,
          userId: id,
          membershipId,
          recipientEmail: work,
          accountableUserId: administrator.id,
          status: 'pending',
        },
      });
      const { sessionId } = await liveSession(db, administrator.id);
      const principal: Principal = {
        sessionId,
        subject: `user:${administrator.id}`,
        displayName: 'Administrator',
        kind: 'human',
        roles: [],
      };
      const config = { webBaseUrl: 'http://localhost:3000/' } as never;
      const toOrganisation = new OrganisationInvitationsService(db, mailer, config);
      const toWorkspace = new WorkspaceInvitationsService(db, mailer, config);
      try {
        const request = {
          invitedEmail: work,
          role: 'reader',
          affiliationType: 'independent',
        } as const;
        const waiting = await toWorkspace.create(workspaceId, request, principal);
        await noticesTo(work, home);
        sent.length = 0;
        await signIns.remove(id, atHome, await linkOf(id, work));
        await noticesTo(work, home);
        sent.length = 0;

        // Both invitations were for whoever had the address, and ended with it.
        await expect(toOrganisation.resend(organisationId, id, principal)).rejects.toMatchObject({
          response: { error: { code: 'INVITATION_NOT_PENDING' } },
        });
        expect(await toOrganisation.listPending(organisationId)).toEqual([]);
        expect(
          await db.workspaceInvitation.findUniqueOrThrow({ where: { id: waiting.id } }),
        ).toMatchObject({ status: 'revoked' });

        const person = (email: string) => ({ email, displayName: 'Ana', role: 'reader' as const });
        for (const [attempt, code] of [
          [() => toWorkspace.resend(workspaceId, waiting.id, principal), 'ADDRESS_REMOVED'],
          [() => toWorkspace.create(workspaceId, request, principal), 'ADDRESS_REMOVED'],
          [() => toOrganisation.invite(organisationId, person(work), principal), 'ADDRESS_REMOVED'],
          // Nor is a second account opened for the address in use.
          [() => toOrganisation.invite(organisationId, person(home), principal), 'DUPLICATE_EMAIL'],
        ] as const) {
          await expect(attempt()).rejects.toMatchObject({ response: { error: { code } } });
        }
        expect(sent).toEqual([]);
      } finally {
        await db.workspaceInvitation.deleteMany({ where: { organisationId } });
        await db.invitationNotification.deleteMany({ where: { organisationId } });
        await db.roleAssignment.deleteMany({ where: { organisationId } });
        await db.organisationMembership.deleteMany({ where: { organisationId } });
        await db.workspace.deleteMany({ where: { organisationId } });
        await db.organisation.deleteMany({ where: { id: organisationId } });
      }
    });
  });
});
