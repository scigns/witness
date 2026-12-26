/**
 * The first time an installation is connected to its security archive.
 *
 * This is not a recovery and cannot stand in for one. It needs an archive that
 * holds nothing about this environment, which a restored database of an
 * environment that was ever enrolled does not have, and a person who says that
 * this is the database in use, because at this point nothing else can.
 */

import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import type { SecurityArchiveConfig } from '@witness/config';

import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import {
  DatabaseNotUsableError,
  migrationProblems,
  sealDatabase,
} from '../infrastructure/database-checks.js';
import type { ArchiveWriter } from '../security-journal/archive.port.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { lockJournal, shipAll } from '../security-journal/ship.js';

export interface Enrolment {
  readonly accounts: number;
  /** The last thing this database knows of. */
  readonly lastActivity: string;
}

export async function describeForEnrolment(db: PrismaClient): Promise<Enrolment> {
  const [accounts, last] = await Promise.all([
    db.user.count(),
    db.auditEvent.aggregate({ _max: { occurredAt: true } }),
  ]);
  return { accounts, lastActivity: last._max.occurredAt?.toISOString() ?? 'none' };
}

/** `confirmed` is what the operator was shown, and says is the database in use. */
export async function enrolDatabase(
  db: PrismaClient,
  archive: ArchiveWriter,
  config: Pick<SecurityArchiveConfig, 'environment' | 'signingKey'>,
  confirmed: string,
): Promise<Enrolment> {
  const problems = await migrationProblems(db);
  if (problems.length > 0) throw new DatabaseNotUsableError(problems);
  const { environment } = config;
  const enrolment = await describeForEnrolment(db);
  await db.$transaction(async (tx) => {
    const state = await lockJournal(tx);
    if (state.environment !== null && (state.environment !== environment || state.segment > 0n)) {
      throw new EvidenceRefusedError(
        'This database was enrolled before. If it was restored, recover it instead.',
      );
    }
    // Broken off after this, it only has to be finished.
    if (state.environment !== null) return;
    if (confirmed !== enrolment.lastActivity) {
      throw new EvidenceRefusedError(
        `Enrolling says that this is the database in use, and not a copy. It has ` +
          `${enrolment.accounts} account(s), and the last thing it knows of is ` +
          `${enrolment.lastActivity}. If that is right, confirm it with that time.`,
      );
    }
    const now = new Date();
    await tx.securityJournalState.update({
      where: { id: 1 },
      data: { environment, incarnation: randomUUID() },
    });
    const actor = await resolveActor(tx, {
      subject: 'system:enrolment',
      displayName: 'Witness Enrolment',
      kind: 'system',
      roles: [],
    });
    const metadata = { environment, ...enrolment, accounts: String(enrolment.accounts) };
    const event = { action: 'database.enrolled', actor, metadata } as const;
    await appendAuditEvent(tx, 'database', randomUUID(), event, now);
  });
  if ((await shipAll(db, archive, config)) === 'superseded') {
    // As it was, so that it can be recovered or enrolled where it belongs.
    await db.securityJournalState.updateMany({
      where: { id: 1, segment: 0 },
      data: { environment: null, incarnation: null, pending: null, supersededAt: null },
    });
    throw new EvidenceRefusedError(
      `The archive already holds the history of '${environment}', so this is not its first ` +
        'enrolment. Restore a backup from after that one, and recover it.',
    );
  }
  await db.$transaction((tx) => sealDatabase(tx));
  return enrolment;
}
