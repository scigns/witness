/**
 * Every file that the database has a record of, and what it should be: those in
 * the file store, one by one, and those in the database itself.
 */

import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '@prisma/client';

import { objectKey, type StorageKind } from '../storage/storage.service.js';

const AT_ONCE = 500;

export interface FileCopyRow {
  readonly sealedSha256: string;
  readonly wrappedKey: Uint8Array;
  readonly certificateSha256: string;
  readonly storedAt: Date;
  /** When the file itself was last read to its end and was what was stored. */
  readonly originalVerifiedAt: Date;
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

export interface FilesInDatabase {
  readonly whole: readonly string[];
  readonly altered: readonly string[];
  /** A record of a file that is nowhere. */
  readonly lost: readonly string[];
}

/** Those that are backed up with the database. With `part`, only one of so many, by their ids. */
export async function filesInDatabase(
  db: PrismaClient,
  part: { readonly number: number; readonly of: number } = { number: 0, of: 1 },
): Promise<FilesInDatabase> {
  // One that something was found wrong with is looked at every time.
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
    ) "files"
    WHERE (hashtext("id"::text)::bigint + 2147483648) % ${part.of}::int = ${part.number}::int
       OR EXISTS (SELECT 1 FROM "file_problem" p WHERE "files"."id" IN (p."attachment_id", p."resource_id"))`;
  const of = (state: string) => rows.filter((row) => row.state === state).map(({ file }) => file);
  return { whole: of('whole'), altered: of('altered'), lost: of('lost') };
}

/** Why a file is not served, or not known to be what was stored. */
export type KnownProblem = 'missing' | 'altered' | 'unverified';

/** What is known to be wrong with files, by `<kind> <id>`, kept as it changes. */
export class FileProblems {
  private constructor(
    private readonly db: PrismaClient,
    private readonly known: Map<string, string>,
  ) {}

  static async of(db: PrismaClient): Promise<FileProblems> {
    const rows = await db.fileProblem.findMany();
    return new FileProblems(
      db,
      new Map(
        rows.map(({ attachmentId, resourceId, problem }) => [
          attachmentId === null ? `resource ${resourceId}` : `evidence-attachment ${attachmentId}`,
          problem,
        ]),
      ),
    );
  }

  has(file: string): boolean {
    return this.known.has(file);
  }

  /** Null once it was read and is what was stored. */
  async set(file: string, problem: KnownProblem | null): Promise<void> {
    if ((this.known.get(file) ?? null) === problem) return;
    const [kind, id] = file.split(' ') as [StorageKind, string];
    const isResource = kind === 'resource';
    if (problem === null) {
      const where = isResource ? { resourceId: id } : { attachmentId: id };
      await this.db.fileProblem.deleteMany({ where });
      this.known.delete(file);
      return;
    }
    // Nothing for one whose record was deleted meanwhile.
    if (isResource) {
      await this.db.$executeRaw`
        INSERT INTO "file_problem" ("id", "resource_id", "problem")
        SELECT ${randomUUID()}::uuid, "id", ${problem} FROM "resource" WHERE "id" = ${id}::uuid FOR KEY SHARE
        ON CONFLICT ("resource_id") DO UPDATE SET "problem" = excluded."problem"`;
    } else {
      await this.db.$executeRaw`
        INSERT INTO "file_problem" ("id", "attachment_id", "problem")
        SELECT ${randomUUID()}::uuid, "id", ${problem} FROM "evidence_attachment" WHERE "id" = ${id}::uuid FOR KEY SHARE
        ON CONFLICT ("attachment_id") DO UPDATE SET "problem" = excluded."problem"`;
    }
    this.known.set(file, problem);
  }
}
