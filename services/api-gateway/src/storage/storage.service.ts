/**
 * `objectKey()` — the one place a storage key is built, so every caller
 * isolates by tenant the same way. Prefixed by organisation, so a lifted
 * per-tenant IAM policy or a bucket-per-tenant migration later (Flight 1's
 * "the abstraction must permit a tenant to move later to its own bucket") is
 * a prefix change, not an application rewrite — and so a bug in one
 * consumer cannot produce a key that reads another organisation's object,
 * because there is no path to constructing one that does not start here.
 */

import { createHash } from 'node:crypto';

import {
  ConflictException,
  type HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import type { PrismaClient } from '@prisma/client';

import { STORED_FILE_STATES, type StoredFileState } from '@witness/contracts';

import type { StoragePort } from './storage.port.js';

export type StorageKind = 'evidence-attachment' | 'resource';

export function objectKey(input: {
  organisationId: string;
  kind: StorageKind;
  id: string;
}): string {
  return `${input.organisationId}/${input.kind}/${input.id}`;
}

/**
 * Resolves the bytes behind a row that carries exactly one of
 * `content`/`storageKey` (`EvidenceAttachment`, `Resource`) — the one place
 * that branch is read, shared by every consumer (`EvidenceAttachmentService`,
 * `TranscriptService`'s background job) so a future third one cannot forget
 * the `storageKey` half. Throws a plain `Error` rather than a Nest HTTP
 * exception: `TranscriptService`'s background job is not a request/response
 * cycle, and its existing catch block turns any thrown error into a clean
 * `failed` transcript with the message as the reason — the same resilience
 * path a corrupt or unsupported recording already takes.
 *
 * It returns what was stored, or nothing: each time the bytes are compared to
 * the size and checksum in the record. So a file that was lost or damaged, or
 * that a recovery has not brought back, is never passed off as the original.
 */
export class StoredFileError extends Error {
  constructor(
    readonly problem: 'missing' | 'altered' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}

/** For whoever asked for the file. `otherwise` is said of what is wrong with its record. */
export function asStoredFileResponse(error: unknown, otherwise: string): HttpException {
  const message = error instanceof Error ? error.message : String(error);
  const say = (code: string) => ({ error: { code, message } });
  if (!(error instanceof StoredFileError)) return new NotFoundException(say(otherwise));
  if (error.problem === 'missing') return new NotFoundException(say('STORED_FILE_MISSING'));
  if (error.problem === 'altered') return new ConflictException(say('STORED_FILE_ALTERED'));
  return new ServiceUnavailableException(say('FILE_STORAGE_UNAVAILABLE'));
}

export function assertStorageOwnership(
  storageKey: string,
  owner: { organisationId: string; kind: StorageKind; id: string },
): void {
  if (storageKey !== objectKey(owner))
    throw new Error('Stored object ownership does not match its record.');
}

export async function resolveStoredContent(
  storage: StoragePort | null,
  row: {
    content: Buffer | null;
    storageKey: string | null;
    sizeBytes: number | null;
    /** Null for one from before it was recorded, until it is first copied. */
    checksumSha256: string | null;
  },
  owner: { organisationId: string; kind: StorageKind; id: string },
): Promise<Buffer> {
  let content: Buffer;
  if (row.storageKey !== null) {
    assertStorageOwnership(row.storageKey, owner);
    if (storage === null) {
      throw new StoredFileError(
        'unavailable',
        'This attachment is in object storage, which is not configured on this deployment.',
      );
    }
    const stored = await storage.get(row.storageKey);
    if (stored === null) {
      throw new StoredFileError(
        'missing',
        'This attachment has a record but its object is missing from storage.',
      );
    }
    ({ content } = stored);
  } else if (row.content === null) {
    throw new StoredFileError(
      'missing',
      'This attachment has a record with no content in either storage.',
    );
  } else {
    ({ content } = row);
  }
  const isWhole =
    (row.sizeBytes === null || content.length === row.sizeBytes) &&
    (row.checksumSha256 === null ||
      createHash('sha256').update(content).digest('hex') === row.checksumSha256);
  if (!isWhole) {
    throw new StoredFileError(
      'altered',
      'This file is not what was stored, so it is not shown. Whoever runs Witness has to look at it.',
    );
  }
  return content;
}

/**
 * Whether the files of this database were not compared to it since it was
 * recovered. Until they are, none is known to be there or to be the right one.
 */
export async function filesAwaitComparison(
  db: Pick<PrismaClient, 'fileRecovery'>,
): Promise<boolean> {
  const state = await db.fileRecovery.findUnique({ where: { id: 1 } });
  return state !== null && state.comparedAt === null;
}

/** What is known of a file by the last that looked. Its bytes are compared again when it is opened. */
export function fileStateOf(
  row: { readonly fileProblem: { readonly problem: string } | null },
  awaitsComparison: boolean,
): StoredFileState {
  const problem = STORED_FILE_STATES.find((state) => state === row.fileProblem?.problem);
  return problem ?? (awaitsComparison ? 'unverified' : 'available');
}
