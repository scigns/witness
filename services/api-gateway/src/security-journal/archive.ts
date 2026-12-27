import type {
  ArchiveInspectionConfig,
  ArchiveRecordsConfig,
  SecurityArchiveConfig,
} from '@witness/config';
import { recoveryCredentials } from '@witness/config';

import type { ArchiveReader, ArchiveWriter } from './archive.port.js';
import { DirectoryArchive } from './directory-archive.js';
import { S3Archive } from './s3-archive.js';
import { EvidenceRefusedError } from './segment.js';

export function archiveWriter({ target }: SecurityArchiveConfig): ArchiveWriter {
  return target.kind === 's3' ? new S3Archive(target) : new DirectoryArchive(target.path);
}

/** For whoever looks after the archive. They may add checkpoints, and no segment. */
export function archiveInspector({ target }: ArchiveInspectionConfig) {
  return target.kind === 's3' ? new S3Archive(target) : new DirectoryArchive(target.path);
}

/** Settings that have the credentials for a recovery already. */
export function archiveRecords({ target }: ArchiveRecordsConfig): ArchiveReader {
  return target.kind === 's3' ? new S3Archive(target) : new DirectoryArchive(target.path);
}

/** With credentials the running service does not have. */
export function archiveReader(
  { target }: SecurityArchiveConfig,
  env: NodeJS.ProcessEnv = process.env,
): ArchiveReader {
  if (target.kind === 'directory') return new DirectoryArchive(target.path);
  const credentials = recoveryCredentials(env);
  if (credentials === null) {
    throw new EvidenceRefusedError(
      'Reading the whole archive needs WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID and ' +
        'WITNESS_SECURITY_ARCHIVE_RECOVERY_SECRET_ACCESS_KEY.',
    );
  }
  return new S3Archive(target, credentials);
}
