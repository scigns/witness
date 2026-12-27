/**
 * Application layer for program resources — presentations, briefing papers,
 * and links a facilitator makes available to a program (Client-Ready
 * Experience overhaul, Phase 12).
 *
 * Mirrors `EvidenceAttachmentService`'s file-handling shape exactly,
 * including where the bytes live (`content` in Postgres, or `storageKey` in
 * an S3-compatible store when `StoragePort` is available — see that file's
 * doc comment and `storage.port.ts`) and `ConsentTemplatesService`'s
 * read/write shape otherwise. Unlike an evidence attachment, a resource
 * carries no participant consent to check — it is facilitator-authored
 * material, not participant contribution.
 */

import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';

import {
  createResource,
  removeResource,
  toAgendaItemId,
  toCoDesignSessionId,
  toResourceId,
  toUserId,
  toWorkspaceId,
  InvariantViolation,
  type PendingAuditEvent,
  type Resource,
} from '@witness/domain';
import type {
  CreateFileResourceMetadata,
  CreateLinkResourceRequest,
  ResourceView,
} from '@witness/contracts';

import { PrismaService } from '../infrastructure/prisma.service.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { describeFailure } from '../observability/safe-error.js';
import { validateUploadMetadata } from '../storage/upload-metadata.js';
import { StoragePort } from '../storage/storage.port.js';
import {
  asStoredFileResponse,
  assertStorageOwnership,
  filesAwaitComparison,
  fileStateOf,
  resolveStoredContent,
} from '../storage/storage.service.js';
import { StorageQuotaService } from '../organisations/storage-quota.service.js';
import type { StorageReservation } from '@prisma/client';
import type { Principal } from '../authz/authorization.port.js';

/** Matches `EvidenceAttachmentService`'s own default cap. */
const FILE_MAX_BYTES = 50 * 1024 * 1024;

export interface UploadedResourceFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface ResourceContent {
  filename: string;
  contentType: string;
  content: Buffer;
}

type ResourceRow = Awaited<ReturnType<PrismaService['resource']['findFirstOrThrow']>> & {
  fileProblem: { problem: string } | null;
  uploadedBy: { displayName: string };
};

const ALSO = {
  uploadedBy: { select: { displayName: true } },
  fileProblem: { select: { problem: true } },
} as const;

@Injectable()
export class ResourcesService {
  private readonly logger = new Logger(ResourcesService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(StoragePort) private readonly storage: StoragePort | null,
    private readonly storageQuota: StorageQuotaService,
  ) {}

  async list(workspaceId: string): Promise<ResourceView[]> {
    await this.requireWorkspace(workspaceId);

    const rows = await this.prisma.resource.findMany({
      where: { workspaceId },
      include: ALSO,
      orderBy: { createdAt: 'desc' },
    });

    const awaits = await filesAwaitComparison(this.prisma);
    return rows.map((row) => toView(row, awaits));
  }

  async createLink(
    workspaceId: string,
    request: CreateLinkResourceRequest,
    principal: Principal,
  ): Promise<ResourceView> {
    await this.requireWorkspace(workspaceId);
    await this.requireResourceContext(workspaceId, request);
    const actor = await resolveActor(this.prisma, principal);
    const userId = this.requirePrincipalUserId(principal);
    const now = new Date();

    const outcome = createResource({
      id: toResourceId(randomUUID()),
      workspaceId: toWorkspaceId(workspaceId),
      sessionId: request.sessionId ? toCoDesignSessionId(request.sessionId) : null,
      agendaItemId: request.agendaItemId ? toAgendaItemId(request.agendaItemId) : null,
      title: request.title,
      description: request.description ?? null,
      content: { resourceType: 'link', externalUrl: request.externalUrl },
      uploadedById: toUserId(userId),
      uploadedBy: actor,
      createdAt: now,
    });

    await this.persist(outcome.resource, outcome.event, now);
    return toView(await this.requireRow(workspaceId, outcome.resource.id), false);
  }

  async createFile(
    workspaceId: string,
    metadata: CreateFileResourceMetadata,
    file: UploadedResourceFile | undefined,
    principal: Principal,
    requestKey?: string,
  ): Promise<ResourceView> {
    if (file === undefined) {
      throw new PayloadTooLargeException({
        error: { code: 'FILE_REQUIRED', message: "No file was received in the 'file' field." },
      });
    }
    if (file.size > FILE_MAX_BYTES || file.buffer.length > FILE_MAX_BYTES) {
      throw new PayloadTooLargeException({
        error: {
          code: 'FILE_TOO_LARGE',
          message:
            `This file is ${Math.ceil(file.size / (1024 * 1024))} MB. The limit is ` +
            `${FILE_MAX_BYTES / (1024 * 1024)} MB.`,
        },
      });
    }

    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size !== file.buffer.length) {
      throw new BadRequestException({
        error: {
          code: 'INVALID_STORAGE_SIZE',
          message: 'The upload byte count does not match its content.',
        },
      });
    }

    validateUploadMetadata(file.originalname, file.mimetype);

    const workspace = await this.requireWorkspace(workspaceId);
    await this.requireResourceContext(workspaceId, metadata);

    const actor = await resolveActor(this.prisma, principal);
    const userId = this.requirePrincipalUserId(principal);
    const now = new Date();
    const id = toResourceId(randomUUID());

    const outcome = createResource({
      id,
      workspaceId: toWorkspaceId(workspaceId),
      sessionId: metadata.sessionId ? toCoDesignSessionId(metadata.sessionId) : null,
      agendaItemId: metadata.agendaItemId ? toAgendaItemId(metadata.agendaItemId) : null,
      title: metadata.title,
      description: metadata.description ?? null,
      content: {
        resourceType: 'file',
        originalFilename: file.originalname,
        contentType: file.mimetype,
        sizeBytes: file.size,
        content: file.buffer,
      },
      uploadedById: toUserId(userId),
      uploadedBy: actor,
      createdAt: now,
    });

    const checksumSha256 = createHash('sha256').update(file.buffer).digest('hex');
    let reservation;
    try {
      reservation = await this.storageQuota.reserve({
        organisationId: workspace.organisationId,
        requestKey,
        requestFingerprint: createHash('sha256')
          .update(
            JSON.stringify([
              principal.subject,
              workspaceId,
              metadata.title,
              metadata.description ?? null,
              metadata.sessionId ?? null,
              metadata.agendaItemId ?? null,
              file.originalname,
              file.mimetype,
              checksumSha256,
            ]),
          )
          .digest('hex'),
        kind: 'resource',
        sizeBytes: file.size,
        objectStorage: this.storage !== null,
        actor,
      });
    } catch (error) {
      if (error instanceof InvariantViolation && error.code === 'SUBSCRIPTION_INACTIVE')
        throw new ForbiddenException({ error: { code: error.code, message: error.message } });
      if (error instanceof InvariantViolation && error.code === 'STORAGE_QUOTA_EXCEEDED')
        throw new PayloadTooLargeException({ error: { code: error.code, message: error.message } });
      throw error;
    }
    if (reservation.state === 'COMMITTED')
      return toView(
        await this.requireRow(workspaceId, reservation.targetId),
        await filesAwaitComparison(this.prisma),
      );
    const resource = { ...outcome.resource, id: toResourceId(reservation.targetId) };
    const storageKey = reservation.storageKey;
    let putCompleted = false;
    try {
      await this.storageQuota.claim(reservation);
      if (storageKey !== null && this.storage !== null)
        await this.storage.put(storageKey, file.buffer, file.mimetype);
      putCompleted = true;
      await this.persist(
        resource,
        outcome.event,
        now,
        { content: storageKey === null ? file.buffer : null, storageKey, checksumSha256 },
        reservation,
      );
    } catch (error) {
      if (error instanceof InvariantViolation && putCompleted) {
        try {
          if (storageKey !== null && this.storage !== null) await this.storage.delete(storageKey);
          await this.storageQuota.releaseKnownFailure(reservation, actor);
        } catch {
          await this.storageQuota.markUncertain(reservation);
        }
      } else {
        await this.storageQuota.markUncertain(reservation);
      }
      if (error instanceof InvariantViolation && error.code === 'SUBSCRIPTION_INACTIVE')
        throw new ForbiddenException({ error: { code: error.code, message: error.message } });
      if (error instanceof InvariantViolation && error.code === 'STORAGE_QUOTA_EXCEEDED')
        throw new PayloadTooLargeException({ error: { code: error.code, message: error.message } });
      throw error;
    }
    // Just stored.
    return toView(await this.requireRow(workspaceId, resource.id), false);
  }

  async content(workspaceId: string, resourceId: string): Promise<ResourceContent> {
    const row = await this.requireRow(workspaceId, resourceId);

    if (row.resourceType !== 'file' || (row.content === null && row.storageKey === null)) {
      throw new NotFoundException({
        error: {
          code: 'RESOURCE_NOT_A_FILE',
          message: `Resource '${resourceId}' is a link, not a file.`,
        },
      });
    }

    let content: Buffer;
    try {
      const workspace = await this.requireWorkspace(workspaceId);
      content = await resolveStoredContent(this.storage, row, {
        organisationId: workspace.organisationId,
        kind: 'resource',
        id: row.id,
      });
    } catch (error) {
      throw asStoredFileResponse(error, 'RESOURCE_NOT_FOUND');
    }

    return {
      filename: row.originalFilename ?? row.title,
      contentType: row.contentType ?? 'application/octet-stream',
      content,
    };
  }

  async remove(workspaceId: string, resourceId: string, principal: Principal): Promise<void> {
    const row = await this.requireRow(workspaceId, resourceId);
    const actor = await resolveActor(this.prisma, principal);
    const event = removeResource(toDomain(row), actor);
    const now = new Date();

    // Deleted before the transaction, mirroring createFile's own ordering
    // rationale in reverse: a failed object delete must leave the DB row
    // intact (safe to retry) rather than committing a row-gone state while
    // the object silently survives in R2 forever — the orphan this file
    // shipped with until a live pilot upload proved it (see PR history).
    if (row.storageKey !== null) {
      if (this.storage === null)
        throw new ServiceUnavailableException({
          error: {
            code: 'STORAGE_UNAVAILABLE',
            message: 'Object storage is unavailable; the resource remains retained and charged.',
          },
        });
      const workspace = await this.requireWorkspace(workspaceId);
      assertStorageOwnership(row.storageKey, {
        organisationId: workspace.organisationId,
        kind: 'resource',
        id: row.id,
      });
      await this.storage.delete(row.storageKey);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.resource.delete({ where: { id: resourceId } });
      await appendAuditEvent(tx, 'resource', resourceId, event, now);
    });
    // Again: a recovery of lost files may have put it back until the record was gone.
    if (row.storageKey !== null) {
      await this.storage?.delete(row.storageKey).catch((error: unknown) => {
        this.logger.warn(`Resource ${resourceId}: its file may remain: ${describeFailure(error)}`);
      });
    }
  }

  private async persist(
    resource: Resource,
    event: PendingAuditEvent,
    at: Date,
    storage?: { content: Buffer | null; storageKey: string | null; checksumSha256: string },
    reservation?: StorageReservation,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      if (reservation !== undefined)
        await this.storageQuota.checkReservation(tx, reservation, event.actor, at);

      await tx.resource.create({
        data: {
          id: resource.id,
          workspaceId: resource.workspaceId,
          sessionId: resource.sessionId,
          agendaItemId: resource.agendaItemId,
          title: resource.title,
          description: resource.description,
          resourceType: resource.resourceType,
          originalFilename: resource.originalFilename,
          contentType: resource.contentType,
          sizeBytes: resource.sizeBytes,
          content: storage?.content ?? null,
          storageKey: storage?.storageKey ?? null,
          checksumSha256: storage?.checksumSha256 ?? null,
          externalUrl: resource.externalUrl,
          uploadedById: resource.uploadedById,
          createdAt: resource.createdAt,
        },
      });
      if (reservation !== undefined) await this.storageQuota.commitReservation(tx, reservation);
      await appendAuditEvent(tx, 'resource', resource.id, event, at);
    });
  }

  /**
   * A resource is uploaded by a signed-in user. The development header names
   * nobody in particular, so it is refused rather than matched to whichever
   * user happens to have the same display name.
   */
  private requirePrincipalUserId(principal: Principal): string {
    if (principal.subject.startsWith('user:')) {
      return principal.subject.slice('user:'.length);
    }

    throw new NotFoundException({
      error: { code: 'USER_NOT_FOUND', message: 'No user record for the current principal.' },
    });
  }

  private async requireResourceContext(
    workspaceId: string,
    context: { sessionId?: string | null | undefined; agendaItemId?: string | null | undefined },
  ): Promise<void> {
    if (context.sessionId) {
      const session = await this.prisma.coDesignSession.findUnique({
        where: { id: context.sessionId },
        select: { workspaceId: true },
      });
      if (session === null || session.workspaceId !== workspaceId)
        throw new NotFoundException({
          error: {
            code: 'RESOURCE_CONTEXT_NOT_FOUND',
            message: 'Resource context is unavailable in this workspace.',
          },
        });
    }
    if (context.agendaItemId) {
      const agenda = await this.prisma.agendaItem.findUnique({
        where: { id: context.agendaItemId },
        select: { workspaceId: true, sessionId: true },
      });
      if (
        agenda === null ||
        agenda.workspaceId !== workspaceId ||
        (context.sessionId && agenda.sessionId !== null && agenda.sessionId !== context.sessionId)
      )
        throw new NotFoundException({
          error: {
            code: 'RESOURCE_CONTEXT_NOT_FOUND',
            message: 'Resource context is unavailable in this workspace.',
          },
        });
    }
  }

  private async requireWorkspace(workspaceId: string): Promise<{ organisationId: string }> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { organisationId: true },
    });

    if (workspace === null) {
      throw new NotFoundException({
        error: { code: 'WORKSPACE_NOT_FOUND', message: `No workspace with id '${workspaceId}'.` },
      });
    }

    return workspace;
  }

  private async requireRow(workspaceId: string, resourceId: string): Promise<ResourceRow> {
    const row = await this.prisma.resource.findUnique({
      where: { id: resourceId },
      include: ALSO,
    });

    if (row === null || row.workspaceId !== workspaceId) {
      throw new NotFoundException({
        error: {
          code: 'RESOURCE_NOT_FOUND',
          message: `No resource '${resourceId}' in workspace '${workspaceId}'.`,
        },
      });
    }

    return row;
  }
}

function toDomain(row: {
  id: string;
  workspaceId: string;
  sessionId: string | null;
  agendaItemId: string | null;
  title: string;
  description: string | null;
  resourceType: string;
  originalFilename: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  externalUrl: string | null;
  uploadedById: string;
  createdAt: Date;
}): Resource {
  return {
    id: toResourceId(row.id),
    workspaceId: toWorkspaceId(row.workspaceId),
    sessionId: row.sessionId !== null ? toCoDesignSessionId(row.sessionId) : null,
    agendaItemId: row.agendaItemId !== null ? toAgendaItemId(row.agendaItemId) : null,
    title: row.title,
    description: row.description,
    resourceType: row.resourceType as Resource['resourceType'],
    originalFilename: row.originalFilename,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    externalUrl: row.externalUrl,
    uploadedById: toUserId(row.uploadedById),
    createdAt: row.createdAt,
  };
}

function toView(row: ResourceRow, awaitsComparison: boolean): ResourceView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    agendaItemId: row.agendaItemId,
    title: row.title,
    description: row.description,
    resourceType: row.resourceType as ResourceView['resourceType'],
    originalFilename: row.originalFilename,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    fileState: row.resourceType === 'file' ? fileStateOf(row, awaitsComparison) : null,
    externalUrl: row.externalUrl,
    uploadedById: row.uploadedById,
    uploadedByName: row.uploadedBy.displayName,
    createdAt: row.createdAt.toISOString(),
  };
}
