/**
 * Which backups the security archive has on record. Anybody who has the public
 * certificate can encrypt a file that the right key then opens, so that it can be
 * decrypted says nothing about who made it. This does, and needs no database: it
 * is asked before anything of a backup is run.
 *
 * It goes by the archive up to its last checkpoint: that part is signed by the
 * service, vouched for by whoever looks after the archive, and could be changed
 * by nobody since. The service need not have stopped for this. A recovery still
 * needs a checkpoint from after it did (`checkpoint.ts`).
 */

import type { ArchiveRecordsConfig } from '@witness/config';

import { BACKUP_SYSTEMS, type BackupSystem } from '../backups/backup-name.js';
import type { ArchiveReader } from '../security-journal/archive.port.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import {
  latestCheckpoint,
  requireLocked,
  requireProtected,
  requireSameHistory,
} from './checkpoint.js';
import { changeIn, readEvidence } from './evidence.js';
import { DETAIL } from './reapply.js';

const KIND = { witness: 'witness_backup', keycloak: 'identity_backup' } as const;

export interface RecordedBackup {
  readonly system: BackupSystem;
  /** Of the encrypted file. */
  readonly sha256: string;
  readonly takenAt: string;
  /** SHA-256 of the certificate it is encrypted for. Null if it was not written down. */
  readonly certificate: string | null;
}

export interface BackupRecords {
  /** The oldest first. */
  readonly backups: readonly RecordedBackup[];
  readonly checkpoint: string;
  /** Segments that came after it, which nobody vouches for yet. */
  readonly since: number;
}

export async function recordedBackups(
  archive: ArchiveReader,
  config: Pick<ArchiveRecordsConfig, 'environment' | 'trustedKeys' | 'checkpointKeys'>,
): Promise<BackupRecords> {
  const found = await latestCheckpoint(archive, config.environment, config.checkpointKeys);
  if (found === null) {
    throw new EvidenceRefusedError(
      'The archive has no checkpoint, so nobody vouches for what it says. Whoever looks after it ' +
        'has to make one first.',
    );
  }
  const evidence = await readEvidence(archive, config, null, found.checkpoint.segment);
  requireSameHistory(found, evidence);
  await requireProtected(archive, found);

  // By file: one may be written down twice, the second time with its certificate.
  const backups = new Map<string, RecordedBackup>();
  let from: number | null = null;
  for (const entry of evidence.entries) {
    const { kind, detail } = changeIn(entry, config.environment);
    const system = BACKUP_SYSTEMS.find((one) => KIND[one] === kind);
    if (system === undefined) continue;
    const read = DETAIL[KIND[system]].safeParse(detail);
    if (!read.success) {
      throw new EvidenceRefusedError(`Entry ${entry.sequence} of the journal cannot be read.`);
    }
    from ??= entry.sequence;
    const { sha256, taken_at: takenAt, certificate_sha256: certificate = null } = read.data;
    const before = backups.get(sha256);
    backups.set(sha256, {
      ...{ system, sha256, takenAt: before?.takenAt ?? takenAt },
      certificate: certificate ?? before?.certificate ?? null,
    });
  }
  // Older ones than the first backup may be past their time already.
  requireLocked(
    found,
    evidence.locks.filter(({ through }) => from !== null && through !== null && through >= from),
  );
  return {
    backups: [...backups.values()],
    checkpoint: found.item.name,
    since: evidence.newest - found.checkpoint.segment,
  };
}

/** That one, or a refusal. */
export function requireRecorded(
  { backups, since }: BackupRecords,
  system: BackupSystem,
  sha256: string,
): RecordedBackup {
  const found = backups.find((one) => one.system === system && one.sha256 === sha256);
  if (found !== undefined) return found;
  throw new EvidenceRefusedError(
    'The security archive knows of no such backup. It was made by somebody else, was changed, ' +
      'or its record never arrived. Nothing of it was run. ' +
      (since === 0
        ? 'Restore another one.'
        : 'The archive went on after its last checkpoint: if this backup is as recent as that, have ' +
          'another checkpoint made, and try again.'),
  );
}
