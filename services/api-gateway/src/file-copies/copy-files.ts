/**
 * Sends an encrypted copy of every stored file off the host and out of the file
 * store, once, and again before the first one ends or when the certificate is
 * another. A file that is not what it was when it was stored is never copied:
 * the copies from before are then the only good ones.
 *
 * A file that has a good copy already can still be damaged where it is, and keep
 * its size. So each is also read to its end again, those that were not for the
 * longest first, a limited amount every night.
 */

import { randomUUID } from 'node:crypto';

import { Prisma, type PrismaClient } from '@prisma/client';

import { describeFailure } from '../observability/safe-error.js';
import type { StoragePort } from '../storage/storage.port.js';
import type { FileCopyStore } from './file-copy-store.js';
import { seal, sha256Of, type BackupCertificate } from './sealed-file.js';
import {
  FileProblems,
  filesInDatabase,
  storedFiles,
  type FileCopyRow,
  type StoredFile,
} from './stored-files.js';

const DAY_MS = 24 * 60 * 60_000;
/** By then it is not about one file. */
const FAILURES_IN_A_ROW = 3;
/** The one relied on, and the one before it. */
const KEPT = 2;
/** After the time within which each is to be read again. Then somebody hears of it. */
const LATE_DAYS = 7;

export type FileProblem = 'missing' | 'altered' | 'misnamed' | 'failed';
type Problems = { readonly file: string; readonly problem: FileProblem }[];

export interface CopyRules {
  readonly recopyDays: number;
  /** Within how many days each file is read to its end again. */
  readonly verifyDays: number;
  /** How much of that is read in one night, at the most. */
  readonly verifyBytes: number;
}

export interface CopyResult {
  readonly files: number;
  readonly copied: number;
  /** Read to their end just now, besides those that were copied, and what was stored. */
  readonly verified: number;
  /** Not read for longer than was agreed: the limit is too low for all there is. */
  readonly overdue: number;
  /** By the ids of their records, for whoever looks into it. */
  readonly problems: Problems;
}

export async function copyFiles(
  db: PrismaClient,
  originals: Pick<StoragePort, 'get' | 'head'>,
  store: Pick<FileCopyStore, 'add' | 'addList'>,
  certificate: BackupCertificate,
  rules: CopyRules,
  now = new Date(),
): Promise<CopyResult> {
  const known = await FileProblems.of(db);
  const problems: Problems = await checkFilesInDatabase(db, rules.verifyDays, now, known);
  const toVerify: (StoredFile & { readonly newest: FileCopyRow })[] = [];
  const say = async (file: StoredFile, problem: FileProblem) => {
    if (await isGone(db, file)) return false;
    problems.push({ file: `${file.kind} ${file.id}`, problem });
    if (problem !== 'failed') {
      await known.set(`${file.kind} ${file.id}`, problem === 'missing' ? 'missing' : 'altered');
    }
    return true;
  };
  let inARow = 0;
  /** What came of it, or `failed`. Not even that when it is no longer about one file. */
  const attempt = async (file: StoredFile, work: () => Promise<string>): Promise<string> => {
    try {
      const outcome = await work();
      inARow = 0;
      return outcome;
    } catch (error) {
      inARow += 1;
      if (inARow === FAILURES_IN_A_ROW) throw error;
      process.stderr.write(`${file.kind} ${file.id}: ${describeFailure(error)}\n`);
      return 'failed';
    }
  };

  let [files, copied, verified] = [0, 0, 0];
  let late: number;
  try {
    for await (const file of storedFiles(db)) {
      const [newest] = file.copies;
      const isCurrent =
        newest !== undefined &&
        newest.certificateSha256 === certificate.sha256 &&
        now.getTime() - newest.storedAt.getTime() < rules.recopyDays * DAY_MS;
      const outcome = await attempt(file, async () =>
        isCurrent
          ? ((await problemOf(originals, file)) ?? 'there')
          : copy(db, originals, store, certificate, file),
      );
      if (outcome === 'gone') continue;
      const problem = PROBLEMS.find((one) => one === outcome);
      if (problem !== undefined) {
        if (await say(file, problem)) files += 1;
        continue;
      }
      files += 1;
      if (isCurrent) toVerify.push({ ...file, newest });
      else {
        copied += 1;
        await known.set(`${file.kind} ${file.id}`, null);
      }
    }

    late = await verifyOldest(toVerify, rules, now, known, async (file) => {
      const outcome = await attempt(file, async () => {
        const found = await readOriginal(originals, file);
        return typeof found === 'string' ? found : 'whole';
      });
      const problem = PROBLEMS.find((one) => one === outcome);
      if (problem !== undefined) {
        await say(file, problem);
        return;
      }
      const where = { sealedSha256: file.newest.sealedSha256 };
      await db.fileCopy.updateMany({ where, data: { originalVerifiedAt: now } });
      await known.set(`${file.kind} ${file.id}`, null);
      verified += 1;
    });
  } finally {
    // Also of a run that broke off: the database is backed up all the same, and
    // whoever looks from outside goes by what that backup can rely on.
    await store.addList({
      ...{ at: new Date().toISOString(), copies: await reliedOn(db) },
      problems: problems.length,
    });
  }
  if (problems.length === 0 && late === 0) {
    const allCopiedAt = new Date();
    await db.fileCopyState.upsert({
      where: { id: 1 },
      create: { allCopiedAt },
      update: { allCopiedAt },
    });
  }
  return { files, copied, verified, overdue: late, problems };
}

const PROBLEMS: readonly FileProblem[] = ['missing', 'altered', 'misnamed', 'failed'];

/** One part of them every day, so that each is read again within the time that was agreed. */
export async function checkFilesInDatabase(
  db: PrismaClient,
  verifyDays: number,
  now = new Date(),
  problems?: FileProblems,
): Promise<{ file: string; problem: FileProblem }[]> {
  const known = problems ?? (await FileProblems.of(db));
  const number = Math.floor(now.getTime() / DAY_MS) % verifyDays;
  const found = await filesInDatabase(db, { number, of: verifyDays });
  for (const file of found.whole) await known.set(file, null);
  for (const file of found.altered) await known.set(file, 'altered');
  for (const file of found.lost) await known.set(file, 'missing');
  return [
    ...found.altered.map((file) => ({ file, problem: 'altered' as const })),
    ...found.lost.map((file) => ({ file, problem: 'missing' as const })),
  ];
}

/** The newest copy of each file: all that a backup of the database from now can open. */
async function reliedOn(db: PrismaClient): Promise<string[]> {
  const rows = await db.$queryRaw<{ sha256: string }[]>`
    SELECT DISTINCT ON ("attachment_id", "resource_id") "sealed_sha256" AS "sha256"
    FROM "file_copy" ORDER BY "attachment_id", "resource_id", "stored_at" DESC`;
  return rows.map(({ sha256 }) => sha256);
}

/**
 * Those that something was wrong with, then the others by how long ago they were
 * read. Enough of them each night that all have their turn in time, and all that
 * are due, up to the limit. Returns how many are late in spite of that.
 */
async function verifyOldest(
  files: (StoredFile & { readonly newest: FileCopyRow })[],
  { verifyDays, verifyBytes }: CopyRules,
  now: Date,
  known: FileProblems,
  verify: (file: StoredFile & { readonly newest: FileCopyRow }) => Promise<void>,
): Promise<number> {
  const readAt = (file: (typeof files)[number]) => file.newest.originalVerifiedAt.getTime();
  const isSuspect = (file: StoredFile) => known.has(`${file.kind} ${file.id}`);
  const queue = [...files].sort(
    (a, b) => Number(isSuspect(b)) - Number(isSuspect(a)) || readAt(a) - readAt(b),
  );
  const share = queue.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0) / verifyDays;
  const isOlderThan = (file: (typeof files)[number], days: number) =>
    now.getTime() - readAt(file) >= days * DAY_MS;
  let [bytes, late] = [0, 0];
  for (const file of queue) {
    const isWanted = isSuspect(file) || isOlderThan(file, verifyDays) || bytes < share;
    // At least one, however large it is.
    if (isWanted && (bytes === 0 || bytes + (file.sizeBytes ?? 0) <= verifyBytes)) {
      bytes += Math.max(file.sizeBytes ?? 0, 1);
      await verify(file);
    } else if (isOlderThan(file, verifyDays + LATE_DAYS)) {
      late += 1;
    }
  }
  return late;
}

/** Every night, so that a loss is noticed while the copies are still there. */
async function problemOf(
  originals: Pick<StoragePort, 'head'>,
  file: StoredFile,
): Promise<FileProblem | null> {
  if (!file.ownKey) return 'misnamed';
  const found = await originals.head(file.storageKey);
  if (found === null) return 'missing';
  return found.sizeBytes === file.sizeBytes ? null : 'altered';
}

/** All of it, if it is what was stored. */
async function readOriginal(
  originals: Pick<StoragePort, 'get'>,
  file: StoredFile,
): Promise<FileProblem | { readonly content: Buffer; readonly checksum: string }> {
  if (!file.ownKey) return 'misnamed';
  const original = await originals.get(file.storageKey);
  if (original === null) return 'missing';
  const { content } = original;
  const checksum = sha256Of(content);
  const isWhole =
    content.length === file.sizeBytes &&
    (file.checksumSha256 === null || file.checksumSha256 === checksum);
  return isWhole ? { content, checksum } : 'altered';
}

/** The checksum of the new copy, or why there is none. */
async function copy(
  db: PrismaClient,
  originals: Pick<StoragePort, 'get'>,
  store: Pick<FileCopyStore, 'add'>,
  certificate: BackupCertificate,
  file: StoredFile,
): Promise<string> {
  const original = await readOriginal(originals, file);
  if (typeof original === 'string') return original;
  const { content, checksum } = original;
  const sealed = seal(content, certificate);
  await store.add(sealed);
  const of = file.kind === 'resource' ? { resourceId: file.id } : { attachmentId: file.id };
  try {
    await db.$transaction(async (tx) => {
      await tx.fileCopy.create({
        data: {
          ...{ id: randomUUID(), ...of, wrappedKey: sealed.wrappedKey },
          ...{ sealedSha256: sealed.sha256, certificateSha256: certificate.sha256 },
        },
      });
      if (file.kind === 'resource' && file.checksumSha256 === null) {
        const data = { checksumSha256: checksum };
        await tx.resource.updateMany({ where: { id: file.id, checksumSha256: null }, data });
      }
      const kept = file.copies.slice(0, KEPT - 1).map((one) => one.sealedSha256);
      const notIn = [...kept, sealed.sha256];
      await tx.fileCopy.deleteMany({ where: { ...of, sealedSha256: { notIn } } });
    });
  } catch (error) {
    // Deleted in the meantime. Its key was never kept, so nobody can read that copy.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
      return 'gone';
    }
    throw error;
  }
  return sealed.sha256;
}

async function isGone(db: PrismaClient, { kind, id }: StoredFile): Promise<boolean> {
  const where = { id };
  return (
    (kind === 'resource'
      ? await db.resource.count({ where })
      : await db.evidenceAttachment.count({ where })) === 0
  );
}
