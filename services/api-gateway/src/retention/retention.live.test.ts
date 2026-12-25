/**
 * Real-PostgreSQL proof of what a retention period lists and what a hold does.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Principal } from '../authz/authorization.port.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { PersonalWorkspacesService } from '../personal-workspaces/personal-workspaces.service.js';
import { RetentionService } from './retention.service.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[retention.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[retention.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

describe.skipIf(prisma === null)('retention (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const service = new RetentionService(db);

  const [organisationId, workspace, other, sourceId, actorId] = Array.from({ length: 5 }, () =>
    randomUUID(),
  ) as [string, string, string, string, string];
  const user = { id: randomUUID(), displayName: 'Admin Person' };
  const principal: Principal = {
    subject: `user:${user.id}`,
    displayName: user.displayName,
    kind: 'human',
    roles: [],
  };
  const ago = (months: number) => {
    const date = new Date();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() - months);
    return date;
  };
  let container = '';

  const session = async (workspaceId: string, title: string, closedAt: Date | null) => {
    const id = randomUUID();
    await db.coDesignSession.create({
      data: {
        id,
        organisationId,
        workspaceId,
        title,
        purpose: 'Listening',
        sessionType: 'interview',
        deliveryMode: 'in_person',
        status: closedAt === null ? 'open' : 'closed',
        participantVisibility: 'visible',
        primaryFacilitatorId: user.id,
        createdAt: ago(60),
        closedAt,
      },
    });
    return id;
  };
  const record = async (workspaceId: string, title: string, capturedAt: Date) => {
    const id = randomUUID();
    await db.record.create({
      data: {
        id,
        workspaceId,
        title,
        body: title,
        reviewState: 'confirmed',
        sourceId,
        capturedById: actorId,
        capturedAt,
      },
    });
    return id;
  };
  const actions = async (subjectId: string) =>
    (await db.auditEvent.findMany({ where: { subjectId }, orderBy: { sequence: 'asc' } })).map(
      ({ action, metadata }) => ({ action, metadata }),
    );

  beforeAll(async () => {
    await db.user.create({
      data: { ...user, email: `${user.id}@test.example`, accountState: 'active' },
    });
    await new PersonalWorkspacesService(db).ensure({ ...user, email: '' } as never);
    const own = await db.organisation.findUniqueOrThrow({ where: { personalOwnerId: user.id } });
    container = own.id;
    await db.organisation.create({ data: { id: organisationId, name: `Org ${organisationId}` } });
    for (const id of [workspace, other]) {
      await db.workspace.create({
        data: { id, organisationId, name: 'Program', status: 'active' },
      });
    }
    await db.source.create({
      data: { id: sourceId, kind: 'meeting', label: 'Origin', occurredAt: new Date() },
    });
    await db.actor.create({ data: { id: actorId, kind: 'human', displayName: 'Someone' } });
  });

  afterAll(async () => {
    const inside = { organisationId: { in: [organisationId, container] } };
    const actors = { OR: [{ subject: principal.subject }, { id: actorId }] };
    await db.auditEvent.deleteMany({ where: { actor: actors } });
    await db.record.deleteMany({ where: { sourceId } });
    await db.source.deleteMany({ where: { id: sourceId } });
    await db.coDesignSession.deleteMany({ where: inside });
    await db.roleAssignment.deleteMany({ where: { userId: user.id } });
    await db.workspaceMembership.deleteMany({ where: { userId: user.id } });
    await db.organisationMembership.deleteMany({ where: { userId: user.id } });
    await db.subscription.deleteMany({ where: inside });
    await db.billingAccount.deleteMany({ where: inside });
    await db.workspace.deleteMany({ where: inside });
    await db.organisation.deleteMany({ where: { id: { in: [organisationId, container] } } });
    await db.user.deleteMany({ where: { id: user.id } });
    await db.actor.deleteMany({ where: actors });
    await db.$disconnect();
  });

  it('lists what is past the period, here only, and deletes none of it', async () => {
    const oldRecord = await record(workspace, 'Old record', ago(40));
    const oldSession = await session(workspace, 'Old session', ago(30));
    await record(workspace, 'New record', ago(2));
    await session(workspace, 'New session', ago(2));
    // However long ago it started, a session that is still open is in use.
    await session(workspace, 'Open session', null);
    await record(other, 'Elsewhere', ago(40));
    await session(other, 'Elsewhere', ago(40));
    const count = () =>
      Promise.all([
        db.record.count({ where: { sourceId } }),
        db.coDesignSession.count({ where: { organisationId } }),
      ]);
    const before = await count();

    expect(await service.view(workspace)).toEqual({
      months: null,
      items: [],
      more: false,
      unfinished: [],
    });
    const { months, items } = await service.setPeriod(workspace, 24, principal);

    expect(months).toBe(24);
    expect(items.map(({ type, id }) => ({ type, id }))).toEqual([
      { type: 'record', id: oldRecord },
      { type: 'co_design_session', id: oldSession },
    ]);
    expect(await count()).toEqual(before);
    expect((await service.view(other)).items).toEqual([]);

    // Saying the same again changes nothing, and so leaves no trace.
    await service.setPeriod(workspace, 24, principal);
    expect(await actions(workspace)).toEqual([
      {
        action: 'workspace.retention_period_changed',
        metadata: { fromMonths: 'none', toMonths: '24' },
      },
    ]);
    expect((await service.setPeriod(workspace, null, principal)).items).toEqual([]);
  });

  it.each(['record', 'co_design_session'] as const)(
    'holds a %s until it is released',
    async (type) => {
      const id =
        type === 'record'
          ? await record(workspace, 'Appealed', ago(1))
          : await session(workspace, 'Appealed', ago(1));
      const hold = (reason: string | null, from = workspace) =>
        service.setHold(from, type, id, reason, principal);

      const held = await hold('Under appeal');
      expect(held.items).toMatchObject([{ type, id, holdReason: 'Under appeal' }]);
      // Nobody writes over another person's reason, or reaches in from elsewhere.
      await expect(hold('Mine')).rejects.toMatchObject({ status: 409 });
      await expect(hold(null, other)).rejects.toMatchObject({ status: 404 });
      expect((await hold(null)).items).toEqual([]);
      await expect(hold(null)).rejects.toMatchObject({ status: 409 });

      expect(await actions(id)).toEqual([
        { action: `${type}.retention_hold_placed`, metadata: {} },
        { action: `${type}.retention_hold_released`, metadata: {} },
      ]);
    },
  );

  it('lets one of two people who hold an item at once succeed, and tells the other', async () => {
    const id = await record(workspace, 'Contested', ago(1));
    const results = await Promise.allSettled(
      ['One', 'Two'].map((reason) => service.setHold(workspace, 'record', id, reason, principal)),
    );
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await actions(id)).toHaveLength(1);
  });

  it('cannot reach a personal workspace by its id', async () => {
    const own = await db.workspace.findFirstOrThrow({ where: { organisationId: container } });
    await expect(service.view(own.id)).rejects.toMatchObject({ status: 404 });
    await expect(service.setPeriod(own.id, 1, principal)).rejects.toMatchObject({ status: 404 });
  });
});
