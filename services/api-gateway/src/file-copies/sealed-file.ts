/**
 * One stored file, encrypted with a key of its own. That key is wrapped for the
 * certificate that database backups are encrypted for, and only the wrapped one
 * is ever kept, in the database. Its private key is not in production, so what
 * is written here can be read again only elsewhere, by whoever has both.
 */

import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  X509Certificate,
  type KeyObject,
} from 'node:crypto';

import { BackupRefusedError } from '../backups/bucket.js';

const BEGINNING = Buffer.from('WITNESS-FILE-1\n');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const WRAPPING = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' } as const;

export const sha256Of = (content: Uint8Array): string =>
  createHash('sha256').update(content).digest('hex');

export interface SealedFile {
  readonly content: Buffer;
  readonly sha256: string;
  readonly wrappedKey: Buffer;
}

export interface BackupCertificate {
  /** SHA-256 of its DER, as `openssl x509 -fingerprint -sha256` says it, without the colons. */
  readonly sha256: string;
  readonly publicKey: KeyObject;
}

export function readCertificate(pem: string, now = new Date()): BackupCertificate {
  let found: X509Certificate;
  try {
    found = new X509Certificate(pem);
  } catch {
    throw new BackupRefusedError('That is not a certificate.');
  }
  if (new Date(found.validTo) <= now || new Date(found.validFrom) > now) {
    throw new BackupRefusedError('The backup certificate is not valid now.');
  }
  const { publicKey } = found;
  if (
    publicKey.asymmetricKeyType !== 'rsa' ||
    (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 3072
  ) {
    throw new BackupRefusedError(
      'The backup certificate must have an RSA key of 3072 bits or more.',
    );
  }
  return { sha256: sha256Of(found.raw), publicKey };
}

export function seal(content: Uint8Array, { publicKey }: BackupCertificate): SealedFile {
  const key = randomBytes(32);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(BEGINNING);
  const encrypted = [cipher.update(content), cipher.final()];
  const sealed = Buffer.concat([BEGINNING, nonce, ...encrypted, cipher.getAuthTag()]);
  const wrappedKey = publicEncrypt({ key: publicKey, ...WRAPPING }, key);
  key.fill(0);
  return { content: sealed, sha256: sha256Of(sealed), wrappedKey };
}

export function looksSealed(beginning: Uint8Array): boolean {
  return Buffer.from(beginning.subarray(0, BEGINNING.length)).equals(BEGINNING);
}

/** Null for a key that this one was not wrapped for. */
export function unwrap(wrappedKey: Uint8Array, privateKey: KeyObject): Buffer | null {
  try {
    const key = privateDecrypt({ key: privateKey, ...WRAPPING }, wrappedKey);
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

/** Null when it was altered, or is of another key. */
export function open(sealed: Buffer, key: Uint8Array): Buffer | null {
  const from = BEGINNING.length + NONCE_BYTES;
  if (!looksSealed(sealed) || sealed.length < from + TAG_BYTES) return null;
  const nonce = sealed.subarray(BEGINNING.length, from);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(BEGINNING);
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(from, -TAG_BYTES)), decipher.final()]);
  } catch {
    return null;
  }
}
