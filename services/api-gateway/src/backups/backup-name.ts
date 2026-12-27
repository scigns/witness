/**
 * What an encrypted backup is called: which database it is of, when it was
 * taken, and the checksum of the file as it is. So whoever has a copy can tell
 * that it is whole, without a key and without asking anybody.
 */

export const BACKUP_SYSTEMS = ['witness', 'keycloak'] as const;
export type BackupSystem = (typeof BACKUP_SYSTEMS)[number];

export interface BackupName {
  readonly system: BackupSystem;
  readonly takenAt: Date;
  readonly sha256: string;
}

const NAME =
  /^(witness|keycloak)-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-([\da-f]{64})\.dump\.cms$/u;

/** Null for anything that is not one. */
export function parseBackupName(name: string): BackupName | null {
  const found = NAME.exec(name);
  if (found === null) return null;
  const [, system, year, month, day, hour, minute, second, sha256] = found;
  const takenAt = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  if (Number.isNaN(takenAt.getTime())) return null;
  return { system: system as BackupSystem, takenAt, sha256: sha256! };
}

/** DER of the type 1.2.840.113549.1.9.16.1.23: encrypted, and altered nowhere unnoticed. */
const AUTH_ENVELOPED = Buffer.from('060b2a864886f70d0109100117', 'hex');

/** Whether a file that begins like this is an encrypted one, and not a dump somebody renamed. */
export function looksEncrypted(beginning: Uint8Array): boolean {
  const start = Buffer.from(beginning.subarray(0, 32));
  return start[0] === 0x30 && start.includes(AUTH_ENVELOPED);
}
