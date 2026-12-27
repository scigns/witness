/** Every file that the database says is in the file store, and what it should be. */

import type { PrismaClient } from '@prisma/client';

import { objectKey, type StorageKind } from '../storage/storage.service.js';

const AT_ONCE = 500;

export interface FileCopyRow {
  readonly sealedSha256: string;
  readonly wrappedKey: Uint8Array;
  readonly certificateSha256: string;
  readonly storedAt: Date;
}

export interface StoredFile {
  readonly kind: StorageKind;
  readonly id: string;
  readonly storageKey: string;
  /** Whether that is the only name this file may have. Nothing is read or written by another. */
  readonly ownKey: boolean;
  readonly contentType: string;
  readonly sizeBytes: number | null;
  /** Null for a resource from before it was recorded that was never copied. */
  readonly checksumSha256: string | null;
  /** The newest first. */
  readonly copies: readonly FileCopyRow[];
}

export async function* storedFiles(db: PrismaClient): AsyncGenerator<StoredFile> {
  const copies = { orderBy: { storedAt: 'desc' } } as const;
  const page = { orderBy: { id: 'asc' }, take: AT_ONCE } as const;
  const own = { id: true, storageKey: true, contentType: true, sizeBytes: true } as const;

  for (let after = '00000000-0000-0000-0000-000000000000'; ;) {
    const rows = await db.evidenceAttachment.findMany({
      ...page,
      where: { storageKey: { not: null }, id: { gt: after } },
      select: {
        ...{ ...own, checksumSha256: true, copies },
        evidence: { select: { organisationId: true } },
      },
    });
    for (const { evidence, ...row } of rows) {
      yield describe('evidence-attachment', evidence.organisationId, row);
    }
    if (rows.length < AT_ONCE) break;
    after = rows.at(-1)!.id;
  }
  for (let after = '00000000-0000-0000-0000-000000000000'; ;) {
    const rows = await db.resource.findMany({
      ...page,
      where: { storageKey: { not: null }, id: { gt: after } },
      select: {
        ...{ ...own, checksumSha256: true, copies },
        workspace: { select: { organisationId: true } },
      },
    });
    for (const { workspace, ...row } of rows) {
      yield describe('resource', workspace.organisationId, row);
    }
    if (rows.length < AT_ONCE) break;
    after = rows.at(-1)!.id;
  }
}

function describe(
  kind: StorageKind,
  organisationId: string,
  row: Omit<StoredFile, 'kind' | 'ownKey' | 'storageKey' | 'contentType'> & {
    readonly storageKey: string | null;
    readonly contentType: string | null;
  },
): StoredFile {
  const storageKey = row.storageKey ?? '';
  return {
    ...row,
    ...{ kind, storageKey },
    ownKey: storageKey === objectKey({ organisationId, kind, id: row.id }),
    contentType: row.contentType ?? 'application/octet-stream',
  };
}
