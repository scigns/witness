/**
 * Makes the stored files match a database: every file that it has a record of
 * is there and is what it was. It goes by those records and nothing else, so
 * after a recovery it brings back nothing that was erased, and it deletes
 * nothing at all.
 */

import { createPrivateKey, randomUUID, type KeyObject } from 'node:crypto';

import type { PrismaClient } from '@prisma/client';

import { BackupRefusedError } from '../backups/bucket.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import type { StoragePort } from '../storage/storage.port.js';
import type { FileCopyStore } from './file-copy-store.js';
import { open, sha256Of, unwrap } from './sealed-file.js';
import { storedFiles, type StoredFile } from './stored-files.js';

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
  /** Gone, or altered, with no copy that could be read. */
  readonly lost: readonly string[];
  /** The certificates whose private keys would have opened a copy of one of those. */
  readonly keysNeeded: readonly string[];
  /** In the file store, and of no record. They are left where they are. */
  readonly unclaimed: readonly string[];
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

/** Without `copies` it only looks. */
export async function recoverFiles(
  db: PrismaClient,
  originals: StoragePort | null,
  copies: Copies | null,
  options: { readonly replaceAltered: boolean } = { replaceAltered: false },
): Promise<FileRecovery> {
  const inDatabase = await filesInDatabase(db);
  let { whole } = inDatabase;
  let broughtBack = 0;
  const unverified: string[] = [];
  const altered = [...inDatabase.altered];
  const lost = [...inDatabase.lost];
  const keysNeeded = new Set<string>();
  const claimed = new Set<string>();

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
    const found = await originals.get(file.storageKey);
    if (found !== null) {
      const same =
        found.content.length === file.sizeBytes &&
        (file.checksumSha256 === null || sha256Of(found.content) === file.checksumSha256);
      if (same) {
        if (file.checksumSha256 === null) unverified.push(name);
        else whole += 1;
        continue;
      }
      if (copies === null || !options.replaceAltered) {
        altered.push(name);
        continue;
      }
    }
    const content = copies === null ? null : await contentOf(file, copies, keysNeeded);
    if (content === null) lost.push(name);
    else if (await putBack(db, originals, file, content)) broughtBack += 1;
  }
  const unclaimed = originals === null ? [] : await unclaimedIn(db, originals, claimed);
  if (copies !== null) {
    await note(db, { broughtBack, altered: altered.length, lost: lost.length });
  }
  return {
    ...{ whole, broughtBack, unverified, altered, lost, unclaimed },
    keysNeeded: [...keysNeeded],
  };
}

async function note(db: PrismaClient, counts: Readonly<Record<string, number>>): Promise<void> {
  const now = new Date();
  await db.$transaction(async (tx) => {
    const actor = await resolveActor(tx, {
      subject: 'system:restoration',
      displayName: 'Witness Restoration',
      kind: 'system',
      roles: [],
    });
    const metadata = Object.fromEntries(Object.entries(counts).map(([key, n]) => [key, String(n)]));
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

/** Those that came back with the database itself. */
async function filesInDatabase(
  db: PrismaClient,
): Promise<{ whole: number; altered: string[]; lost: string[] }> {
  const rows = await db.$queryRaw<{ file: string; state: string }[]>`
    SELECT "kind" || ' ' || "id" AS "file",
      CASE WHEN "content" IS NULL THEN 'lost'
        WHEN "size_bytes" = octet_length("content")
          AND "checksum_sha256" = encode(sha256("content"), 'hex') THEN 'whole'
        ELSE 'altered' END AS "state"
    FROM (
      SELECT 'evidence-attachment' AS "kind", "id", "content", "size_bytes", "checksum_sha256"
        FROM "evidence_attachment" WHERE "storage_key" IS NULL
      UNION ALL
      SELECT 'resource', "id", "content", "size_bytes", "checksum_sha256"
        FROM "resource" WHERE "storage_key" IS NULL AND "resource_type" = 'file'
    ) "files"`;
  const of = (state: string) => rows.filter((row) => row.state === state).map(({ file }) => file);
  return { whole: of('whole').length, altered: of('altered'), lost: of('lost') };
}

/** Only below the organisations that this database knows, which is as far as it can ask. */
async function unclaimedIn(
  db: PrismaClient,
  originals: StoragePort,
  claimed: ReadonlySet<string>,
): Promise<string[]> {
  const unclaimed: string[] = [];
  for (const { id } of await db.organisation.findMany({ select: { id: true } })) {
    let cursor: string | undefined;
    do {
      const page = await originals.list(`${id}/`, cursor);
      unclaimed.push(...page.objects.map(({ key }) => key).filter((key) => !claimed.has(key)));
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined);
  }
  if (unclaimed.length === 0) return [];
  const where = { storageKey: { in: unclaimed } };
  const select = { storageKey: true } as const;
  // One that was uploaded meanwhile or is just now, or that an erasure is about
  // to remove, is accounted for.
  const known = await Promise.all([
    db.evidenceAttachment.findMany({ where, select }),
    db.resource.findMany({ where, select }),
    db.storageReservation.findMany({
      where: { ...where, state: { in: ['RESERVED', 'WRITING'] } },
      select,
    }),
    db.erasureFile.findMany({ where: { ...where, removedAt: null }, select }),
  ]);
  const accounted = new Set(known.flat().map(({ storageKey }) => storageKey));
  return unclaimed.filter((key) => !accounted.has(key));
}
