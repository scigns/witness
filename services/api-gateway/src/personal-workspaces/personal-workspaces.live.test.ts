/**
 * Real-PostgreSQL proof that a personal workspace has exactly one member and
 * is out of reach of every institution its owner belongs to (ADR-0036).
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AuthenticationService } from '../authn/authentication.service.js';
import { SessionService } from '../authn/session.service.js';
import { ROLE_GRANTS } from '../authz/role-grants.js';
import { RoleResolutionService } from '../authz/role-resolution.service.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { WHOLE_ACCOUNT } from '../infrastructure/sign-in-reach.helper.js';
import { endSignIns, liveSession } from '../../test/live-session.js';
import { OrganisationMembershipsService } from '../organisation-memberships/organisation-memberships.service.js';
import { PersonalWorkspacesService } from './personal-workspaces.service.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[personal-workspaces.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[personal-workspaces.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

describe.skipIf(prisma === null)('personal workspaces (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const service = new PersonalWorkspacesService(db);
  const roles = new RoleResolutionService(db);
  const authentication = new AuthenticationService(db, {} as never, new SessionService(db), '', 30);

  const employerId = randomUUID();
  const owner = { id: randomUUID(), displayName: 'Owner' };
  const employer = { id: randomUUID(), displayName: 'Employer' };
  const sessionOf = new Map<string, string>();
  let containerId = '';
  let workspaceId = '';

  const actionsOf = async (userId: string) => {
    const tiers = await roles.scopedGrantTiers(
      userId,
      { type: 'workspace', workspaceId },
      WHOLE_ACCOUNT,
    );
    return new Set(tiers.flatMap((tier) => ROLE_GRANTS[tier] ?? []));
  };
  const viewOf = async (userId: string) => {
    const result = await authentication.getCurrentUser(userId, sessionOf.get(userId)!);
    if (result.status !== 'ok') throw new Error(result.status);
    return result.view;
  };

  beforeAll(async () => {
    await db.organisation.create({ data: { id: employerId, name: `Employer ${employerId}` } });
    for (const [person, role] of [
      [owner, 'contributor'],
      [employer, 'admin'],
    ] as const) {
      await db.user.create({
        data: { ...person, email: `${person.id}@test.example`, accountState: 'active' },
      });
      sessionOf.set(person.id, (await liveSession(db, person.id, { personal: true })).sessionId);
      await db.organisationMembership.create({
        data: {
          id: randomUUID(),
          organisationId: employerId,
          userId: person.id,
          state: 'active',
        },
      });
      await db.roleAssignment.create({
        data: {
          id: randomUUID(),
          scopeType: 'organisation',
          organisationId: employerId,
          userId: person.id,
          role,
        },
      });
    }
    await Promise.all(Array.from({ length: 5 }, () => service.ensure(owner)));
    const container = await db.organisation.findUniqueOrThrow({
      where: { personalOwnerId: owner.id },
      include: { workspaces: true },
    });
    containerId = container.id;
    workspaceId = container.workspaces[0]!.id;
    expect(container.workspaces).toHaveLength(1);
  });

  afterAll(async () => {
    const organisations = { in: [employerId, containerId] };
    const users = { in: [owner.id, employer.id] };
    await db.auditEvent.deleteMany({
      where: { actor: { subject: { in: [`user:${owner.id}`, `user:${employer.id}`] } } },
    });
    await db.coDesignSession.deleteMany({ where: { workspaceId } });
    await db.roleAssignment.deleteMany({ where: { userId: users } });
    await db.workspaceMembership.deleteMany({ where: { userId: users } });
    await db.organisationMembership.deleteMany({ where: { organisationId: organisations } });
    await db.subscription.deleteMany({ where: { organisationId: organisations } });
    await db.billingAccount.deleteMany({ where: { organisationId: organisations } });
    await db.workspace.deleteMany({ where: { organisationId: organisations } });
    await db.organisation.deleteMany({ where: { id: organisations } });
    await endSignIns(db, [owner.id, employer.id]);
    await db.user.deleteMany({ where: { id: users } });
    await db.actor.deleteMany({
      where: { subject: { in: [`user:${owner.id}`, `user:${employer.id}`] } },
    });
    await db.$disconnect();
  });

  it('is listed for its owner as a workspace, and not as an organisation', async () => {
    const view = await viewOf(owner.id);
    expect(view.workspaces.filter((workspace) => workspace.personal)).toMatchObject([
      { id: workspaceId, name: 'Personal' },
    ]);
    expect(view.organisations.map((organisation) => organisation.id)).toEqual([employerId]);
  });

  it('lets its owner write and approve, and administer nobody', async () => {
    const actions = await actionsOf(owner.id);
    for (const action of ['record:create', 'record:review', 'session:create'] as const) {
      expect(actions).toContain(action);
    }
    for (const action of ['workspace_membership:create', 'role_assignment:write'] as const) {
      expect(actions).not.toContain(action);
    }
  });

  it('is out of reach of an administrator of the owner’s employer', async () => {
    expect((await actionsOf(employer.id)).size).toBe(0);
    expect((await viewOf(employer.id)).workspaces).toEqual([]);
  });

  it.each([
    [
      'a member',
      () =>
        db.organisationMembership.create({
          data: {
            id: randomUUID(),
            organisationId: containerId,
            userId: employer.id,
            state: 'active',
          },
        }),
    ],
    [
      'a workspace member',
      () =>
        db.workspaceMembership.create({
          data: { id: randomUUID(), workspaceId, userId: employer.id, state: 'active' },
        }),
    ],
    [
      'a role',
      () =>
        db.roleAssignment.create({
          data: {
            id: randomUUID(),
            scopeType: 'workspace',
            workspaceId,
            userId: employer.id,
            role: 'admin',
          },
        }),
    ],
    [
      'an invitation',
      () =>
        db.workspaceInvitation.create({
          data: {
            id: randomUUID(),
            organisationId: containerId,
            workspaceId,
            invitedEmail: 'x@test.example',
            inviterId: owner.id,
            role: 'reader',
            affiliationType: 'independent',
            tokenHash: randomUUID(),
            expiresAt: new Date(Date.now() + 60_000),
          },
        }),
    ],
    [
      'a join link',
      async () => {
        const session = await db.coDesignSession.create({
          data: {
            id: randomUUID(),
            organisationId: containerId,
            workspaceId,
            title: 'Private',
            purpose: 'Synthetic.',
            sessionType: 'co_design_workshop',
            deliveryMode: 'in_person',
            primaryFacilitatorId: owner.id,
            status: 'open',
            participantVisibility: 'facilitators_only',
          },
        });
        return db.sessionJoinLink.create({
          data: {
            id: randomUUID(),
            organisationId: containerId,
            workspaceId,
            sessionId: session.id,
            governanceMode: 'anonymous',
            tokenHash: randomUUID(),
            createdByUserId: owner.id,
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
      },
    ],
    [
      'a new owner',
      () =>
        db.organisation.update({
          where: { id: containerId },
          data: { personalOwnerId: employer.id },
        }),
    ],
    [
      'a move into an institution',
      () =>
        db.workspace.update({ where: { id: workspaceId }, data: { organisationId: employerId } }),
    ],
    [
      'an institution turned personal',
      () =>
        db.organisation.update({
          where: { id: employerId },
          data: { personalOwnerId: employer.id },
        }),
    ],
  ])('is refused by the database: %s', async (_what, write) => {
    await expect(write()).rejects.toThrow(/personal/iu);
  });

  it('survives its owner leaving their employer', async () => {
    const before = await actionsOf(owner.id);
    const { id } = await db.organisationMembership.findUniqueOrThrow({
      where: { organisationId_userId: { organisationId: employerId, userId: owner.id } },
    });
    await new OrganisationMembershipsService(db).transition(
      employerId,
      id,
      { action: 'revoke' },
      { subject: `user:${employer.id}`, displayName: 'Employer', kind: 'human', roles: [] },
    );

    expect(await actionsOf(owner.id)).toEqual(before);
    expect((await viewOf(owner.id)).workspaces.map((workspace) => workspace.id)).toEqual([
      workspaceId,
    ]);
  });
});
