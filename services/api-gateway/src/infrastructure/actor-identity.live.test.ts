/**
 * Real-PostgreSQL proof that audit actors are identified by who someone is,
 * not by what they are called, and that history written before that was true
 * is left exactly as it was.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { randomUUID } from 'node:crypto';

import type { CreateRecordRequest } from '@witness/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Principal } from '../authz/authorization.port.js';
import { RecordsService } from '../records/records.service.js';
import { modelPrincipal, resolveActor } from './actor.helper.js';
import { PrismaService } from './prisma.service.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[actor-identity.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[actor-identity.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();

describe.skipIf(prisma === null)('audit actor identity (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const records = new RecordsService(db);

  const organisationId = randomUUID();
  const workspaceId = randomUUID();
  /** Every person in this suite is called this. */
  const displayName = `Same Name ${randomUUID()}`;
  const person = (subject = `user:${randomUUID()}`): Principal => ({
    subject,
    displayName,
    kind: 'human',
    roles: [],
  });
  const REQUEST: CreateRecordRequest = {
    title: 'Identity check',
    body: 'Synthetic.',
    source: { kind: 'meeting', label: displayName, occurredAt: '2026-03-14T09:00:00Z' },
  };

  beforeAll(async () => {
    await db.organisation.create({ data: { id: organisationId, name: displayName } });
    await db.workspace.create({ data: { id: workspaceId, name: 'I', organisationId } });
  });

  afterAll(async () => {
    await db.auditEvent.deleteMany({ where: { actor: { displayName } } });
    await db.record.deleteMany({ where: { workspaceId } });
    await db.source.deleteMany({ where: { label: displayName } });
    await db.actor.deleteMany({ where: { displayName } });
    await db.workspace.delete({ where: { id: workspaceId } });
    await db.organisation.delete({ where: { id: organisationId } });
    await db.$disconnect();
  });

  it('ATTACK — two unrelated users with the same display name are two actors', async () => {
    const [first, second] = [person(), person()];
    const one = await records.create(workspaceId, REQUEST, first);
    const two = await records.create(workspaceId, REQUEST, second);

    const actors = await db.auditEvent.findMany({
      where: { subjectId: { in: [one.id, two.id] } },
      select: { actor: { select: { subject: true } } },
    });
    expect(actors.map((e) => e.actor.subject).sort()).toEqual(
      [first.subject, second.subject].sort(),
    );
    expect((await resolveActor(db, first)).id).not.toBe((await resolveActor(db, second)).id);
  });

  it('ATTACK — a pseudonym matching a member’s name does not borrow their identity', async () => {
    const member = await resolveActor(db, person());
    const guest = await resolveActor(db, person(`session_join:pseudonymous:${randomUUID()}`));
    expect(guest.id).not.toBe(member.id);
  });

  it('many simultaneous first actions by one person resolve to one actor', async () => {
    const principal = person();
    const resolved = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        // Half inside a transaction: losing the race must not abort it.
        i % 2 === 0
          ? resolveActor(db, principal)
          : db.$transaction(
              async (tx) => {
                const actor = await resolveActor(tx, principal);
                await tx.$queryRaw`SELECT 1`;
                return actor;
              },
              { maxWait: 15_000, timeout: 15_000 },
            ),
      ),
    );

    expect(new Set(resolved.map((actor) => actor.id)).size).toBe(1);
    expect(await db.actor.count({ where: { subject: principal.subject } })).toBe(1);
  });

  it('history recorded under a name-matched actor is neither adopted nor altered', async () => {
    const principal = person();
    const created = await records.create(workspaceId, REQUEST, principal);
    const actor = await resolveActor(db, principal);
    // As the row looked before the column existed.
    await db.actor.update({ where: { id: actor.id }, data: { subject: null } });
    const before = await db.auditEvent.findMany({ where: { subjectId: created.id } });

    const reviewed = await records.review(workspaceId, created.id, { action: 'submit' }, principal);

    expect(reviewed.auditChainValid).toBe(true);
    const after = await db.auditEvent.findMany({
      where: { subjectId: created.id },
      orderBy: { sequence: 'asc' },
      include: { actor: true },
    });
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject(before[0]!);
    expect(after.map((e) => e.actor.subject)).toEqual([null, principal.subject]);
    // Reported as uncertain, not resolved to a likely person.
    expect(reviewed.auditTrail.map((e) => e.actor.attribution)).toEqual([
      'unverified_history',
      'verified_account',
    ]);
  });

  it('ATTACK — a person cannot become a machine actor, nor a machine a person', async () => {
    const human = person();
    await resolveActor(db, human);
    await expect(resolveActor(db, { ...human, kind: 'model' })).rejects.toThrow(/recorded as/);

    const model = modelPrincipal(`test:${displayName}:1`);
    const actor = await resolveActor(db, model);
    expect(actor.kind).toBe('model');
    await expect(resolveActor(db, { ...model, kind: 'human' })).rejects.toThrow(/recorded as/);
    await db.actor.delete({ where: { subject: model.subject } });
  });
});
