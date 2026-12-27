/**
 * Real-PostgreSQL proof that a record cannot be reached from outside its own
 * workspace (ADR-0035): the authorisation decision and the query are each
 * exercised against real rows, because either one alone would be a single
 * point of failure.
 *
 * Skips itself (does not fail) when DATABASE_URL is not set or PostgreSQL is
 * unreachable — run via `pnpm --filter @witness/api test:live`.
 */

import { randomUUID } from 'node:crypto';

import { NotFoundException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CreateRecordRequest } from '@witness/contracts';

import type { Principal } from '../authz/authorization.port.js';
import { RoleResolutionService } from '../authz/role-resolution.service.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { WHOLE_ACCOUNT } from '../infrastructure/sign-in-reach.helper.js';
import { endSignIns, liveSession } from '../../test/live-session.js';
import { WorkspacesService } from '../workspaces/workspaces.service.js';
import { RecordsService } from './records.service.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[records.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[records.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

const REQUEST: CreateRecordRequest = {
  title: 'Bore maintenance deferred',
  body: 'Confidential to workspace A.',
  source: { kind: 'meeting', label: 'Water committee', occurredAt: '2026-03-14T09:00:00Z' },
};

describe.skipIf(prisma === null)('records are workspace-scoped (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const records = new RecordsService(db);
  const roles = new RoleResolutionService(db);
  const workspaces = new WorkspacesService(db);

  const orgA = randomUUID();
  const orgB = randomUUID();
  const workspaceA = randomUUID();
  const workspaceB = randomUUID();
  /** One identity with standing in two unrelated organisations' workspaces. */
  const userId = randomUUID();
  const membershipA = randomUUID();
  const recordIds: string[] = [];

  let principal: Principal = {
    subject: `user:${userId}`,
    displayName: `Records Live ${userId}`,
    kind: 'human',
    roles: [],
  };
  const tiersIn = (workspaceId: string) =>
    roles.scopedGrantTiers(userId, { type: 'workspace', workspaceId }, WHOLE_ACCOUNT);

  beforeAll(async () => {
    await db.organisation.createMany({
      data: [
        { id: orgA, name: `Records Live A ${orgA}` },
        { id: orgB, name: `Records Live B ${orgB}` },
      ],
    });
    await db.workspace.createMany({
      data: [
        { id: workspaceA, name: 'A', organisationId: orgA },
        { id: workspaceB, name: 'B', organisationId: orgB },
      ],
    });
    await db.user.create({
      data: {
        id: userId,
        email: `records-live-${userId}@test.example`,
        displayName: principal.displayName,
        accountState: 'active',
      },
    });
    const { sessionId } = await liveSession(db, userId);
    principal = { ...principal, sessionId };
    await db.organisationMembership.createMany({
      data: [orgA, orgB].map((organisationId) => ({
        id: randomUUID(),
        organisationId,
        userId,
        state: 'active',
      })),
    });
    await db.workspaceMembership.createMany({
      data: [
        { id: membershipA, workspaceId: workspaceA, userId, state: 'active' },
        { id: randomUUID(), workspaceId: workspaceB, userId, state: 'active' },
      ],
    });
    await db.roleAssignment.createMany({
      data: [workspaceA, workspaceB].map((workspaceId) => ({
        id: randomUUID(),
        scopeType: 'workspace',
        workspaceId,
        userId,
        role: 'reviewer',
      })),
    });
  });

  afterAll(async () => {
    const rows = await db.record.findMany({
      where: { id: { in: recordIds } },
      select: { sourceId: true },
    });
    await db.auditEvent.deleteMany({ where: { subjectId: { in: recordIds } } });
    await db.record.deleteMany({ where: { id: { in: recordIds } } });
    await db.source.deleteMany({ where: { id: { in: rows.map((r) => r.sourceId) } } });
    await db.roleAssignment.deleteMany({ where: { userId } });
    await db.workspaceMembership.deleteMany({ where: { userId } });
    await db.organisationMembership.deleteMany({ where: { userId } });
    await db.workspace.deleteMany({ where: { id: { in: [workspaceA, workspaceB] } } });
    await db.organisation.deleteMany({ where: { id: { in: [orgA, orgB] } } });
    await endSignIns(db, [userId]);
    await db.user.delete({ where: { id: userId } });
    await db.$disconnect();
  });

  it('saves into the chosen workspace and lists it there only', async () => {
    const created = await records.create(workspaceA, REQUEST, principal);
    recordIds.push(created.id);

    expect(created.workspaceId).toBe(workspaceA);
    expect(created.auditChainValid).toBe(true);
    expect(created.auditTrail[0]?.metadata['workspaceId']).toBe(workspaceA);
    expect((await records.list(workspaceA)).map((r) => r.id)).toEqual([created.id]);
    expect(await records.list(workspaceB)).toEqual([]);
  });

  it('ATTACK — a real record id is not found through another workspace the caller can use', async () => {
    const [id] = recordIds as [string];

    await expect(records.get(workspaceB, id)).rejects.toThrow(NotFoundException);
    await expect(records.review(workspaceB, id, { action: 'submit' }, principal)).rejects.toThrow(
      NotFoundException,
    );
    expect((await records.get(workspaceA, id)).reviewState).toBe('draft');
  });

  it('a record with no workspace is returned by no workspace', async () => {
    const legacy = await records.create(workspaceA, REQUEST, principal);
    recordIds.push(legacy.id);
    await db.record.update({ where: { id: legacy.id }, data: { workspaceId: null } });

    for (const workspaceId of [workspaceA, workspaceB]) {
      expect((await records.list(workspaceId)).map((r) => r.id)).not.toContain(legacy.id);
      await expect(records.get(workspaceId, legacy.id)).rejects.toThrow(NotFoundException);
    }
  });

  it('ATTACK — ending or revoking one membership closes that workspace and leaves the other open', async () => {
    expect(await tiersIn(workspaceA)).toEqual(['reviewer']);

    for (const change of [
      { expiresAt: new Date(Date.now() - 1_000) },
      { expiresAt: null, state: 'suspended' },
      { state: 'revoked' },
    ]) {
      await db.workspaceMembership.update({ where: { id: membershipA }, data: change });

      expect(await tiersIn(workspaceA)).toEqual([]);
      expect(await tiersIn(workspaceB)).toEqual(['reviewer']);
      expect((await workspaces.list(principal)).map((w) => w.id)).toEqual([workspaceB]);
    }
  });
});
