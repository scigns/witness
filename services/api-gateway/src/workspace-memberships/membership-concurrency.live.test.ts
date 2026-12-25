/**
 * Real-PostgreSQL proof that a revocation is terminal under concurrency: a
 * change that started from the earlier state must not write over it. An
 * in-memory double cannot show this, because the defect lives in the gap
 * between one transaction's read and another's commit.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Principal } from '../authz/authorization.port.js';
import { OrganisationMembershipsService } from '../organisation-memberships/organisation-memberships.service.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { WorkspaceMembershipsService } from './workspace-memberships.service.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[membership-concurrency.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[membership-concurrency.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

describe.skipIf(prisma === null)('membership changes under concurrency (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const workspaceMemberships = new WorkspaceMembershipsService(db);
  const organisationMemberships = new OrganisationMembershipsService(db);

  const organisationId = randomUUID();
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const membershipIds: string[] = [];
  let workspaceMembershipId = '';
  let organisationMembershipId = '';

  const principal: Principal = {
    subject: 'dev:concurrency',
    displayName: `Concurrency Live ${userId}`,
    kind: 'human',
    roles: ['admin'],
  };
  const NEXT_YEAR = () => new Date(Date.now() + 365 * 86_400_000);

  beforeAll(async () => {
    await db.organisation.create({
      data: { id: organisationId, name: `Concurrency Live ${organisationId}` },
    });
    await db.workspace.create({ data: { id: workspaceId, name: 'C', organisationId } });
    await db.user.create({
      data: {
        id: userId,
        email: `concurrency-live-${userId}@test.example`,
        displayName: principal.displayName,
        accountState: 'active',
      },
    });
    await db.actor.create({
      data: { id: randomUUID(), kind: 'human', displayName: principal.displayName },
    });
  });

  beforeEach(async () => {
    await db.workspaceMembership.deleteMany({ where: { userId } });
    await db.organisationMembership.deleteMany({ where: { userId } });
    workspaceMembershipId = randomUUID();
    organisationMembershipId = randomUUID();
    membershipIds.push(workspaceMembershipId, organisationMembershipId);
    await db.workspaceMembership.create({
      data: { id: workspaceMembershipId, workspaceId, userId, state: 'active' },
    });
    await db.organisationMembership.create({
      data: { id: organisationMembershipId, organisationId, userId, state: 'active' },
    });
  });

  afterAll(async () => {
    await db.auditEvent.deleteMany({ where: { subjectId: { in: membershipIds } } });
    await db.workspaceMembership.deleteMany({ where: { userId } });
    await db.organisationMembership.deleteMany({ where: { userId } });
    await db.workspace.delete({ where: { id: workspaceId } });
    await db.organisation.delete({ where: { id: organisationId } });
    await db.user.delete({ where: { id: userId } });
    await db.actor.deleteMany({ where: { displayName: principal.displayName } });
    await db.$disconnect();
  });

  /**
   * Hold an uncommitted revocation open until `competing` is provably waiting
   * on it, then commit. This fixes the interleaving instead of hoping for it.
   */
  async function whileRevocationIsUncommitted(
    revoke: (tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0]) => Promise<unknown>,
    competing: () => Promise<unknown>,
  ): Promise<PromiseSettledResult<unknown>> {
    let settled: Promise<PromiseSettledResult<unknown>[]> | undefined;
    await db.$transaction(
      async (tx) => {
        await revoke(tx);
        const [self] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        settled = Promise.allSettled([competing()]);

        for (let attempt = 0; attempt < 200; attempt += 1) {
          const [row] = await db.$queryRaw<{ waiting: bigint }[]>`
            SELECT count(*) AS waiting FROM pg_stat_activity
            WHERE ${self!.pid}::int = ANY (pg_blocking_pids(pid))`;
          if (row!.waiting > 0n) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error('The competing change never waited for the revocation.');
      },
      { timeout: 15_000 },
    );
    return (await settled!)[0]!;
  }

  it('ATTACK — an end date set during a revocation does not restore the membership', async () => {
    const result = await whileRevocationIsUncommitted(
      (tx) =>
        tx.workspaceMembership.update({
          where: { id: workspaceMembershipId },
          data: { state: 'revoked' },
        }),
      () =>
        workspaceMemberships.setExpiry(workspaceId, workspaceMembershipId, NEXT_YEAR(), principal),
    );

    expect(result).toMatchObject({ status: 'rejected', reason: { code: 'MEMBERSHIP_REVOKED' } });
    const row = await db.workspaceMembership.findUniqueOrThrow({
      where: { id: workspaceMembershipId },
    });
    expect(row).toMatchObject({ state: 'revoked', expiresAt: null });
    expect(await db.auditEvent.count({ where: { subjectId: workspaceMembershipId } })).toBe(0);
  });

  it('ATTACK — a suspension decided before an organisation revocation does not replace it', async () => {
    const result = await whileRevocationIsUncommitted(
      (tx) =>
        tx.organisationMembership.update({
          where: { id: organisationMembershipId },
          data: { state: 'revoked' },
        }),
      () =>
        organisationMemberships.transition(
          organisationId,
          organisationMembershipId,
          { action: 'suspend' },
          principal,
        ),
    );

    expect(result).toMatchObject({
      status: 'rejected',
      reason: { code: 'INVALID_MEMBERSHIP_TRANSITION' },
    });
    const row = await db.organisationMembership.findUniqueOrThrow({
      where: { id: organisationMembershipId },
    });
    expect(row.state).toBe('revoked');
  });

  it('many simultaneous changes always end revoked, with one unbroken audit chain', async () => {
    const changes = [
      ...Array.from(
        { length: 6 },
        () => () =>
          workspaceMemberships.setExpiry(
            workspaceId,
            workspaceMembershipId,
            NEXT_YEAR(),
            principal,
          ),
      ),
      () =>
        workspaceMemberships.transition(
          workspaceId,
          workspaceMembershipId,
          { action: 'revoke' },
          principal,
        ),
    ];
    const results = await Promise.allSettled(changes.map((change) => change()));

    expect(results.at(-1)!.status).toBe('fulfilled');
    const row = await db.workspaceMembership.findUniqueOrThrow({
      where: { id: workspaceMembershipId },
    });
    expect(row.state).toBe('revoked');

    const events = await db.auditEvent.findMany({
      where: { subjectId: workspaceMembershipId },
      orderBy: { sequence: 'asc' },
    });
    expect(events).toHaveLength(results.filter((r) => r.status === 'fulfilled').length);
    expect(events.at(-1)!.action).toBe('workspace_membership.state_changed');
    expect(events.map((e) => e.previousHash)).toEqual([
      null,
      ...events.slice(0, -1).map((e) => e.hash),
    ]);
  });
});
