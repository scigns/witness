/**
 * Makes the stored files match a database: every file that it has a record of
 * is there and is what it was. It goes by those records and nothing else, so
 * after a recovery it brings back nothing that was erased. Of what no record
 * speaks of it deletes only what a confirmed erasure was to (`inventory.ts`).
 *
 * What it finds is kept in the database. A file that is not whole is not served
 * and is shown as such, and a recovery is finished only once every file was
 * read and none is.
 */

import { createPrivateKey, randomUUID, type KeyObject } from 'node:crypto';

import type { PrismaClient } from '@prisma/client';

import { BackupRefusedError } from '../backups/bucket.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import type { StoragePort } from '../storage/storage.port.js';
import type { FileCopyStore } from './file-copy-store.js';
import { open, sha256Of, unwrap } from './sealed-file.js';
import { erasedKeys, takeInventory } from './inventory.js';
import { FileProblems, filesInDatabase, storedFiles, type StoredFile } from './stored-files.js';

/** For one file, while its record is held. */
const TRANSACTION = { timeout: 30 * 60_000, maxWait: 60_000 } as const;

export interface Copies {
  readonly store: Pick<FileCopyStore, 'read'>;
  readonly privateKeys: readonly KeyObject[];
}

export interface FileRecovery {
  /** In the file store or in the database, and what they were. */
  readonly whole: number;
  readonly broughtBack: number;
  /** There, with the right size, and with no checksum to compare them to. */
  readonly unverified: readonly string[];
  /** There, and something else than was stored. */
  readonly altered: readonly string[];
  /** Gone, with no copy that could be read. */
  readonly lost: readonly string[];
  /** The certificates whose private keys would have opened a copy of one of those. */
  readonly keysNeeded: readonly string[];
  /** In the file store, and of no record, wherever they are. They are left where they are. */
  readonly quarantined: readonly string[];
  readonly ofUnknownOrganisations: number;
  /** What an erasure was to remove, and was still there. Deleted, unless this only looked. */
  readonly erased: readonly string[];
  /** Erased by the security journal, and still with a record here. Never brought back. */
  readonly erasedButRecorded: readonly string[];
  /** Whether nothing is left to do. Until then no recovery is finished. */
  readonly complete: boolean;
}

/** Every private key in a PEM text. After a rotation an older backup may need an older one. */
export function readPrivateKeys(pem: string): KeyObject[] {
  const blocks = pem.match(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/gu) ?? [];
  try {
    const keys = blocks.map((block) => createPrivateKey(block));
    if (keys.length > 0) return keys;
  } catch {
    // Said below, without what was wrong in it.
  }
  throw new BackupRefusedError('That is not a private key, or it still needs its password.');
}

/** Without `copies` it only looks, and writes down what it saw. */
export async function recoverFiles(
  db: PrismaClient,
  originals: StoragePort | null,
  copies: Copies | null,
  options: { readonly replaceAltered: boolean } = { replaceAltered: false },
): Promise<FileRecovery> {
  const known = await FileProblems.of(db);
  const inDatabase = await filesInDatabase(db);
  for (const name of inDatabase.whole) await known.set(name, null);
  let whole = inDatabase.whole.length;
  let broughtBack = 0;
  const unverified: string[] = [];
  const altered = [...inDatabase.altered];
  const lost = [...inDatabase.lost];
  const erasedButRecorded: string[] = [];
  const keysNeeded = new Set<string>();
  const claimed = new Set<string>();
  const erasable = await erasedKeys(db);

  for await (const file of storedFiles(db)) {
    if (originals === null) {
      throw new BackupRefusedError(
        'This database has files in a file store, and none is configured here.',
      );
    }
    const name = `${file.kind} ${file.id}`;
    if (!file.ownKey) {
      altered.push(name);
      continue;
    }
    claimed.add(file.storageKey);
    if (erasable.has(file.storageKey)) {
      erasedButRecorded.push(name);
      continue;
    }
    const found = await originals.get(file.storageKey);
    if (found !== null) {
      const same =
        found.content.length === file.sizeBytes &&
        (file.checksumSha256 === null || sha256Of(found.content) === file.checksumSha256);
      if (same) {
        if (file.checksumSha256 === null) unverified.push(name);
        else {
          whole += 1;
          await known.set(name, null);
        }
        continue;
      }
      if (copies === null || !options.replaceAltered) {
        altered.push(name);
        continue;
      }
    }
    const content = copies === null ? null : await contentOf(file, copies, keysNeeded);
    if (content === null) (found === null ? lost : altered).push(name);
    else if (await putBack(db, originals, file, content)) {
      broughtBack += 1;
      await known.set(name, null);
    }
  }
  for (const name of lost) await known.set(name, 'missing');
  for (const name of altered) await known.set(name, 'altered');
  for (const name of [...unverified, ...erasedButRecorded]) await known.set(name, 'unverified');

  const { quarantined, ofUnknownOrganisations, erased } =
    originals === null
      ? { quarantined: [], ofUnknownOrganisations: 0, erased: [] }
      : await takeInventory(db, originals, claimed, { deleteErased: copies !== null });
  const complete =
    [lost, altered, unverified, erasedButRecorded].every(({ length }) => length === 0) &&
    (copies !== null || erased.length === 0);
  await note(db, complete, {
    ...{ onlyLooked: String(copies === null), complete: String(complete) },
    ...{ whole, broughtBack, altered: altered.length, lost: lost.length },
    ...{ unverified: unverified.length, quarantined: quarantined.length, erased: erased.length },
  });
  return {
    ...{ whole, broughtBack, unverified, altered, lost, quarantined, ofUnknownOrganisations },
    ...{ erased, erasedButRecorded, complete, keysNeeded: [...keysNeeded] },
  };
}

/** What came of it, and whether the recovery that this database is from is finished now. */
async function note(
  db: PrismaClient,
  complete: boolean,
  found: Readonly<Record<string, string | number>>,
): Promise<void> {
  const now = new Date();
  await db.$transaction(async (tx) => {
    const compared = { comparedAt: now, completedAt: complete ? now : null };
    await tx.fileRecovery.upsert({ where: { id: 1 }, create: compared, update: compared });
    const actor = await resolveActor(tx, {
      subject: 'system:restoration',
      displayName: 'Witness Restoration',
      kind: 'system',
      roles: [],
    });
    const metadata = Object.fromEntries(Object.entries(found).map(([key, n]) => [key, String(n)]));
    const event = { action: 'stored_files.recovered', actor, metadata } as const;
    await appendAuditEvent(tx, 'database', randomUUID(), event, now);
  });
}

/** From the newest copy that is whole and that one of the keys opens. */
async function contentOf(
  file: StoredFile,
  { store, privateKeys }: Copies,
  keysNeeded: Set<string>,
): Promise<Buffer | null> {
  const closed: string[] = [];
  for (const copy of file.copies) {
    const key = privateKeys.map((one) => unwrap(copy.wrappedKey, one)).find((one) => one !== null);
    if (!key) {
      closed.push(copy.certificateSha256);
      continue;
    }
    const sealed = await store.read(copy.sealedSha256);
    const content = sealed === null ? null : open(sealed, key);
    if (content !== null && sha256Of(content) === file.checksumSha256) return content;
  }
  for (const certificate of closed) keysNeeded.add(certificate);
  return null;
}

/**
 * While its record is held, so that nobody can delete it at the same moment and
 * have the file come back after it. False when it was deleted before that.
 */
async function putBack(
  db: PrismaClient,
  originals: StoragePort,
  file: StoredFile,
  content: Buffer,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const held =
      file.kind === 'resource'
        ? await tx.$queryRaw<unknown[]>`
            SELECT 1 FROM "resource" WHERE "id" = ${file.id}::uuid FOR KEY SHARE`
        : await tx.$queryRaw<unknown[]>`
            SELECT 1 FROM "evidence_attachment" WHERE "id" = ${file.id}::uuid FOR KEY SHARE`;
    if (held.length === 0) return false;
    await originals.put(file.storageKey, content, file.contentType);
    const back = await originals.get(file.storageKey);
    if (back === null || sha256Of(back.content) !== file.checksumSha256) {
      throw new BackupRefusedError(
        `The file store did not keep ${file.kind} ${file.id} as it was.`,
      );
    }
    return true;
  }, TRANSACTION);
}
