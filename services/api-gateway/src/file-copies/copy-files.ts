/**
 * Sends an encrypted copy of every stored file off the host and out of the file
 * store, once, and again before the first one ends or when the certificate is
 * another. A file that is not what it was when it was stored is never copied:
 * the copies from before are then the only good ones.
 */

import { randomUUID } from 'node:crypto';

import { Prisma, type PrismaClient } from '@prisma/client';

import { describeFailure } from '../observability/safe-error.js';
import type { StoragePort } from '../storage/storage.port.js';
import type { FileCopyStore } from './file-copy-store.js';
import { seal, sha256Of, type BackupCertificate } from './sealed-file.js';
import { storedFiles, type StoredFile } from './stored-files.js';

const DAY_MS = 24 * 60 * 60_000;
/** By then it is not about one file. */
const FAILURES_IN_A_ROW = 3;
/** The one relied on, and the one before it. */
const KEPT = 2;

export type FileProblem = 'missing' | 'altered' | 'misnamed' | 'failed';

export interface CopyResult {
  readonly files: number;
  readonly copied: number;
  /** By the ids of their records, for whoever looks into it. */
  readonly problems: readonly { readonly file: string; readonly problem: FileProblem }[];
}

export async function copyFiles(
  db: PrismaClient,
  originals: Pick<StoragePort, 'get' | 'head'>,
  store: Pick<FileCopyStore, 'add' | 'addList'>,
  certificate: BackupCertificate,
  recopyDays: number,
  now = new Date(),
): Promise<CopyResult> {
  const problems: { file: string; problem: FileProblem }[] = [];
  const relied: string[] = [];
  let [files, copied, inARow] = [0, 0, 0];
  for await (const file of storedFiles(db)) {
    const [newest] = file.copies;
    const isCurrent =
      newest !== undefined &&
      newest.certificateSha256 === certificate.sha256 &&
      now.getTime() - newest.storedAt.getTime() < recopyDays * DAY_MS;
    /** Why not, or the name of the copy there is now. */
    let outcome: string;
    try {
      outcome = isCurrent
        ? ((await problemOf(originals, file)) ?? newest.sealedSha256)
        : await copy(db, originals, store, certificate, file);
      inARow = 0;
    } catch (error) {
      inARow += 1;
      if (inARow === FAILURES_IN_A_ROW) throw error;
      process.stderr.write(`${file.kind} ${file.id}: ${describeFailure(error)}\n`);
      outcome = 'failed';
    }
    const problem = PROBLEMS.find((one) => one === outcome);
    if (problem !== undefined && (await isGone(db, file))) continue;
    if (outcome === 'gone') continue;
    files += 1;
    if (problem !== undefined) {
      problems.push({ file: `${file.kind} ${file.id}`, problem });
      if (newest !== undefined) relied.push(newest.sealedSha256);
    } else {
      relied.push(outcome);
      if (!isCurrent) copied += 1;
    }
  }
  await store.addList({ at: new Date().toISOString(), copies: relied, problems: problems.length });
  if (problems.length === 0) {
    const allCopiedAt = new Date();
    await db.fileCopyState.upsert({
      where: { id: 1 },
      create: { allCopiedAt },
      update: { allCopiedAt },
    });
  }
  return { files, copied, problems };
}

const PROBLEMS: readonly FileProblem[] = ['missing', 'altered', 'misnamed', 'failed'];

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

/** The checksum of the new copy, or why there is none. */
async function copy(
  db: PrismaClient,
  originals: Pick<StoragePort, 'get'>,
  store: Pick<FileCopyStore, 'add'>,
  certificate: BackupCertificate,
  file: StoredFile,
): Promise<string> {
  if (!file.ownKey) return 'misnamed';
  const original = await originals.get(file.storageKey);
  if (original === null) return 'missing';
  const checksum = sha256Of(original.content);
  if (
    original.content.length !== file.sizeBytes ||
    (file.checksumSha256 !== null && file.checksumSha256 !== checksum)
  ) {
    return 'altered';
  }
  const sealed = seal(original.content, certificate);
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
