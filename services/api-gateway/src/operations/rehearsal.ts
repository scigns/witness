/**
 * Recovers a copy of a real database, to see before a release that this can be
 * done with this release and this data. It has a new archive in a temporary
 * folder and never touches the real one, which the production service could
 * not read as a recovery has to in any case.
 *
 * The copy is made to look like a backup from before an account was suspended.
 */

import type { PrismaClient } from '@prisma/client';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { accessProblem } from '../infrastructure/database-checks.js';
import { DirectoryArchive } from '../security-journal/directory-archive.js';
import { EvidenceRefusedError, NO_HASH } from '../security-journal/segment.js';
import { shipAll } from '../security-journal/ship.js';
import { inspectArchive } from './checkpoint.js';
import { recoverDatabase, type Settlement } from './restoration.js';

/** `scripts/pilot/deploy.sh` makes it, and drops it afterwards. */
export const REHEARSAL_DATABASE = 'witness_rehearsal';
const environment = 'rehearsal-release';

export async function rehearseRecovery(
  db: PrismaClient,
  quarantineDays: number,
): Promise<Settlement> {
  const [{ name }] = await db.$queryRaw<[{ name: string }]>`SELECT current_database() AS "name"`;
  if (name !== REHEARSAL_DATABASE) {
    throw new EvidenceRefusedError(
      `This changes a database, so it only runs in ${REHEARSAL_DATABASE}.`,
    );
  }
  const known = await db.securityJournalState.findUniqueOrThrow({ where: { id: 1 } });
  // As a deployed API would find it.
  const own = { environment: known.environment, maxLagMinutes: null };
  if ((await accessProblem(db, own)) === null) {
    throw new EvidenceRefusedError('A restored copy was accepted before it was recovered.');
  }

  const folder = await mkdtemp(join(tmpdir(), 'witness-rehearsal-'));
  try {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const checkpoints = generateKeyPairSync('ed25519');
    const checkpointKeys = [
      checkpoints.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    ];
    const config = {
      environment,
      checkpointKeys,
      signingKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      trustedKeys: [publicKey.export({ format: 'der', type: 'spki' }).toString('base64')],
      maxLagMinutes: 15,
    };
    const archive = new DirectoryArchive(folder);
    // The new archive knows of no backup, and this one was taken just now.
    await db.restoredBackup.deleteMany();
    await db.securityJournalState.update({
      where: { id: 1 },
      data: {
        ...{ environment, incarnation: randomUUID(), segment: 0, segmentHash: NO_HASH },
        // What the copy's journal has already is from the real environment, and stays there.
        archivedSequence: known.sequence,
        ...{ pending: null, supersededAt: null, confirmedAt: null },
      },
    });
    const id = randomUUID();
    await db.user.create({ data: { id, displayName: 'Rehearsal', accountState: 'active' } });
    await shipAll(db, archive, config);
    const backup = await db.securityJournalState.findUniqueOrThrow({ where: { id: 1 } });

    await db.user.update({ where: { id }, data: { accountState: 'suspended' } });
    await shipAll(db, archive, config);
    await db.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { accountState: 'active' } });
      // Only now, so that putting the account back is not what is undone.
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
      await tx.$executeRaw`ALTER TABLE "security_journal" DISABLE TRIGGER USER`;
      await tx.$executeRaw`DELETE FROM "security_journal" WHERE "sequence" > ${backup.sequence}`;
      await tx.$executeRaw`ALTER TABLE "security_journal" ENABLE TRIGGER USER`;
      await tx.securityJournalState.update({ where: { id: 1 }, data: backup });
    });

    // Sent long enough ago for the service to have closed since.
    const then = new Date(Date.now() - 2 * config.maxLagMinutes * 60_000);
    for (const name of await readdir(join(folder, environment))) {
      await utimes(join(folder, environment, name), then, then);
    }
    const checkpointSigningKey = checkpoints.privateKey
      .export({ format: 'der', type: 'pkcs8' })
      .toString('base64');
    await inspectArchive(archive, { ...config, checkpointSigningKey }, 1);

    const settlement = await recoverDatabase(db, {
      ...{ reader: archive, writer: archive, config, quarantineDays },
    });
    const { accountState } = await db.user.findUniqueOrThrow({ where: { id } });
    const problem = await accessProblem(db, { environment, maxLagMinutes: config.maxLagMinutes });
    if (accountState !== 'suspended' || problem !== null) {
      throw new EvidenceRefusedError('The copy was recovered, and is not as it should be.');
    }
    return settlement;
  } finally {
    // A copy is never sealed for longer than this takes.
    await db.$executeRaw`DELETE FROM "database_seal"`;
    await rm(folder, { recursive: true, force: true });
  }
}
