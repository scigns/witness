/**
 * What every export shares: collecting a workspace, writing it into an
 * archive, and sending that archive so that a partial one is never mistaken
 * for a whole one. Who may ask, and for what, is decided by the caller.
 *
 * The archive is written straight to the response. No copy of it is kept in a
 * temporary file, in storage or in a cache, so there is none to clean up.
 */

import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import type { Writable } from 'node:stream';

import { visibleDetail } from '../infrastructure/audit-detail.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { StoragePort } from '../storage/storage.port.js';
import { resolveStoredContent } from '../storage/storage.service.js';
import { batches } from './batches.js';
import { deletedFrom, placesIn } from './deleted-items.js';
import {
  collectWorkspace,
  hideActors,
  isParticipantActor,
  referencedBy,
  type AuditSubjects,
  type ExportFile,
  type ExportTransaction,
  type WorkspaceContent,
  type WorkspaceScope,
} from './workspace-content.js';
import { ZipDownload } from './zip-download.js';

export const COLLECT_TIMEOUT_MS = 60_000;

/** In every README: whose agreement a copy depends on, and what can be checked. */
export const WHAT_IT_FOLLOWS = `What participants agreed to
---------------------------
This is a copy for your own records. It includes what a participant told you
only while they agree to participate and to internal use. A recording or an
upload, its transcript, AI summaries and knowledge drawn from it each also need
their agreement to that use. If they withdrew or did not agree, the item is
left out, and so is any report that lists it as a source. The same goes for
evidence that was itself withdrawn, and for evidence that came from a
participant but no longer records which one. Knowledge that a community
restricted, or that is marked restricted, is left out with the evidence it was
drawn from, or that one of its other names came from. Knowledge that lost some
of its evidence to a deletion is left out until a reviewer has confirmed it
again.

It is not permission to quote, report or publish anything. Those need their
own consent, which can change after this copy was made.

What people wrote in their own words, such as a decision, a report or a title,
is included as written, even if it repeats what a participant said. So is
evidence that never came from a participant, such as your own observations.

Checksums and audit hashes
--------------------------
The checksums in manifest.json are of the files in this archive. Use them to
check that your copy is intact.

"hash" and "previousHash" in the audit trails are of Witness's original
records, not of what is written here. An event marked "redacted" had details
left out of this copy. An event marked "erased" lost them for good, when the
item was deleted: "erasureId" says which deletion, and its own history says who
confirmed it. Neither hash can be worked out again from this copy.
`;

/** For software reading the archive: the same. */
export const MANIFEST_TERMS = {
  checksumsCover: 'files_in_this_archive',
  auditHashesCover: 'original_records',
  permissionBasis: 'participation_and_internal_use',
} as const;

export interface ExportedActorRow {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
  readonly subject: string | null;
}

/**
 * What to call a person. Where they are not `known`, their id is left out as
 * well, because it would tie together everything they did. `erased` says that
 * the event's own detail, and the item it was about, are gone from Witness.
 */
export type NamePerson = (
  actor: ExportedActorRow,
  subjectType?: AuditSubjects['type'],
  erased?: boolean,
) => { readonly displayName: string; readonly known: boolean };

export interface WorkspaceArchive {
  readonly organisationId: string;
  readonly content: WorkspaceContent;
  readonly history: unknown[];
  readonly people: unknown[];
}

@Injectable()
export class ExportsService {
  private readonly logger = new Logger(ExportsService.name);
  private readonly running = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(StoragePort) private readonly storage: StoragePort | null,
  ) {}

  /**
   * One export at a time for each person, `subject`. `begin` is called once `collect` has
   * succeeded, so a refusal or a failure before then is an ordinary response.
   */
  async deliver<T>(
    subject: string,
    begin: () => Writable,
    collect: () => Promise<T>,
    send: (data: T, zip: ZipDownload) => Promise<void>,
  ): Promise<void> {
    if (this.running.has(subject)) {
      throw new ConflictException({
        error: {
          code: 'EXPORT_IN_PROGRESS',
          message: 'Your export is already being prepared. Wait for it to finish.',
        },
      });
    }
    this.running.add(subject);
    try {
      const data = await collect();
      const out = begin();
      try {
        const zip = new ZipDownload(out);
        await send(data, zip);
        zip.end();
      } catch (error) {
        // Too late for an error response. Breaking the connection is what
        // stops a partial archive from looking like a complete one.
        this.logger.warn(`Export for ${subject} did not finish.`);
        out.destroy(error instanceof Error ? error : undefined);
      }
    } finally {
      this.running.delete(subject);
    }
  }

  /**
   * Everything in one workspace, with the history of it, of what was deleted
   * from it, and of `alsoAbout`.
   */
  async collect(
    tx: ExportTransaction,
    scope: WorkspaceScope,
    name: NamePerson,
    alsoAbout: readonly AuditSubjects[] = [],
  ): Promise<WorkspaceArchive> {
    const content = await collectWorkspace(tx, scope);
    const { subjects, actorIds } = referencedBy(content.sections);
    const deleted = await deletedFrom(tx, placesIn(scope.workspaceId, content.sections));
    const history = await this.history(
      tx,
      [...subjects, ...alsoAbout, ...deleted],
      name,
      content.withheld.ids,
    );

    const actors = new Map<string, ExportedActorRow>();
    for (const some of batches(actorIds)) {
      for (const actor of await tx.actor.findMany({ where: { id: { in: some } } })) {
        actors.set(actor.id, actor);
      }
    }
    // Listed only if some item still says what they did: an entry with nothing
    // beside it would point to what was hidden.
    const shownActors = hideActors(content.sections, (id, type) => {
      const actor = actors.get(id);
      return actor === undefined || !exportedActor(actor, name, type).known;
    });
    const people = [...actors.values()]
      .filter(({ id }) => shownActors.has(id))
      .map((actor) => exportedActor(actor, name).shown);
    return { organisationId: scope.organisationId, content, history, people };
  }

  /**
   * `redacted` marks an event that this copy says less about than Witness does.
   * `erased` marks one whose detail Witness no longer has either. Neither
   * matches its hash, and the id is then left out: with it, and the few things
   * it could have said, the hash would confirm a guess at what was removed.
   */
  async history(
    tx: ExportTransaction,
    subjects: readonly AuditSubjects[],
    name: NamePerson,
    withheldIds: ReadonlySet<string> = new Set(),
  ): Promise<unknown[]> {
    const found: unknown[] = [];
    for (const { type, ids } of subjects) {
      for (const some of batches(ids)) {
        const events = await tx.auditEvent.findMany({
          where: { subjectType: type, subjectId: { in: some } },
          include: { actor: true },
          orderBy: { sequence: 'asc' },
        });
        for (const event of events) {
          const original = event.metadata as Record<string, string>;
          const metadata = mentions(original, withheldIds) ? {} : visibleDetail(event);
          const erased = event.erasureId !== null;
          const { shown, known } = exportedActor(event.actor, name, type, erased);
          const redacted = !known || Object.keys(metadata).length !== Object.keys(original).length;
          found.push({
            ...(redacted || erased ? {} : { id: event.id }),
            subjectType: event.subjectType,
            subjectId: event.subjectId,
            action: event.action,
            actor: shown,
            occurredAt: event.occurredAt,
            metadata,
            redacted,
            erased,
            ...(erased ? { erasureId: event.erasureId } : {}),
            previousHash: event.previousHash,
            hash: event.hash,
          });
        }
      }
    }
    return found;
  }

  /** Writes one workspace under `folder`. Returns the uploads that could not be read. */
  async writeWorkspace(
    zip: ZipDownload,
    folder: string,
    { organisationId, content, history, people }: WorkspaceArchive,
  ): Promise<{ path: string }[]> {
    for (const [model, rows] of Object.entries(content.sections)) {
      if (rows.length > 0) await zip.json(`${folder}/${kebab(model)}.json`, rows);
    }
    await zip.json(`${folder}/history.json`, history);
    await zip.json(`${folder}/people.json`, people);

    const unreadable: { path: string }[] = [];
    for (const file of content.files) {
      // The id keeps two uploads of the same name apart.
      const path = `${folder}/files/${file.id}/${safeName(file.filename)}`;
      const bytes = await this.read(file, organisationId);
      if (bytes === null) unreadable.push({ path });
      else await zip.add(path, bytes);
    }
    return unreadable;
  }

  private async read(file: ExportFile, organisationId: string): Promise<Buffer | null> {
    const query = {
      where: { id: file.id },
      select: { content: true, storageKey: true, sizeBytes: true, checksumSha256: true },
    };
    try {
      const row =
        file.kind === 'resource'
          ? await this.prisma.resource.findUnique(query)
          : await this.prisma.evidenceAttachment.findUnique(query);
      if (row === null) return null;
      return await resolveStoredContent(this.storage, row, {
        organisationId,
        kind: file.kind,
        id: file.id,
      });
    } catch {
      this.logger.warn(`Export could not read ${file.kind} ${file.id}.`);
      return null;
    }
  }
}

/** Some events list several ids in one value. */
function mentions(metadata: Record<string, string>, ids: ReadonlySet<string>): boolean {
  return Object.values(metadata).some((value) =>
    value.split(/[^\w-]+/u).some((word) => ids.has(word)),
  );
}

function exportedActor(
  { id, kind, displayName, subject }: ExportedActorRow,
  name: NamePerson,
  subjectType?: AuditSubjects['type'],
  erased = false,
): { shown: unknown; known: boolean } {
  // Machines are not people, and are always named.
  const person =
    kind !== 'human'
      ? { displayName, known: true }
      : isParticipantActor(subject)
        ? { displayName: 'A participant', known: false }
        : name({ id, kind, displayName, subject }, subjectType, erased);
  return {
    known: person.known,
    shown: { ...(person.known ? { id } : {}), kind, displayName: person.displayName },
  };
}

function kebab(model: string): string {
  return model.replace(/(?<=[a-z])(?=[A-Z])/gu, '-').toLowerCase();
}

/** A name that cannot climb out of the folder it is unpacked into. */
function safeName(filename: string): string {
  const cleaned = filename.replace(/[\p{Cc}/\\:*?"<>|]/gu, '_').replace(/^\.+/u, '_');
  return cleaned === '' ? 'file' : cleaned;
}
