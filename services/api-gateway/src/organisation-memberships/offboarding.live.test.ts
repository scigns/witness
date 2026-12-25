/**
 * Real-PostgreSQL proof of the offboarding rules (ADR-0035): what a departing
 * member issued or held is withdrawn, what belongs to the institution or was
 * authorised independently stays, history is not altered, and nothing issued
 * or used at the same moment slips through.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { WitnessRole } from '@witness/contracts';

import { AuthenticationService } from '../authn/authentication.service.js';
import { SessionService } from '../authn/session.service.js';
import type { Principal } from '../authz/authorization.port.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { OrganisationInvitationsService } from '../organisation-invitations/organisation-invitations.service.js';
import { SessionJoinService } from '../session-join/session-join.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { WorkspaceInvitationsService } from '../workspace-invitations/workspace-invitations.service.js';
import { OrganisationMembershipsService } from './organisation-memberships.service.js';

type Transaction = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[offboarding.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[offboarding.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();
const HTTP = { headers: {}, socket: { remoteAddress: '203.0.113.9' } } as never;
const HOUR = 3_600_000;

describe.skipIf(prisma === null)('organisation offboarding (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const tokens: string[] = [];
  const mailer = {
    sendInvitation: async () => ({ messageId: null }),
    sendWorkspaceInvitation: async ({ invitationUrl }: { invitationUrl: string }) => {
      tokens.push(invitationUrl.split('/').at(-1)!);
      return { messageId: null };
    },
  };
  const config = { webBaseUrl: 'http://localhost:3000' };
  const memberships = new OrganisationMembershipsService(db);
  const invitations = new WorkspaceInvitationsService(db, mailer as never, config as never);
  const organisationInvitations = new OrganisationInvitationsService(
    db,
    mailer as never,
    config as never,
  );
  const joins = new SessionJoinService(db, new SessionService(db));
  const sessions = new SessionsService(db);

  const organisationId = randomUUID();
  const otherOrganisationId = randomUUID();
  const workspaceId = randomUUID();
  const otherWorkspaceId = randomUUID();
  const userIds: string[] = [];

  let admin: Principal;
  let leaver: Principal;
  let colleague: Principal;

  const idOf = (principal: Principal) => principal.subject.slice('user:'.length);

  async function person(name: string, accountState = 'active'): Promise<Principal> {
    const id = randomUUID();
    userIds.push(id);
    await db.user.create({
      data: { id, email: `${name}-${id}@test.example`, displayName: name, accountState },
    });
    return { subject: `user:${id}`, displayName: name, kind: 'human', roles: [] };
  }

  async function belongs(who: Principal, organisation: string, role: WitnessRole): Promise<void> {
    const userId = idOf(who);
    await db.organisationMembership.create({
      data: { id: randomUUID(), organisationId: organisation, userId, state: 'active' },
    });
    await db.roleAssignment.create({
      data: {
        id: randomUUID(),
        scopeType: 'organisation',
        organisationId: organisation,
        userId,
        role,
      },
    });
  }

  async function membershipOf(who: Principal, organisation = organisationId) {
    return db.organisationMembership.findUniqueOrThrow({
      where: { organisationId_userId: { organisationId: organisation, userId: idOf(who) } },
    });
  }

  async function change(who: Principal, action: 'suspend' | 'revoke' | 'activate') {
    const { id } = await membershipOf(who);
    return memberships.transition(organisationId, id, { action }, admin);
  }

  async function session(
    facilitator: Principal,
    status = 'open',
    where = { organisationId, workspaceId },
  ): Promise<string> {
    const id = randomUUID();
    await db.coDesignSession.create({
      data: {
        id,
        ...where,
        title: `Synthetic ${status}`,
        purpose: 'Offboarding.',
        sessionType: 'co_design_workshop',
        deliveryMode: 'in_person',
        primaryFacilitatorId: idOf(facilitator),
        status,
        participantVisibility: 'facilitators_only',
      },
    });
    return id;
  }

  const share = (sessionId: string, by: Principal) =>
    joins.create(workspaceId, sessionId, { governanceMode: 'anonymous', expiresInMinutes: 60 }, by);
  const join = (token: string, clientRequestId = randomUUID()) =>
    joins.join(token, { clientRequestId }, HTTP);
  const linkStatus = async (id: string) =>
    (await db.sessionJoinLink.findUniqueOrThrow({ where: { id } })).status;

  async function invite(by: Principal, email = `guest-${randomUUID()}@test.example`) {
    const view = await invitations.create(
      workspaceId,
      { invitedEmail: email, role: 'reader', affiliationType: 'independent' },
      by,
    );
    return { id: view.id, email, token: tokens.at(-1)! };
  }
  const invitationStatus = async (id: string) =>
    (await db.workspaceInvitation.findUniqueOrThrow({ where: { id } })).status;

  async function accept(invitation: { email: string; token: string }) {
    const guest = await person('Guest');
    return invitations.accept(invitation.token, idOf(guest), invitation.email, guest);
  }

  async function captureToken(
    who: Principal,
    where: { organisationId: string; workspaceId: string },
  ) {
    const sessionId = await session(who, 'open', where);
    const participantId = randomUUID();
    const id = randomUUID();
    await db.sessionParticipant.create({
      data: {
        id: participantId,
        ...where,
        sessionId,
        linkedUserId: idOf(who),
        displayName: who.displayName,
        participantType: 'participant',
        participationMode: 'in_person',
        identityMode: 'named',
        identityVisibility: 'facilitators_only',
        invitationStatus: 'accepted',
        attendanceStatus: 'present',
      },
    });
    await db.participantCaptureToken.create({
      data: {
        id,
        participantId,
        tokenHash: createHash('sha256').update(id).digest('hex'),
        expiresAt: new Date(Date.now() + HOUR),
      },
    });
    return { id, participantId };
  }
  const tokenRevoked = async (id: string) =>
    (await db.participantCaptureToken.findUniqueOrThrow({ where: { id } })).revokedAt !== null;

  const events = (subjectId: string, action: string) =>
    db.auditEvent.findMany({
      where: { subjectId, action },
      include: { actor: { select: { subject: true } } },
    });

  /** Run `competing` against an open transaction, committing once it is provably waiting on it. */
  async function whileUncommitted(
    hold: (tx: Transaction) => Promise<unknown>,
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
    for (const id of [organisationId, otherOrganisationId]) {
      await db.organisation.create({ data: { id, name: `Offboarding ${id}` } });
    }
    await db.workspace.create({ data: { id: workspaceId, name: 'Programme', organisationId } });
    await db.workspace.create({
      data: { id: otherWorkspaceId, name: 'Elsewhere', organisationId: otherOrganisationId },
    });
    admin = await person('Admin');
    await belongs(admin, organisationId, 'admin');
  });

  beforeEach(async () => {
    leaver = await person('Leaver');
    colleague = await person('Colleague');
    await belongs(leaver, organisationId, 'admin');
    await belongs(colleague, organisationId, 'facilitator');
  });

  afterAll(async () => {
    const scope = { workspaceId: { in: [workspaceId, otherWorkspaceId] } };
    const organisations = { in: [organisationId, otherOrganisationId] };
    const actors = { subject: { in: userIds.map((id) => `user:${id}`) } };
    await db.sessionJoinAttempt.deleteMany({ where: { joinLink: scope } });
    await db.sessionJoinLink.deleteMany({ where: scope });
    await db.coDesignSession.deleteMany({ where: scope });
    await db.roleAssignment.deleteMany({ where: { userId: { in: userIds } } });
    await db.roleAssignment.deleteMany({ where: { organisationId: organisations } });
    await db.workspaceMembership.deleteMany({ where: scope });
    await db.workspaceInvitation.deleteMany({ where: scope });
    await db.invitationNotification.deleteMany({ where: { organisationId: organisations } });
    const invited = await db.organisationMembership.findMany({
      where: { organisationId: organisations },
      select: { userId: true },
    });
    await db.organisationMembership.deleteMany({ where: { organisationId: organisations } });
    await db.identityLink.deleteMany({
      where: { userId: { in: invited.map((row) => row.userId) } },
    });
    await db.auditEvent.deleteMany({ where: { actor: actors } });
    await db.workspace.deleteMany({ where: { id: { in: [workspaceId, otherWorkspaceId] } } });
    await db.organisation.deleteMany({ where: { id: organisations } });
    await db.user.deleteMany({
      where: { id: { in: [...userIds, ...invited.map((row) => row.userId)] } },
    });
    await db.actor.deleteMany({ where: actors });
    await db.$disconnect();
  });

  describe('pending invitations', () => {
    it('are cancelled with the issuer’s membership, and say why in the audit trail', async () => {
      const theirs = await invite(leaver);
      const someoneElses = await invite(admin);

      await change(leaver, 'revoke');

      expect(await invitationStatus(theirs.id)).toBe('revoked');
      await expect(accept(theirs)).rejects.toThrow();
      const [event] = await events(theirs.id, 'workspace_invitation.revoked');
      expect(event?.metadata).toMatchObject({ reason: 'issuer_left_organisation' });
      expect(event?.actor.subject).toBe(admin.subject);

      expect(await invitationStatus(someoneElses.id)).toBe('pending');
      await expect(accept(someoneElses)).resolves.toMatchObject({ workspaceId });
    });

    it('survive when an organisation administrator took them over first', async () => {
      const invitation = await invite(leaver);
      const view = await invitations.takeOver(workspaceId, invitation.id, admin);
      expect(view).toMatchObject({ inviterDisplayName: 'Leaver', takenOverByDisplayName: 'Admin' });

      await change(leaver, 'revoke');

      expect(await invitationStatus(invitation.id)).toBe('pending');
      expect(await events(invitation.id, 'workspace_invitation.taken_over')).toHaveLength(1);
      await expect(accept(invitation)).resolves.toMatchObject({ workspaceId });
    });

    it('are cancelled with whoever took them over, not with the original inviter', async () => {
      const second = await person('Second');
      await belongs(second, organisationId, 'admin');
      const invitation = await invite(leaver);
      await invitations.takeOver(workspaceId, invitation.id, second);

      await change(second, 'revoke');

      expect(await invitationStatus(invitation.id)).toBe('revoked');
    });

    it('cannot be taken over by someone who does not administer the organisation', async () => {
      const invitation = await invite(leaver);
      const outsider = await person('Outsider');
      await belongs(outsider, otherOrganisationId, 'admin');

      for (const who of [colleague, outsider]) {
        await expect(invitations.takeOver(workspaceId, invitation.id, who)).rejects.toMatchObject({
          response: { error: { code: 'INSTITUTIONAL_ADMINISTRATOR_REQUIRED' } },
        });
      }
    });

    it('are refused, not cancelled, while the issuer is suspended', async () => {
      const invitation = await invite(leaver);
      await change(leaver, 'suspend');

      await expect(accept(invitation)).rejects.toMatchObject({
        response: { error: { code: 'INVITATION_ISSUER_LEFT' } },
      });
      expect(await invitationStatus(invitation.id)).toBe('pending');

      await change(leaver, 'activate');
      await expect(accept(invitation)).resolves.toMatchObject({ workspaceId });
    });

    it('to the organisation itself follow the same rule, and can be sent again', async () => {
      const send = (by: Principal, email: string) =>
        organisationInvitations.invite(
          organisationId,
          { email, displayName: 'New person', role: 'reader' },
          by,
        );
      const stateOf = async (id: string) =>
        (await db.organisationMembership.findUniqueOrThrow({ where: { id } })).state;
      const cancelled = await send(leaver, `a-${randomUUID()}@test.example`);
      const kept = await send(leaver, `b-${randomUUID()}@test.example`);
      const signedIn = await send(leaver, `c-${randomUUID()}@test.example`);
      await db.user.update({ where: { id: signedIn.userId }, data: { accountState: 'active' } });
      await organisationInvitations.takeOver(organisationId, kept.userId, admin);

      await change(leaver, 'revoke');

      expect(await stateOf(cancelled.membershipId)).toBe('revoked');
      expect(await stateOf(kept.membershipId)).toBe('invited');
      expect(await stateOf(signedIn.membershipId)).toBe('invited');
      const pending = await organisationInvitations.listPending(organisationId);
      expect(pending.map((row) => row.userId)).not.toContain(cancelled.userId);
      await expect(
        organisationInvitations.resend(organisationId, cancelled.userId, admin),
      ).rejects.toThrow();

      const again = await organisationInvitations.invite(
        organisationId,
        { email: cancelled.email, displayName: 'New person', role: 'contributor' },
        admin,
      );
      expect(again).toMatchObject({ membershipId: cancelled.membershipId, role: 'contributor' });
      expect(await stateOf(cancelled.membershipId)).toBe('invited');
      expect(
        await events(cancelled.membershipId, 'organisation_membership.reinvited'),
      ).toHaveLength(1);
    });
  });

  it('to the organisation wait at first sign-in while whoever answers for them is suspended', async () => {
    const email = `first-${randomUUID()}@test.example`;
    const invited = await organisationInvitations.invite(
      organisationId,
      { email, displayName: 'New person', role: 'reader' },
      leaver,
    );
    const authentication = new AuthenticationService(
      db,
      { provider: 'keycloak' } as never,
      new SessionService(db),
      'http://localhost/callback',
      30,
    ) as unknown as {
      resolveWitnessUser(identity: object): Promise<{ id: string }>;
    };
    const signIn = () =>
      authentication.resolveWitnessUser({
        subject: `kc-${invited.userId}`,
        email,
        emailVerified: true,
      });

    await change(leaver, 'suspend');
    await expect(signIn()).rejects.toMatchObject({ reason: 'invitation_paused' });
    expect(await db.identityLink.count({ where: { userId: invited.userId } })).toBe(0);

    await organisationInvitations.takeOver(organisationId, invited.userId, admin);
    await expect(signIn()).resolves.toMatchObject({ id: invited.userId });
  });

  describe('handing a session over', () => {
    const give = (id: string, to: Principal, by: Principal, expectedVersion = 1) =>
      sessions.update(workspaceId, id, { primaryFacilitatorId: idOf(to), expectedVersion }, by);

    it('needs someone who can run sessions in that workspace, not just a member', async () => {
      const reader = await person('Reader');
      await belongs(reader, organisationId, 'reader');
      const shutOut = await person('ShutOut');
      await belongs(shutOut, organisationId, 'facilitator');
      await db.workspaceMembership.create({
        data: { id: randomUUID(), workspaceId, userId: idOf(shutOut), state: 'suspended' },
      });
      const neverSignedIn = await person('Invited', 'invited');
      await belongs(neverSignedIn, organisationId, 'facilitator');
      const id = await session(leaver, 'scheduled');

      for (const who of [reader, shutOut, neverSignedIn]) {
        await expect(give(id, who, admin)).rejects.toMatchObject({
          response: { error: { code: 'FACILITATOR_NOT_ELIGIBLE' } },
        });
      }
      await expect(give(id, colleague, admin)).resolves.toBeDefined();
    });

    it('is an administrator’s decision once the owner has left, and names everyone', async () => {
      const id = await session(leaver, 'scheduled');
      await change(leaver, 'revoke');

      await expect(give(id, colleague, colleague)).rejects.toMatchObject({
        response: { error: { code: 'INSTITUTIONAL_ADMINISTRATOR_REQUIRED' } },
      });
      await give(id, colleague, admin);

      const [event, ...rest] = await events(id, 'co_design_session.facilitator_changed');
      expect(rest).toEqual([]);
      expect(event).toMatchObject({
        metadata: { from: idOf(leaver), to: idOf(colleague) },
        actor: { subject: admin.subject },
      });
      expect(Date.now() - event!.occurredAt.getTime()).toBeLessThan(60_000);
    });

    it('does not go through to someone leaving at the same moment', async () => {
      const id = await session(leaver, 'scheduled');
      const { id: membershipId } = await membershipOf(colleague);

      const given = await whileUncommitted(
        (tx) =>
          tx.organisationMembership.update({
            where: { id: membershipId },
            data: { state: 'revoked' },
          }),
        () => give(id, colleague, admin),
      );

      expect(given.status).toBe('rejected');
      expect(
        (await db.coDesignSession.findUniqueOrThrow({ where: { id } })).primaryFacilitatorId,
      ).toBe(idOf(leaver));
    });
  });

  describe('join links', () => {
    it('keep working for a session someone else at the organisation facilitates', async () => {
      const link = await share(await session(colleague), leaver);
      await change(leaver, 'revoke');

      expect(await linkStatus(link.id)).toBe('active');
      await expect(join(link.token)).resolves.toMatchObject({ workspaceId });
    });

    it('stop when the person who left was the only one answering for the session', async () => {
      const link = await share(await session(leaver), leaver);
      const clientRequestId = randomUUID();
      await join(link.token, clientRequestId);

      await change(leaver, 'revoke');

      expect(await linkStatus(link.id)).toBe('revoked');
      await expect(join(link.token)).rejects.toThrow();
      // A retry of an earlier join must not mint a fresh capture token either.
      await expect(join(link.token, clientRequestId)).rejects.toThrow();
      const [event] = await events(link.id, 'session_join_link.revoked');
      expect(event?.metadata).toMatchObject({ reason: 'issuer_left_organisation' });
    });

    it('stop when the last accountable facilitator follows the issuer out', async () => {
      const link = await share(await session(colleague), leaver);
      await change(leaver, 'revoke');
      await change(colleague, 'revoke');

      expect(await linkStatus(link.id)).toBe('revoked');
    });

    it('stop when two people answering for one session leave at the same moment', async () => {
      const link = await share(await session(colleague), leaver);
      await Promise.all([change(leaver, 'revoke'), change(colleague, 'revoke')]);

      await expect(join(link.token)).rejects.toThrow();
    });

    it('are refused, not revoked, while the only person answering is suspended', async () => {
      const link = await share(await session(leaver), leaver);
      await change(leaver, 'suspend');
      await expect(join(link.token)).rejects.toMatchObject({
        response: { error: { code: 'JOIN_LINK_UNATTENDED' } },
      });

      await change(leaver, 'activate');
      await expect(join(link.token)).resolves.toMatchObject({ workspaceId });
    });

    it('need a facilitator who can still run sessions there', async () => {
      const link = await share(await session(colleague), leaver);
      await db.roleAssignment.updateMany({
        where: { userId: idOf(colleague), organisationId },
        data: { role: 'reader' },
      });
      await change(leaver, 'revoke');

      expect(await linkStatus(link.id)).toBe('revoked');
    });

    it('are not brought back by reinstatement if revoked or expired meanwhile', async () => {
      const revoked = await share(await session(leaver), leaver);
      const expired = await share(await session(leaver), leaver);
      const invitation = await invite(leaver);
      await change(leaver, 'suspend');
      await joins.revoke(workspaceId, revoked.sessionId, revoked.id, admin);
      await invitations.revoke(workspaceId, invitation.id, admin);
      await db.sessionJoinLink.update({
        where: { id: expired.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });

      await change(leaver, 'activate');

      await expect(join(revoked.token)).rejects.toThrow();
      await expect(join(expired.token)).rejects.toThrow();
      await expect(accept(invitation)).rejects.toThrow();
    });

    it('stay paused, not revoked, when someone leaves while the other is only suspended', async () => {
      const link = await share(await session(colleague), leaver);
      await change(colleague, 'suspend');
      await change(leaver, 'revoke');
      expect(await linkStatus(link.id)).toBe('active');
      await expect(join(link.token)).rejects.toThrow();

      await change(colleague, 'activate');
      await expect(join(link.token)).resolves.toBeDefined();
    });

    it('are judged on the session as it is at confirmation, not as it was previewed', async () => {
      const own = await session(leaver);
      const link = await share(own, leaver);
      const { id } = await membershipOf(leaver);
      expect((await memberships.offboarding(organisationId, id)).joinLinks[0]?.outcome).toBe(
        'withdrawn',
      );

      const left = await whileUncommitted(
        (tx) =>
          tx.coDesignSession.update({
            where: { id: own },
            data: { primaryFacilitatorId: idOf(colleague) },
          }),
        () => change(leaver, 'revoke'),
      );

      expect(left.status).toBe('fulfilled');
      expect(await linkStatus(link.id)).toBe('active');
    });

    it('end when the session closes, and do not come back when it reopens', async () => {
      const sessionId = await session(colleague);
      const link = await share(sessionId, colleague);

      await sessions.transition(
        workspaceId,
        sessionId,
        { action: 'close', expectedVersion: 1 },
        admin,
      );
      expect(await linkStatus(link.id)).toBe('revoked');
      const [event] = await events(link.id, 'session_join_link.revoked');
      expect(event?.metadata).toMatchObject({ reason: 'session_ended' });
      await expect(share(sessionId, colleague)).rejects.toMatchObject({
        response: { error: { code: 'SESSION_OVER' } },
      });

      await sessions.transition(
        workspaceId,
        sessionId,
        { action: 'reopen', reason: 'More to hear.', expectedVersion: 2 },
        admin,
      );
      await expect(join(link.token)).rejects.toThrow();
      await expect(join((await share(sessionId, colleague)).token)).resolves.toBeDefined();
    });
  });

  it('revokes only the capture links that rested on the ended membership', async () => {
    await belongs(leaver, otherOrganisationId, 'reader');
    const derived = await captureToken(leaver, { organisationId, workspaceId });
    const elsewhere = await captureToken(leaver, {
      organisationId: otherOrganisationId,
      workspaceId: otherWorkspaceId,
    });
    await db.workspaceMembership.create({
      data: {
        id: randomUUID(),
        workspaceId,
        userId: idOf(colleague),
        state: 'active',
        affiliationType: 'independent',
      },
    });
    const independent = await captureToken(colleague, { organisationId, workspaceId });

    await change(leaver, 'revoke');
    await change(colleague, 'revoke');

    expect(await tokenRevoked(derived.id)).toBe(true);
    expect(await tokenRevoked(elsewhere.id)).toBe(false);
    expect(await tokenRevoked(independent.id)).toBe(false);
    expect((await membershipOf(leaver, otherOrganisationId)).state).toBe('active');
    expect(
      await events(derived.participantId, 'session_participant.capture_access_revoked'),
    ).toHaveLength(1);
  });

  it('shows beforehand exactly what will happen, and who still needs a facilitator after', async () => {
    const invitation = await invite(leaver);
    const own = await session(leaver, 'scheduled');
    await session(leaver, 'closed');
    const kept = await share(await session(colleague), leaver);
    const lost = await share(own, leaver);
    const { id } = await membershipOf(leaver);

    const before = await memberships.offboarding(organisationId, id);
    expect(before.pendingInvitations.map((row) => row.id)).toEqual([invitation.id]);
    expect(new Map(before.joinLinks.map((row) => [row.id, row.outcome]))).toEqual(
      new Map([
        [kept.id, 'usable'],
        [lost.id, 'withdrawn'],
      ]),
    );
    expect(before.sessionsNeedingFacilitator).toMatchObject([{ id: own, status: 'scheduled' }]);

    await change(leaver, 'revoke');
    expect(await linkStatus(kept.id)).toBe('active');
    expect(await linkStatus(lost.id)).toBe('revoked');
    expect(
      (await memberships.offboarding(organisationId, id)).sessionsNeedingFacilitator,
    ).toHaveLength(1);

    await sessions.update(
      workspaceId,
      own,
      { primaryFacilitatorId: idOf(colleague), expectedVersion: 1 },
      admin,
    );
    expect((await memberships.offboarding(organisationId, id)).sessionsNeedingFacilitator).toEqual(
      [],
    );
    await expect(memberships.offboarding(otherOrganisationId, id)).rejects.toThrow();
  });

  it('leaves the leaver’s records and earlier audit events exactly as they were', async () => {
    const recordId = randomUUID();
    const invitation = await invite(leaver);
    const actor = await db.actor.findUniqueOrThrow({ where: { subject: leaver.subject } });
    await db.auditEvent.create({
      data: {
        id: recordId,
        subjectType: 'workspace',
        subjectId: workspaceId,
        action: 'workspace.details_updated',
        actorId: actor.id,
        occurredAt: new Date(),
        hash: randomUUID().replaceAll('-', '').padEnd(64, '0'),
        metadata: {},
      },
    });
    const history = () =>
      db.auditEvent.findMany({ where: { actorId: actor.id }, orderBy: { sequence: 'asc' } });
    const before = await history();
    const { inviterId, createdAt } = await db.workspaceInvitation.findUniqueOrThrow({
      where: { id: invitation.id },
    });

    await change(leaver, 'revoke');

    expect(await history()).toEqual(before);
    expect(
      await db.workspaceInvitation.findUniqueOrThrow({ where: { id: invitation.id } }),
    ).toMatchObject({ inviterId, createdAt });
  });

  describe('at the same moment as', () => {
    const end = (tx: Transaction, id: string) =>
      tx.organisationMembership.update({ where: { id }, data: { state: 'revoked' } });

    it('an invitation or link being issued: it is not issued', async () => {
      const sessionId = await session(colleague);
      const { id } = await membershipOf(leaver);
      const count = await db.workspaceInvitation.count({ where: { inviterId: idOf(leaver) } });

      const issued = await whileUncommitted(
        (tx) => end(tx, id),
        () => invite(leaver),
      );
      expect(issued).toMatchObject({
        status: 'rejected',
        reason: { response: { error: { code: 'ORGANISATION_ACCESS_ENDED' } } },
      });
      expect(await db.workspaceInvitation.count({ where: { inviterId: idOf(leaver) } })).toBe(
        count,
      );
      await expect(share(sessionId, leaver)).rejects.toMatchObject({
        response: { error: { code: 'ORGANISATION_ACCESS_ENDED' } },
      });
    });

    it('an invitation being accepted: it is refused', async () => {
      const invitation = await invite(leaver);
      const { id } = await membershipOf(leaver);

      const accepted = await whileUncommitted(
        (tx) => end(tx, id),
        () => accept(invitation),
      );

      expect(accepted).toMatchObject({
        status: 'rejected',
        reason: { response: { error: { code: 'INVITATION_ISSUER_LEFT' } } },
      });
    });

    it('an invitation being taken over: the take-over that came first holds', async () => {
      const invitation = await invite(leaver);

      const left = await whileUncommitted(
        (tx) =>
          tx.workspaceInvitation.update({
            where: { id: invitation.id },
            data: { accountableUserId: idOf(admin) },
          }),
        () => change(leaver, 'revoke'),
      );

      expect(left.status).toBe('fulfilled');
      expect(await invitationStatus(invitation.id)).toBe('pending');
    });

    it('a join: a link revoked first admits nobody', async () => {
      const link = await share(await session(leaver), leaver);

      const joined = await whileUncommitted(
        (tx) => tx.sessionJoinLink.update({ where: { id: link.id }, data: { status: 'revoked' } }),
        () => join(link.token),
      );

      expect(joined.status).toBe('rejected');
      expect(await db.sessionParticipant.count({ where: { sessionId: link.sessionId } })).toBe(0);
    });

    it('more joins than database connections: every join and the departure complete', async () => {
      const url = new URL(process.env['DATABASE_URL']!);
      url.searchParams.set('connection_limit', '2');
      const original = process.env['DATABASE_URL'];
      process.env['DATABASE_URL'] = url.toString();
      const narrow = new PrismaService();
      await narrow.$connect(); // reads the address now, not when constructed
      process.env['DATABASE_URL'] = original;
      try {
        const link = await share(await session(colleague), colleague);
        const { id } = await membershipOf(leaver);
        const service = new SessionJoinService(narrow, new SessionService(narrow));
        const results = await Promise.allSettled([
          ...Array.from({ length: 6 }, () =>
            service.join(link.token, { clientRequestId: randomUUID() }, HTTP),
          ),
          new OrganisationMembershipsService(narrow).transition(
            organisationId,
            id,
            { action: 'revoke' },
            admin,
          ),
        ]);
        expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
        expect((await membershipOf(leaver)).state).toBe('revoked');
      } finally {
        await narrow.$disconnect();
      }
    });

    it('many joins, acceptances and departures: no deadlock and no survivor', async () => {
      const link = await share(await session(leaver), leaver);
      const sent = await Promise.all([1, 2, 3, 4].map(() => invite(leaver)));
      const results = await Promise.allSettled([
        ...Array.from({ length: 5 }, () => join(link.token)),
        invitations.revoke(workspaceId, sent[0]!.id, admin),
        change(leaver, 'revoke'),
        invitations.resend(workspaceId, sent[1]!.id, admin),
        invitations.takeOver(workspaceId, sent[2]!.id, admin),
      ]);

      for (const result of results) {
        if (result.status === 'rejected') expect(String(result.reason)).not.toMatch(/deadlock/iu);
      }
      expect((await membershipOf(leaver)).state).toBe('revoked');
      expect(await linkStatus(link.id)).toBe('revoked');
      expect(await invitationStatus(sent[3]!.id)).toBe('revoked');
    });
  });
});
