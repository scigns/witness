/**
 * Whose an address is, and what was addressed to it, when it changes hands:
 * against real PostgreSQL, with the changes made at the same moment. Skips
 * itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { anotherSession, endSignIns, liveSession } from '../../test/live-session.js';
import { SignInsService } from '../authn/sign-ins.service.js';
import type { Principal } from '../authz/authorization.port.js';
import { OrganisationInvitationsService } from '../organisation-invitations/organisation-invitations.service.js';
import { UsersService } from '../users/users.service.js';
import { WorkspaceInvitationsService } from '../workspace-invitations/workspace-invitations.service.js';
import { notificationAddress, ownerOf } from './addresses.helper.js';
import { sha256 } from './hashing.js';
import type { MailerService } from './mailer.js';
import { PrismaService } from './prisma.service.js';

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

describe.skipIf(prisma === null)('whose an address is (live PostgreSQL)', () => {
  const db = prisma!;
  const [organisationId, workspaceId] = [randomUUID(), randomUUID()];
  const userIds: string[] = [];
  let admin: Principal;

  /** Invitations only. A security notice is told apart by its method. */
  const sent: { to: string; token: string }[] = [];
  const mailer = {
    sendSecurityNotice: async () => ({ messageId: null }),
    sendInvitation: async ({ to }: { to: string }) => {
      sent.push({ to, token: '' });
      return { messageId: null };
    },
    sendWorkspaceInvitation: async (mail: { to: string; invitationUrl: string }) => {
      sent.push({ to: mail.to, token: mail.invitationUrl.split('/').at(-1)! });
      return { messageId: null };
    },
  } as unknown as MailerService;
  const config = { webBaseUrl: 'http://localhost:3000/' } as never;
  const signIns = new SignInsService(db, mailer);
  const users = new UsersService(db);
  const toWorkspace = new WorkspaceInvitationsService(db, mailer, config);
  const toOrganisation = new OrganisationInvitationsService(db, mailer, config);

  const address = (name = 'address') =>
    `${name}-${randomUUID()}@${name === 'home' ? 'home.example' : 'example.org'}`;

  async function account(email: string | null, accountState = 'active'): Promise<string> {
    const id = randomUUID();
    userIds.push(id);
    await db.user.create({ data: { id, email, displayName: 'Ana', accountState } });
    return id;
  }

  /** An account opened at work, with a personal sign-in beside it. */
  async function withTwo() {
    const [work, home] = [address('work'), address('home')];
    const id = await account(work);
    const atWork = await liveSession(db, id, { email: work });
    const atHome = await liveSession(db, id, { email: home, personal: true });
    return { id, work, home, atWork, atHome };
  }

  const principalOf = (userId: string, sessionId: string): Principal => ({
    subject: `user:${userId}`,
    displayName: 'Ana',
    kind: 'human',
    roles: [],
    sessionId,
  });
  const accept = (token: string, who: { userId: string; sessionId: string }) =>
    toWorkspace.accept(token, who, principalOf(who.userId, who.sessionId));

  async function invite(email: string) {
    const request = {
      invitedEmail: email,
      role: 'reader',
      affiliationType: 'independent',
    } as const;
    const { id } = await toWorkspace.create(workspaceId, request, admin);
    return { id, token: sent.at(-1)!.token };
  }
  const statusOf = async (id: string) =>
    (await db.workspaceInvitation.findUniqueOrThrow({ where: { id } })).status;
  const refusal = (code: string) => ({ response: { error: { code } } });

  /** Runs `competing` against an open change, which commits once it is seen to be waited for. */
  async function whileUncommitted(
    hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
    competing: () => Promise<unknown>,
  ): Promise<PromiseSettledResult<unknown>> {
    let settled: Promise<PromiseSettledResult<unknown>[]> | undefined;
    await db.$transaction(
      async (tx) => {
        await hold(tx);
        const [self] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        settled = Promise.allSettled([competing()]);
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const [row] = await db.$queryRaw<{ waiting: bigint }[]>`
            SELECT count(*) AS waiting FROM pg_stat_activity
            WHERE ${self!.pid}::int = ANY (pg_blocking_pids(pid))`;
          if (row!.waiting > 0n) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error('The competing change never waited.');
      },
      { timeout: 15_000 },
    );
    return (await settled!)[0]!;
  }

  beforeAll(async () => {
    await db.organisation.create({ data: { id: organisationId, name: `Host ${organisationId}` } });
    await db.workspace.create({ data: { id: workspaceId, organisationId, name: 'Program' } });
    const id = await account(address('admin'));
    const { sessionId } = await liveSession(db, id);
    admin = principalOf(id, sessionId);
    await db.organisationMembership.create({
      data: { id: randomUUID(), organisationId, userId: id, state: 'active' },
    });
    await db.roleAssignment.create({
      data: {
        id: randomUUID(),
        scopeType: 'organisation',
        organisationId,
        userId: id,
        role: 'admin',
      },
    });
  });
  beforeEach(() => {
    sent.length = 0;
  });

  afterAll(async () => {
    const opened = await db.organisationMembership.findMany({ where: { organisationId } });
    userIds.push(...opened.map(({ userId }) => userId));
    await db.workspaceInvitation.updateMany({
      where: { organisationId },
      data: { acceptedByUserId: null },
    });
    await db.roleAssignment.deleteMany({ where: { OR: [{ organisationId }, { workspaceId }] } });
    await db.workspaceMembership.deleteMany({ where: { workspaceId } });
    await db.workspaceInvitation.deleteMany({ where: { organisationId } });
    await db.invitationNotification.deleteMany({ where: { organisationId } });
    await db.organisationMembership.deleteMany({ where: { organisationId } });
    await db.workspace.deleteMany({ where: { organisationId } });
    await db.organisation.deleteMany({ where: { id: organisationId } });
    await endSignIns(db, userIds);
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.$disconnect();
  });

  describe('is one account’s, or nobody’s', () => {
    it('whichever sign-in has it, and however it is written', async () => {
      const { id, home } = await withTwo();
      expect(await ownerOf(db, home.toUpperCase())).toBe(id);

      // The second sign-in's address is as taken as the first's, by every way in.
      const person = { email: home, displayName: 'Ana', role: 'reader' as const };
      await expect(
        users.create({ email: home.toUpperCase(), displayName: 'Ana' }, admin),
      ).rejects.toMatchObject(refusal('DUPLICATE_EMAIL'));
      await expect(toOrganisation.invite(organisationId, person, admin)).rejects.toMatchObject(
        refusal('DUPLICATE_EMAIL'),
      );
      // And the database refuses it whatever asks.
      const other = await account(address());
      const { signInId } = await liveSession(db, other);
      const refused = { code: 'P2002' };
      await expect(
        db.user.create({
          data: { id: randomUUID(), email: home, displayName: 'x', accountState: 'invited' },
        }),
      ).rejects.toMatchObject(refused);
      for (const email of [home, home.toUpperCase()]) {
        await expect(
          db.identityLink.update({ where: { id: signInId }, data: { email } }),
        ).rejects.toMatchObject(refused);
      }
    });

    it('when many accounts claim it at once', async () => {
      const wanted = address('wanted');
      const claims = await Promise.all(
        Array.from({ length: 4 }, async () => {
          const id = await account(address());
          return (await liveSession(db, id)).signInId;
        }),
      );
      const results = await Promise.allSettled([
        ...claims.map((id) => db.identityLink.update({ where: { id }, data: { email: wanted } })),
        account(wanted, 'invited'),
      ]);
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      expect(await ownerOf(db, wanted)).not.toBeNull();
    });

    it('when the provider reports one for two accounts at once, or while one is invited', async () => {
      for (let round = 0; round < 5; round += 1) {
        const wanted = address('wanted');
        const [first, second] = [await account(address()), await account(address())];
        const [one, two] = [await liveSession(db, first), await liveSession(db, second)];
        await Promise.allSettled([
          signIns.recordAddress(first, one.signInId, wanted),
          signIns.recordAddress(second, two.signInId, wanted),
          users.create({ email: wanted, displayName: 'New' }, admin).then(({ id }) => {
            userIds.push(id);
          }),
        ]);
        const holders = new Set([
          ...(await db.identityLink.findMany({ where: { email: wanted } })).map((l) => l.userId),
          ...(await db.user.findMany({ where: { email: wanted } })).map((u) => u.id),
        ]);
        expect(holders.size).toBe(1);
        expect(await ownerOf(db, wanted)).toBe([...holders][0]);
      }
    });

    it('and is not taken from its account when the provider gives it to another sign-in', async () => {
      const holder = await withTwo();
      const other = await withTwo();
      await signIns.recordAddress(other.id, other.atWork.signInId, holder.home);

      // The other sign-in is left with none. Nobody's account or identity moved.
      expect(
        await db.identityLink.findMany({
          where: { userId: { in: [holder.id, other.id] } },
          select: { id: true, userId: true, email: true },
          orderBy: { linkedAt: 'asc' },
        }),
      ).toEqual([
        { id: holder.atWork.signInId, userId: holder.id, email: holder.work },
        { id: holder.atHome.signInId, userId: holder.id, email: holder.home },
        { id: other.atWork.signInId, userId: other.id, email: null },
        { id: other.atHome.signInId, userId: other.id, email: other.home },
      ]);
      expect(await notificationAddress(db, holder.id)).toBe(holder.work);
      expect(await notificationAddress(db, other.id)).toBe(other.home);
    });

    it.each(['suspended', 'deactivated'])('and stays with a %s account', async (accountState) => {
      const { id, work, home } = await withTwo();
      await db.user.update({ where: { id }, data: { accountState } });
      const other = await account(address());
      const { signInId } = await liveSession(db, other);
      for (const email of [work, home]) {
        await expect(users.create({ email, displayName: 'Heir' }, admin)).rejects.toMatchObject({
          status: 409,
        });
        await signIns.recordAddress(other, signInId, email);
        expect(await ownerOf(db, email)).toBe(id);
      }
      expect(await db.identityLink.count({ where: { userId: id } })).toBe(2);
    });
  });

  describe('decides who an invitation is for', () => {
    it('so it is accepted only by a sign-in that has the address, while its session lasts', async () => {
      const { id, work, home, atWork, atHome } = await withTwo();
      // Sent to the private address: the employer's sign-in is not it.
      const toHome = await invite(home);
      await expect(accept(toHome.token, atWork)).rejects.toMatchObject(
        refusal('INVITATION_EMAIL_MISMATCH'),
      );
      const { sessionId, token } = await anotherSession(db, id, atHome.signInId);
      expect(token).not.toBe('');
      await db.authSession.delete({ where: { id: sessionId } });
      await expect(accept(toHome.token, { userId: id, sessionId })).rejects.toMatchObject(
        refusal('UNAUTHENTICATED'),
      );
      // Nor by naming a session of somebody else.
      const stranger = await withTwo();
      await expect(
        accept(toHome.token, { userId: id, sessionId: stranger.atHome.sessionId }),
      ).rejects.toMatchObject(refusal('UNAUTHENTICATED'));
      await db.user.update({ where: { id }, data: { accountState: 'suspended' } });
      await expect(accept(toHome.token, atHome)).rejects.toMatchObject(refusal('UNAUTHENTICATED'));
      await db.user.update({ where: { id }, data: { accountState: 'active' } });
      expect(await statusOf(toHome.id)).toBe('pending');

      // One to the work address is for the work sign-in alone: that the
      // personal one is on the same account, and verified, is not enough.
      const { token: toWork } = await invite(work);
      await expect(accept(toWork, atHome)).rejects.toMatchObject(
        refusal('INVITATION_EMAIL_MISMATCH'),
      );
      await signIns.withholdAddress(id, atWork.signInId);
      for (const session of [atWork, atHome]) {
        await expect(accept(toWork, session)).rejects.toMatchObject(
          refusal('INVITATION_EMAIL_MISMATCH'),
        );
      }
      await signIns.recordAddress(id, atWork.signInId, work);
      await accept(toWork, atWork);
      expect(
        await db.workspaceMembership.findUniqueOrThrow({
          where: { workspaceId_userId: { workspaceId, userId: id } },
        }),
      ).toMatchObject({ identityLinkId: atWork.signInId });
    });

    it('and ends with the address, so whoever has it next inherits nothing', async () => {
      const { id, work, atHome, atWork } = await withTwo();
      const { id: invitationId, token } = await invite(work);
      await signIns.remove(id, atHome.token, atWork.signInId);
      expect(await statusOf(invitationId)).toBe('revoked');
      const [ended] = await db.auditEvent.findMany({
        where: { subjectId: invitationId, action: 'workspace_invitation.revoked' },
      });
      expect(ended?.metadata).toMatchObject({ reason: 'address_removed' });
      await expect(accept(token, atHome)).rejects.toMatchObject({ status: 403 });

      // The mailbox is left alone at first, by every way in.
      await expect(invite(work)).rejects.toMatchObject(refusal('ADDRESS_REMOVED'));
      const opening = () => users.create({ email: work, displayName: 'New starter' }, admin);
      await expect(opening()).rejects.toMatchObject(refusal('ADDRESS_REMOVED'));

      // In time the employer gives it to somebody new, whose account starts empty.
      await db.removedAddress.update({
        where: { addressHash: sha256(work) },
        data: { quarantinedUntil: new Date() },
      });
      const { id: starter } = await opening();
      userIds.push(starter);
      expect(starter).not.toBe(id);
      await db.user.update({ where: { id: starter }, data: { accountState: 'active' } });
      const atStarter = await liveSession(db, starter, { email: work });
      await expect(accept(token, atStarter)).rejects.toMatchObject(
        refusal('INVITATION_NOT_PENDING'),
      );
      const theirs = { where: { userId: starter } };
      expect(await db.workspaceMembership.count(theirs)).toBe(0);
      expect(await db.organisationMembership.count(theirs)).toBe(0);
      expect(await db.roleAssignment.count(theirs)).toBe(0);
      // Invited afresh, they get in as themselves.
      await expect(accept((await invite(work)).token, atStarter)).resolves.toMatchObject({
        workspaceId,
      });
      expect(await db.workspaceMembership.count({ where: { userId: id } })).toBe(0);
    });

    it('also when the address goes at the moment of accepting', async () => {
      const { id, work, atHome, atWork } = await withTwo();
      const { token } = await invite(work);
      // Accepting waits for the removal, and then finds the session and address gone.
      const accepted = await whileUncommitted(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "witness_user" WHERE "id" = ${id}::uuid FOR UPDATE`;
          await tx.identityLink.delete({ where: { id: atWork.signInId } });
        },
        () => accept(token, atHome),
      );
      expect(accepted).toMatchObject({
        status: 'rejected',
        reason: refusal('INVITATION_EMAIL_MISMATCH'),
      });
      expect(await db.workspaceMembership.count({ where: { userId: id } })).toBe(0);
    });

    it('racing removal: it is accepted before, or not at all', async () => {
      for (let round = 0; round < 6; round += 1) {
        const { id, work, atHome, atWork } = await withTwo();
        const { id: invitationId, token } = await invite(work);
        const [removal, accepted] = await Promise.allSettled([
          signIns.remove(id, atHome.token, atWork.signInId),
          accept(token, atWork),
        ]);
        expect(removal.status).toBe('fulfilled');
        const joined = accepted.status === 'fulfilled';
        expect(await statusOf(invitationId)).toBe(joined ? 'accepted' : 'revoked');
        expect(await db.workspaceMembership.count({ where: { userId: id } })).toBe(joined ? 1 : 0);
        // Accepted from work a moment earlier, it is the owner's now and nobody else's.
        if (joined) {
          const membership = await db.workspaceMembership.findFirstOrThrow({
            where: { userId: id },
          });
          expect(membership.identityLinkId).toBeNull();
        }
      }
    });

    it('racing removal: an invitation made or sent again never outlives the address', async () => {
      for (let round = 0; round < 6; round += 1) {
        const { id, work, atHome, atWork } = await withTwo();
        const first = await invite(work);
        await Promise.allSettled([
          signIns.remove(id, atHome.token, atWork.signInId),
          toWorkspace.resend(workspaceId, first.id, admin),
          invite(work),
        ]);
        expect(
          await db.workspaceInvitation.count({ where: { invitedEmail: work, status: 'pending' } }),
        ).toBe(0);
      }
    });
  });

  describe('decides who is invited to a workspace', () => {
    const inviting = (email: string) => {
      const before = sent.length;
      return { made: invite(email), nothingSent: () => expect(sent).toHaveLength(before) };
    };

    it('so one that an account has is written to only while it is confirmed', async () => {
      const { id, work, home, atWork } = await withTwo();
      const { id: invitationId, token } = await invite(work);
      expect(sent.at(-1)).toMatchObject({ to: work });
      await signIns.withholdAddress(id, atWork.signInId);

      for (const written of [work, ` ${work.toUpperCase()} `]) {
        const { made, nothingSent } = inviting(written);
        await expect(made).rejects.toMatchObject(refusal('ADDRESS_NOT_CONFIRMED'));
        nothingSent();
      }
      const before = sent.length;
      await expect(toWorkspace.resend(workspaceId, invitationId, admin)).rejects.toMatchObject(
        refusal('ADDRESS_NOT_CONFIRMED'),
      );
      // Nor is one that was queued before it was withheld.
      const actor = (await db.actor.findFirst())!;
      await (toWorkspace as unknown as Record<string, (...args: unknown[]) => Promise<void>>)[
        'deliver'
      ]!(invitationId, token, actor);
      expect(sent).toHaveLength(before);
      expect(
        await db.workspaceInvitation.findUniqueOrThrow({ where: { id: invitationId } }),
      ).toMatchObject({ status: 'pending', deliveryStatus: 'failed' });

      // Their other address is unaffected, and this one is again once vouched for.
      await invite(home);
      expect(sent.at(-1)).toMatchObject({ to: home });
      await signIns.recordAddress(id, atWork.signInId, work);
      await toWorkspace.resend(workspaceId, invitationId, admin);
      expect(sent.at(-1)).toMatchObject({ to: work });
    });

    it('and never one that an account in use has without any sign-in confirming it', async () => {
      for (const state of ['active', 'suspended', 'deactivated']) {
        const email = address();
        await liveSession(db, await account(email, state), { email: address() });
        const { made, nothingSent } = inviting(email);
        await expect(made).rejects.toMatchObject(refusal('ADDRESS_NOT_CONFIRMED'));
        nothingSent();
      }
    });

    it('while a new person is, also one invited elsewhere who has never signed in', async () => {
      const [unknown, waiting] = [address(), address()];
      await account(waiting, 'invited');
      for (const email of [unknown, waiting]) {
        await invite(email);
        expect(sent.at(-1)).toMatchObject({ to: email });
      }
    });
  });

  describe('decides where Witness writes', () => {
    it('so an address no longer verified gets nothing, even for a suspended account', async () => {
      for (const accountState of ['active', 'suspended']) {
        const { id, work, home, atWork } = await withTwo();
        const { id: invitationId } = await invite(work);
        await db.user.update({ where: { id }, data: { accountState } });
        expect(await notificationAddress(db, id)).toBe(work);
        await signIns.recordAddress(id, atWork.signInId, null);
        expect(await notificationAddress(db, id)).toBe(home);
        expect(await statusOf(invitationId)).toBe('revoked');
        expect(await ownerOf(db, work)).toBeNull();
        // The sign-in itself is kept: it may yet be verified again.
        expect(await db.identityLink.count({ where: { userId: id } })).toBe(2);
      }
    });

    it('and a personal address that goes is not replaced by a work one', async () => {
      const { id, home, atHome } = await withTwo();
      await db.user.update({ where: { id }, data: { notificationEmail: home } });
      await signIns.recordAddress(id, atHome.signInId, null);
      const { notificationEmail } = await db.user.findUniqueOrThrow({ where: { id } });
      expect(notificationEmail).toBeNull();
      expect(await notificationAddress(db, id)).toBeNull();
    });

    it('and is asked again when sending, however long ago the message was queued', async () => {
      const { id, work, home, atHome, atWork } = await withTwo();
      const actor = (await db.actor.findFirst())!;
      const { id: invitationId, token } = await invite(work);

      // Waiting to join an organisation, at the address the account had then.
      const membershipId = randomUUID();
      await db.organisationMembership.create({
        data: { id: membershipId, organisationId, userId: id, state: 'on_hold' },
      });
      await db.invitationNotification.create({
        data: {
          id: randomUUID(),
          organisationId,
          userId: id,
          membershipId,
          recipientEmail: work,
          accountableUserId: admin.subject.slice('user:'.length),
          status: 'pending',
        },
      });
      const queued = [
        () =>
          (toWorkspace as unknown as Record<string, (...args: unknown[]) => Promise<void>>)[
            'deliver'
          ]!(invitationId, token, actor),
        () =>
          (toOrganisation as unknown as Record<string, (...args: unknown[]) => Promise<void>>)[
            'deliver'
          ]!(organisationId, id, 'Host', 'reader', membershipId, actor),
      ];
      sent.length = 0;
      for (const send of queued) await send();
      expect(sent.map(({ to }) => to)).toEqual([work, work]);

      sent.length = 0;
      await signIns.remove(id, atHome.token, atWork.signInId);
      for (const send of queued) await send();
      expect(sent).toEqual([]);
      expect(
        (await db.organisationMembership.findUniqueOrThrow({ where: { id: membershipId } })).state,
      ).toBe('revoked');
      expect(await notificationAddress(db, id)).toBe(home);
    });

    it('and an invitation sent again leaves the earlier message unsent', async () => {
      const { work } = await withTwo();
      const { id, token } = await invite(work);
      await toWorkspace.resend(workspaceId, id, admin);
      sent.length = 0;
      const actor = (await db.actor.findFirst())!;
      await (toWorkspace as unknown as Record<string, (...args: unknown[]) => Promise<void>>)[
        'deliver'
      ]!(id, token, actor);
      expect(sent).toEqual([]);
    });

    it('racing removal: nothing is sent once it is done', async () => {
      for (let round = 0; round < 6; round += 1) {
        const { id, work, atHome, atWork } = await withTwo();
        const { id: invitationId } = await invite(work);
        let atRemoval = -1;
        await Promise.allSettled([
          signIns.remove(id, atHome.token, atWork.signInId).then(() => {
            atRemoval = sent.filter(({ to }) => to === work).length;
          }),
          ...[1, 2, 3].map(() => toWorkspace.resend(workspaceId, invitationId, admin)),
        ]);
        expect(atRemoval).toBeGreaterThan(-1);
        expect(sent.filter(({ to }) => to === work)).toHaveLength(atRemoval);
      }
    });
  });
});
