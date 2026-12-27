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
  const sent: { to: string; kind: 'notice' | 'invitation'; invitedEmail?: string }[] = [];
  const invite = async (mail: { to: string; invitedEmail?: string }) => {
    sent.push({ ...mail, kind: 'invitation' });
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
  const hosts: string[] = [];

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
    const organisationId = { in: [...containers.map(({ id }) => id), ...hosts] };
    await db.workspaceInvitation.deleteMany({ where: { organisationId } });
    await db.invitationNotification.deleteMany({ where: { organisationId } });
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

  const address = (host = 'example.org') => `sign-in-${randomUUID()}@${host}`;
  /** Not at the organisation, so it can be somebody’s personal one. */
  const elsewhere = () => address('home.example');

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

  /** With its own claims, whatever the test has the provider say of the others. */
  async function signInAs(email: string): Promise<string> {
    const before = claims;
    claims = {};
    try {
      return await signIn(email);
    } finally {
      claims = before;
    }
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
    const home = elsewhere();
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
      reason: 'identity_retired',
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
    const other = elsewhere();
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
    expect(await add(token, elsewhere())).toBe('not_confirmed');
    claims = { authenticatedAt: null };
    expect(await add(token, elsewhere())).toBe('not_confirmed');
    claims = { emailVerified: false };
    expect(await add(token, elsewhere())).toBe('unverified');
    expect(await db.identityLink.count({ where: { userId: id } })).toBe(1);
  });

  it('adds nothing unless the browser holds a live session of whoever began', async () => {
    const attacker = await invited();
    const atAttacker = await signIn(attacker.email);
    const victim = await invited();
    const atVictim = await signIn(victim.email);

    // A link the attacker began, opened by the victim or by somebody signed out.
    expect(await add(atAttacker, elsewhere(), true, atVictim)).toBe('signed_out');
    expect(await add(atAttacker, elsewhere(), true, null)).toBe('signed_out');
    // Nor by another session of the same account, whoever has that one.
    expect(await add(atAttacker, elsewhere(), true, await signIn(attacker.email))).toBe(
      'signed_out',
    );

    // A session that ended while they were away takes what it began with it.
    const { redirectUrl } = await adding(atAttacker);
    await sessions.revoke(atAttacker);
    await expect(goAndProve(redirectUrl, elsewhere(), atAttacker)).rejects.toMatchObject({
      reason: 'invalid_callback',
    });

    // An account suspended in the meantime.
    await db.user.update({ where: { id: victim.id }, data: { accountState: 'suspended' } });
    expect(await add(atVictim, elsewhere())).toBe('signed_out');

    expect(await db.identityLink.count({ where: { userId: attacker.id } })).toBe(1);
    expect(await db.identityLink.count({ where: { userId: victim.id } })).toBe(1);
  });

  it('asks everything again at the end, not only when it began', async () => {
    const work = await invited();
    const atWork = await signIn(work.email);
    const alsoAtWork = await signIn(work.email);
    const began = await adding(alsoAtWork);
    const { sessionId } = await sessionOf(alsoAtWork);
    const finish = async (email = elsewhere()) => {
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
    expect(await add(atWork, elsewhere())).toBe('added');
    expect((await goAndProve(began.redirectUrl, elsewhere(), alsoAtWork)).returnPath).toBe(
      '/profile?signIn=read_only',
    );
    expect(await db.identityLink.count({ where: { userId: work.id } })).toBe(2);
  });

  it('lets only one of two people at the work address set up the personal one', async () => {
    const work = await invited();
    const [owner, employer] = [await signIn(work.email), await signIn(work.email)];
    const results = await Promise.all([add(owner, elsewhere()), add(employer, elsewhere())]);
    expect(results.sort()).toEqual(['added', 'read_only']);
    expect(await db.identityLink.count({ where: { userId: work.id, personal: true } })).toBe(1);
  });

  it('is not added by a session signed out at the same moment', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { id, email } = await invited();
      const token = await signIn(email);
      const { redirectUrl } = await adding(token);
      const [result] = await Promise.allSettled([
        goAndProve(redirectUrl, elsewhere(), token),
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

    const wanted = elsewhere();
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
    expect(await add(intruder, elsewhere())).toBe('read_only');

    await signIns.remove(id, await signIn(home), await linkOf(id, work));
    expect(await sessions.resolveUserId(intruder)).toBeNull();
    await expect(signIn(work)).rejects.toMatchObject({ reason: 'identity_retired' });
    // Registering the address afresh gives another identity, and still no account.
    claims = { subject: `again-${work}` };
    await expect(signIn(work)).rejects.toMatchObject({ reason: 'unknown_identity' });
  });

  it('can have the one already in use marked as personal instead', async () => {
    const { id, email } = await invited();
    const atHome = await signIn(email);
    const work = elsewhere();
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
      expect(await add(atHome, elsewhere())).toBe('signed_out');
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
    await expect(signIn(home)).rejects.toMatchObject({ reason: 'identity_retired' });
    expect(await container()).toEqual(before);
    const heir = await invited();
    await expect(
      db.organisation.update({ where: { id: before.id }, data: { personalOwnerId: heir.id } }),
    ).rejects.toThrow();
  });

  /** An organisation of its own, whose administrator can invite. */
  async function host() {
    const administrator = await invited();
    await db.user.update({ where: { id: administrator.id }, data: { accountState: 'active' } });
    const [organisationId, workspaceId] = [randomUUID(), randomUUID()];
    await db.organisation.create({ data: { id: organisationId, name: `Host ${organisationId}` } });
    await db.workspace.create({ data: { id: workspaceId, organisationId, name: 'Program' } });
    hosts.push(organisationId);
    await db.organisationMembership.create({
      data: { id: randomUUID(), organisationId, userId: administrator.id, state: 'active' },
    });
    await db.roleAssignment.create({
      data: {
        id: randomUUID(),
        organisationId,
        scopeType: 'organisation',
        userId: administrator.id,
        role: 'admin',
      },
    });
    const { sessionId } = await liveSession(db, administrator.id);
    const admin: Principal = {
      sessionId,
      subject: `user:${administrator.id}`,
      displayName: 'Administrator',
      kind: 'human',
      roles: [],
    };
    const config = { webBaseUrl: 'http://localhost:3000/' } as never;
    const toOrganisation = new OrganisationInvitationsService(db, mailer, config);
    const toWorkspace = new WorkspaceInvitationsService(db, mailer, config);
    const asGuest = {
      role: 'reader',
      affiliationType: 'independent',
    } as const;
    return {
      organisationId,
      workspaceId,
      asMember: async (email: string) => {
        const request = { email, displayName: 'Ana', role: 'reader' as const };
        const { userId } = await toOrganisation.invite(organisationId, request, admin);
        if (!userIds.includes(userId)) userIds.push(userId);
        return userId;
      },
      /** An existing account, whether active there or waiting for its next sign-in. */
      add: async (userId: string, recipientEmail: string, state = 'active') => {
        const membership = { id: randomUUID(), organisationId, userId };
        const identityLinkId = await linkOf(userId, recipientEmail);
        await db.organisationMembership.create({ data: { ...membership, state, identityLinkId } });
        if (state === 'active') return;
        await db.invitationNotification.create({
          data: {
            id: randomUUID(),
            organisationId,
            userId,
            membershipId: membership.id,
            recipientEmail,
            accountableUserId: administrator.id,
            status: 'pending',
          },
        });
      },
      sendAgain: async (userId: string) => {
        const role = { scopeType: 'organisation', role: 'reader' };
        await db.roleAssignment.create({
          data: { id: randomUUID(), organisationId, userId, ...role },
        });
        await toOrganisation.resend(organisationId, userId, admin);
      },
      asGuest: async (invitedEmail: string) =>
        (await toWorkspace.create(workspaceId, { ...asGuest, invitedEmail }, admin)).id,
    };
  }

  const linksOf = (userId: string) =>
    db.identityLink.findMany({
      where: { userId },
      orderBy: { linkedAt: 'asc' },
      select: { email: true, emailConfirmed: true, personal: true, institutional: true },
    });
  const needsSeparate = { response: { error: { code: 'SEPARATE_SIGN_IN_NEEDED' } } };

  describe('stays a work one once an organisation provided it', () => {
    it('also for a member who has left, and beside any other that is added', async () => {
      const { asMember, organisationId } = await host();
      const work = address();
      const id = await asMember(work);
      const atWork = await signIn(work);
      expect(await linksOf(id)).toMatchObject([{ personal: false, institutional: true }]);

      const stillWork = async () => {
        await expect(signIns.confirmPersonal(id, atWork)).rejects.toMatchObject(needsSeparate);
        expect(await add(atWork, elsewhere(), false)).toBe('work_sign_in');
        expect(await signIns.list(id, atWork)).toMatchObject({
          mayConfirmPersonal: false,
          mayAddWork: false,
        });
      };
      await stillWork();
      // Neither the membership ending nor its record going changes that.
      await db.organisationMembership.updateMany({
        where: { userId: id },
        data: { state: 'revoked' },
      });
      await stillWork();
      await db.organisationMembership.deleteMany({ where: { userId: id, organisationId } });
      await db.invitationNotification.deleteMany({ where: { userId: id } });
      await stillWork();

      const home = elsewhere();
      expect(await add(atWork, home)).toBe('added');
      expect(await linksOf(id)).toMatchObject([
        { email: work, personal: false, institutional: true },
        { email: home, personal: true, institutional: false },
      ]);
      // Nor would the database have it both ways, whatever asks.
      await expect(
        db.identityLink.updateMany({
          where: { userId: id, email: work },
          data: { personal: true },
        }),
      ).rejects.toThrow(/identity_link_is_not_both/u);
    });

    it('also for a guest of one workspace, before they accept and if they never do', async () => {
      const { asGuest } = await host();
      const { id, email } = await invited();
      await asGuest(email);
      const asInvited = await signIn(email);
      expect(await linksOf(id)).toMatchObject([{ institutional: true }]);
      await expect(signIns.confirmPersonal(id, asInvited)).rejects.toMatchObject(needsSeparate);

      // Invited only after they had signed in for the first time.
      const other = await invited();
      const token = await signIn(other.email);
      expect((await signIns.list(other.id, token)).mayConfirmPersonal).toBe(true);
      const invitationId = await asGuest(other.email);
      await db.workspaceInvitation.update({
        where: { id: invitationId },
        data: { status: 'revoked' },
      });
      await expect(signIns.confirmPersonal(other.id, token)).rejects.toMatchObject(needsSeparate);
      expect(await add(token, elsewhere(), false)).toBe('work_sign_in');

      // An address an organisation invited is no personal one for anybody.
      const wanted = elsewhere();
      await asGuest(wanted);
      expect(await add(token, wanted)).toBe('not_separate');
      expect(await add(token, elsewhere())).toBe('added');
    });

    it('while one that was personal first stays personal when invited', async () => {
      const { id, email } = await invited();
      const token = await signIn(email);
      await signIns.confirmPersonal(id, token);
      const { add: member, workspaceId } = await host();
      await member(id, email);
      const signInId = await linkOf(id, email);
      await db.workspaceMembership.create({
        data: {
          id: randomUUID(),
          workspaceId,
          userId: id,
          state: 'active',
          affiliationType: 'independent',
          identityLinkId: signInId,
        },
      });
      expect(await linksOf(id)).toMatchObject([{ personal: true, institutional: false }]);
    });

    it('however close together an invitation and the owner’s word for it are', async () => {
      for (let round = 0; round < 6; round += 1) {
        const { id, email } = await invited();
        const token = await signIn(email);
        const { add: member } = await host();
        const [added, said] = await Promise.allSettled([
          member(id, email),
          signIns.confirmPersonal(id, token),
        ]);
        expect(added.status).toBe('fulfilled');
        const [link] = await linksOf(id);
        expect([link!.personal, link!.institutional]).toEqual(
          said.status === 'fulfilled' ? [true, false] : [false, true],
        );
        if (said.status === 'rejected') expect(said.reason).toMatchObject(needsSeparate);
      }
    });
  });

  describe('a personal one is separate from work', () => {
    const lost = (userId: string) =>
      db.auditEvent.findMany({
        where: { subjectId: userId, action: 'identity_link.independence_lost' },
        select: { metadata: true },
      });
    const reach = async (token: string) => {
      const { userId, sessionId } = await sessionOf(token);
      const result = await authentication.getCurrentUser(userId, sessionId);
      if (result.status !== 'ok') throw new Error(result.status);
      return result.view.personalAccess;
    };

    it('or it is not added, whichever way round', async () => {
      const work = `ana-${randomUUID()}@agency-${randomUUID()}.example`;
      const { id } = await invited(work);
      const atWork = await signIn(work);
      const [name, domain] = work.split('@') as [string, string];
      for (const same of [`home@${domain}`, `home@mail.${domain}`, `${name}+home@${domain}`]) {
        expect(await add(atWork, same)).toBe('not_separate');
        expect(await add(atWork, same, false)).toBe('not_separate');
      }
      expect(await linksOf(id)).toHaveLength(1);

      const home = elsewhere();
      expect(await add(atWork, home)).toBe('added');
      const atHome = await signIn(home);
      // The work one has gone, and what was work is still known to be.
      await signIns.remove(id, atHome, await linkOf(id, work));
      expect(await add(atHome, `later@${domain}`)).toBe('not_separate');
      expect(await add(atHome, `later@${domain}`, false)).toBe('added');
    });

    it('or it closes when its address becomes a work one, and opens when it is separate again', async () => {
      const { id, work, home } = await withTwo();
      const atHome = await signIn(home);
      await signIns.setNotified(id, atHome, await linkOf(id, home));
      expect(await reach(atHome)).toBe('open');
      await noticesTo(work, home, work, home);

      sent.length = 0;
      claims = { email: address() };
      const now = await signIn(home);
      // For the session it had as well, and work gains nothing by it.
      for (const token of [now, atHome]) expect(await reach(token)).toBe('verify_personal_address');
      const atWork = await signInAs(work);
      expect(await reach(atWork)).toBe('use_personal_sign_in');
      const closed = { response: { error: { code: 'USE_PERSONAL_SIGN_IN' } } };
      await expect(signIns.assertMayChange(id, atWork)).rejects.toMatchObject(closed);
      expect(await lost(id)).toEqual([{ metadata: expect.objectContaining({ kind: 'personal' }) }]);
      expect(await notificationAddress(db, id)).toBeNull();
      await noticesTo(work, home);

      // Saying it again adds nothing, and nothing private went anywhere.
      claims = { email: address() };
      await signIn(home);
      expect(await lost(id)).toHaveLength(1);
      expect(await linksOf(id)).toMatchObject([{ email: work }, { email: null, personal: true }]);

      claims = {};
      expect(await reach(await signIn(home))).toBe('open');
      expect(await reach(atHome)).toBe('open');
    });

    it('and whoever runs the work one cannot close it by changing theirs', async () => {
      const { id, work, home } = await withTwo();
      const atHome = await signIn(home);
      claims = { email: elsewhere() };
      const atWork = await signIn(work);
      expect(await linksOf(id)).toMatchObject([
        { email: null, personal: false },
        { email: home, personal: true },
      ]);
      expect(await lost(id)).toEqual([{ metadata: expect.objectContaining({ kind: 'work' }) }]);
      expect(await reach(atWork)).toBe('use_personal_sign_in');
      expect(await reach(atHome)).toBe('open');
      claims = {};
      // An address work had before still counts as work.
      claims = { email: work };
      await signIn(home);
      expect(await reach(atHome)).toBe('verify_personal_address');
    });
  });

  describe('a removed identity', () => {
    it('opens nothing again, also when its address is invited after the quarantine', async () => {
      const { asMember } = await host();
      const { id, work, home, atWork } = await withTwo();
      const atHome = await signIn(home);
      await signIns.remove(id, atHome, await linkOf(id, work));
      const { quarantinedUntil, removedAt } = await db.removedAddress.findUniqueOrThrow({
        where: { addressHash: sha256(work) },
      });
      expect(quarantinedUntil.getTime() - removedAt.getTime()).toBe(90 * 24 * 60 * 60_000);
      await expect(asMember(work)).rejects.toMatchObject({
        response: { error: { code: 'ADDRESS_REMOVED' } },
      });

      // The end of it brings nothing back by itself.
      await db.removedAddress.update({
        where: { addressHash: sha256(work) },
        data: { quarantinedUntil: new Date() },
      });
      expect(await sessions.resolveUserId(atWork)).toBeNull();
      const retired = { reason: 'identity_retired' };
      await expect(signIn(work)).rejects.toMatchObject(retired);

      // The address has a new person now. The old identity is not theirs.
      const starter = await asMember(work);
      expect(starter).not.toBe(id);
      await expect(signIn(work)).rejects.toMatchObject(retired);
      expect(await db.user.findUniqueOrThrow({ where: { id: starter } })).toMatchObject({
        accountState: 'invited',
      });
      expect(await db.identityLink.count({ where: { userId: starter } })).toBe(0);
      // Nor is it anybody's second one, and the database refuses it outright.
      expect(await add(atHome, work, false)).toBe('retired');
      await expect(
        db.identityLink.create({
          data: {
            id: randomUUID(),
            userId: starter,
            provider: 'keycloak',
            providerSubject: `subject-of-${work}`,
            linkedAt: new Date(),
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });

      // A new identity that verifies the address takes the invitation up, and starts empty.
      claims = { subject: randomUUID() };
      expect(await sessions.resolveUserId(await signIn(work))).toBe(starter);
      expect(await linksOf(starter)).toMatchObject([{ email: work, institutional: true }]);
      const mine = { where: { userId: starter } };
      expect(await db.organisationMembership.count(mine)).toBe(1);
      expect(await db.workspaceMembership.count(mine)).toBe(0);
    });

    it('has its address left alone for as long as is configured', async () => {
      const { id, work, home } = await withTwo();
      const forAWeek = new SignInsService(db, mailer, { removedAddressQuarantineDays: 7 });
      await forAWeek.remove(id, await signIn(home), await linkOf(id, work));
      const { quarantinedUntil, removedAt } = await db.removedAddress.findUniqueOrThrow({
        where: { addressHash: sha256(work) },
      });
      expect(quarantinedUntil.getTime() - removedAt.getTime()).toBe(7 * 24 * 60 * 60_000);
    });
  });

  describe('an organisation’s invitation is taken up', () => {
    const membershipOf = (organisationId: string, userId: string) =>
      db.organisationMembership.findUniqueOrThrow({
        where: { organisationId_userId: { organisationId, userId } },
      });

    it('only by the sign-in it was given to, while that has the address it was sent to', async () => {
      const { add: member, sendAgain, organisationId } = await host();
      const { id, work, home } = await withTwo();
      await member(id, work, 'on_hold');
      await db.user.update({ where: { id }, data: { notificationEmail: home } });
      await sendAgain(id);
      // Whichever mailbox it reaches, it says which address to sign in with.
      const invitation = sent.find(({ kind }) => kind === 'invitation');
      expect(invitation).toMatchObject({ to: home, invitedEmail: work });
      const workLink = await linkOf(id, work);
      expect(await membershipOf(organisationId, id)).toMatchObject({
        state: 'on_hold',
        identityLinkId: workLink,
      });

      // The personal one is verified too, but it is not what was invited.
      await signIn(home);
      expect((await membershipOf(organisationId, id)).state).toBe('on_hold');
      // The right one, with no word of its address, beside a verified other.
      claims = { email: null, emailVerified: false };
      await signIn(work);
      claims = {};
      await signIn(home);
      expect((await membershipOf(organisationId, id)).state).toBe('on_hold');

      await signIn(work);
      expect(await membershipOf(organisationId, id)).toMatchObject({
        state: 'active',
        identityLinkId: workLink,
      });
    });

    it('and not by that sign-in with another address, or another one with that address', async () => {
      const { add: member, organisationId } = await host();
      const { id, work, home } = await withTwo();
      await member(id, work, 'on_hold');
      const sentTo = (recipientEmail: string) =>
        db.invitationNotification.updateMany({ where: { userId: id }, data: { recipientEmail } });
      await sentTo(home);
      await signIn(work);
      await signIn(home);
      expect((await membershipOf(organisationId, id)).state).toBe('on_hold');
      await sentTo('');
      await signIn(work);
      expect((await membershipOf(organisationId, id)).state).toBe('on_hold');
    });

    it('and is given to whoever proves that address if no sign-in was recorded', async () => {
      const { add: member, organisationId } = await host();
      const { id, work, home } = await withTwo();
      await member(id, work, 'on_hold');
      await db.organisationMembership.updateMany({
        where: { userId: id },
        data: { identityLinkId: null },
      });
      await signIn(home);
      expect(await membershipOf(organisationId, id)).toMatchObject({
        state: 'on_hold',
        identityLinkId: null,
      });
      await signIn(work);
      expect(await membershipOf(organisationId, id)).toMatchObject({
        state: 'active',
        identityLinkId: await linkOf(id, work),
      });
    });
  });

  describe('with no word of an address', () => {
    it('writes to nobody and matches no invitation until there is', async () => {
      const { add: member, asGuest, organisationId } = await host();
      const { id, email } = await invited();
      await signIn(email);
      const guest = await asGuest(email);
      claims = { email: null, emailVerified: false };
      const token = await signIn(email);
      const { sessionId } = await sessionOf(token);
      expect(await linksOf(id)).toMatchObject([{ email, emailConfirmed: false }]);

      sent.length = 0;
      await member(id, email, 'on_hold');
      const state = async () =>
        (
          await db.organisationMembership.findUniqueOrThrow({
            where: { organisationId_userId: { organisationId, userId: id } },
          })
        ).state;
      // Signing in does not take the invitation up, and nothing can be sent.
      expect(await notificationAddress(db, id)).toBeNull();
      await signIn(email);
      expect(await state()).toBe('on_hold');
      const result = await authentication.getCurrentUser(id, sessionId);
      expect(result).toMatchObject({ status: 'ok', view: { addresses: [], email: '' } });
      // It is still theirs: nobody else is given it, and nothing was ended.
      expect(await db.removedAddress.count({ where: { addressHash: sha256(email) } })).toBe(0);
      const other = await invited();
      claims = {};
      expect(await add(await signIn(other.email), email)).toBe('taken');

      claims = { email, emailVerified: false };
      await signIn(email);
      // Saying that it is not verified does end them.
      expect(await linksOf(id)).toMatchObject([{ email: null }]);
      expect(
        (await db.workspaceInvitation.findUniqueOrThrow({ where: { id: guest } })).status,
      ).toBe('revoked');
      expect(await state()).toBe('revoked');
    });

    it('takes a waiting invitation up once the provider vouches for it again', async () => {
      const { add: member, organisationId } = await host();
      const { id, email } = await invited();
      await signIn(email);
      claims = { email: null, emailVerified: false };
      await signIn(email);
      await member(id, email, 'on_hold');
      claims = {};
      await signIn(email);
      expect(await notificationAddress(db, id)).toBe(email);
      expect(
        await db.organisationMembership.findUniqueOrThrow({
          where: { organisationId_userId: { organisationId, userId: id } },
        }),
      ).toMatchObject({ state: 'active' });
    });

    it('opens no account in the first place', async () => {
      const { email } = await invited();
      for (const said of [
        { email: null, emailVerified: false },
        { email: null, emailVerified: true },
        { email, emailVerified: false },
      ]) {
        claims = said;
        await expect(signIn(email)).rejects.toMatchObject({ reason: 'unknown_identity' });
      }
    });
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

      // Proving the same one again does not bring it back, even here. A new
      // identity with that address does, as a work sign-in.
      expect(await add(atHome, work, false)).toBe('retired');
      expect(await db.removedAddress.count(kept)).toBe(1);
      claims = { subject: randomUUID() };
      expect(await add(atHome, work, false)).toBe('added');
      expect(await db.removedAddress.count(kept)).toBe(0);
    });

    it('is nowhere, once a restoration lost what they chose, until they choose again', async () => {
      const { id, work, home } = await withTwo();
      await db.user.update({ where: { id }, data: { notificationWithheldAt: new Date() } });
      expect(await notificationAddress(db, id)).toBeNull();
      const atHome = await signIn(home);
      await noticesTo(work, home);
      sent.length = 0;
      // Not even the one notice that a removed address gets otherwise.
      const view = await signIns.remove(id, atHome, await linkOf(id, work));
      expect(view.signIns).toMatchObject([{ email: home, notified: false }]);
      await noticesTo(home);
      expect(await notificationAddress(db, id)).toBeNull();
      await signIns.setNotified(id, atHome, await linkOf(id, home));
      expect(await notificationAddress(db, id)).toBe(home);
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
      // Saying nothing about an address is not saying it is no longer theirs,
      // but it is not vouching for it either.
      claims = { email: null, emailVerified: false };
      await signIn(email);
      expect(await notificationAddress(db, id)).toBeNull();
      claims = {};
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
      await db.organisation.create({
        data: { id: organisationId, name: `Host ${organisationId}` },
      });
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
