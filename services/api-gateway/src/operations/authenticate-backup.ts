/**
 * Whether the security archive has a backup on record, before any of it is
 * decrypted, run or written anywhere. For `scripts/ops/restore.sh`. It needs the
 * credentials for a recovery, no database and no decryption key.
 *
 *   node dist/operations/authenticate-backup.js <witness|keycloak> <sha256>
 *   node dist/operations/authenticate-backup.js --list
 *
 * Says when each was taken, of what, its checksum, and the SHA-256 of the
 * certificate it is encrypted for, which says whose key opens it.
 */

import { BACKUP_SYSTEMS } from '../backups/backup-name.js';
import { describeFailure } from '../observability/safe-error.js';
import { archiveRecords } from '../security-journal/archive.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { recordedBackups, requireRecorded, type RecordedBackup } from './recorded-backups.js';
import { recordsSettings } from './run-operation.js';

const line = ({ takenAt, system, sha256, certificate }: RecordedBackup) =>
  `${new Date(takenAt).toISOString()} ${system} ${sha256} ${certificate ?? 'unknown'}\n`;

try {
  const [what, sha256 = ''] = process.argv.slice(2);
  const system = BACKUP_SYSTEMS.find((one) => one === what);
  if (what !== '--list' && (system === undefined || !/^[\da-f]{64}$/u.test(sha256))) {
    throw new EvidenceRefusedError('Say which: --list, or <witness|keycloak> <sha256>.');
  }
  const config = recordsSettings();
  const records = await recordedBackups(archiveRecords(config), config);
  const wanted =
    system === undefined ? records.backups : [requireRecorded(records, system, sha256)];
  for (const backup of wanted) process.stdout.write(line(backup));
} catch (error) {
  const ours = error instanceof EvidenceRefusedError;
  process.stderr.write(`${ours ? error.message : describeFailure(error)}\n`);
  process.exitCode = 1;
}
