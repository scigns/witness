/**
 * Application layer for institutional records.
 *
 * Orchestrates the domain and the adapters. Every business rule lives in
 * `@witness/domain`; this file supplies what the domain refuses to reach for
 * itself — identifiers, the clock, the hash function and persistence (ADR-0003).
 *
 * The audit chain is appended inside the same transaction as the state change.
 * A state change whose audit event failed to write is exactly the situation the
 * audit log exists to make impossible, so the two cannot be separated.
 *
 * Every method takes the workspace the request was authorised for and filters
 * on it (ADR-0035). A record in another workspace is reported exactly like one
 * that does not exist, so an id alone reveals nothing. Records that predate
 * workspace scoping have no workspace and therefore match no request.
 */

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  captureRecord,
  confirmRecord,
  correctRecord,
  createActor,
  createAuditEvent,
  createProvenance,
  createSource,
  isAccepted,
  permittedTransitions,
  rejectRecord,
  reopenRecord,
  submitForReview,
  toActorId,
  toAuditEventId,
  toRecordId,
  toSourceId,
  verifyChain,
  type Actor,
  type AuditEvent,
  type InstitutionalRecord,
  type RecordOutcome,
  type ReviewState,
  type SourceKind,
} from '@witness/domain';
import type {
  AuditEventView,
  CreateRecordRequest,
  RecordDetail,
  RecordSummary,
  ReviewAction,
} from '@witness/contracts';

import { PrismaService } from '../infrastructure/prisma.service.js';
import { sha256 } from '../infrastructure/hashing.js';
import type { Principal } from '../authz/authorization.port.js';

/** Maps a review action to the domain operation and the permission it needs. */
const ACTION_LABELS: Readonly<Record<ReviewAction['action'], string>> = Object.freeze({
  submit: 'submit',
  confirm: 'confirm',
  correct: 'correct',
  reject: 'reject',
  reopen: 'reopen',
});

@Injectable()
export class RecordsService {
  private readonly logger = new Logger(RecordsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ─── Reads ────────────────────────────────────────────────────────────────

  async list(workspaceId: string): Promise<RecordSummary[]> {
    const rows = await this.prisma.record.findMany({
      where: { workspaceId },
      orderBy: { updatedAt: 'desc' },
      include: { source: true },
      take: 200,
    });

    return rows.map((row) => ({
      id: row.id,
      workspaceId,
      title: row.title,
      reviewState: row.reviewState as RecordSummary['reviewState'],
      isInstitutionalRecord: isAccepted(row.reviewState as ReviewState),
      sourceLabel: row.source.label,
      capturedAt: row.capturedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async get(workspaceId: string, id: string): Promise<RecordDetail> {
    const row = await this.prisma.record.findFirst({
      where: { id, workspaceId },
      include: { source: true, capturedBy: true },
    });

    if (row === null) {
      throw new NotFoundException({
        error: { code: 'RECORD_NOT_FOUND', message: `No record with id '${id}'.` },
      });
    }

    // Audit events are a polymorphic association (subjectType + subjectId), not a
    // Prisma relation, so they're a separate query rather than an `include`.
    const auditEvents = await this.prisma.auditEvent.findMany({
      where: { subjectType: 'record', subjectId: id },
      orderBy: { occurredAt: 'asc' },
      include: { actor: true },
    });

    // Reconstruct the domain events so the chain is verified with the same code
    // the domain uses, rather than a second implementation that can drift.
    const domainEvents: AuditEvent[] = auditEvents.map((event) => ({
      id: toAuditEventId(event.id),
      subjectType: 'record',
      subjectId: event.subjectId,
      action: event.action as AuditEvent['action'],
      actor: this.toDomainActor(event.actor),
      occurredAt: event.occurredAt,
      previousHash: event.previousHash,
      hash: event.hash,
      metadata: (event.metadata ?? {}) as Record<string, string>,
    }));

    const verification = verifyChain(domainEvents, sha256);

    if (!verification.valid) {
      // Loud, because this means the audit trail has been altered in the
      // database. It is surfaced to the user rather than logged and hidden —
      // a memory system that quietly serves a broken chain is worse than one
      // that admits it.
      this.logger.error(`Audit chain broken for record ${id}: ${verification.reason}`);
    }

    const state = row.reviewState as ReviewState;

    return {
      id: row.id,
      workspaceId,
      title: row.title,
      body: row.body,
      reviewState: state,
      isInstitutionalRecord: isAccepted(state),
      sourceLabel: row.source.label,
      capturedAt: row.capturedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      provenance: {
        source: {
          id: row.source.id,
          kind: row.source.kind as RecordDetail['provenance']['source']['kind'],
          label: row.source.label,
          occurredAt: row.source.occurredAt.toISOString(),
        },
        capturedBy: {
          id: row.capturedBy.id,
          kind: row.capturedBy.kind as RecordDetail['provenance']['capturedBy']['kind'],
          displayName: row.capturedBy.displayName,
        },
        capturedAt: row.capturedAt.toISOString(),
        consentGrantId: row.consentGrantId,
      },
      auditTrail: auditEvents.map((event): AuditEventView => ({
        id: event.id,
        action: event.action,
        actor: {
          id: event.actor.id,
          kind: event.actor.kind as AuditEventView['actor']['kind'],
          displayName: event.actor.displayName,
        },
        occurredAt: event.occurredAt.toISOString(),
        hash: event.hash,
        previousHash: event.previousHash,
        metadata: (event.metadata ?? {}) as Record<string, string>,
      })),
      permittedActions: this.permittedActionsFor(state),
      auditChainValid: verification.valid,
    };
  }

  // ─── Writes ───────────────────────────────────────────────────────────────

  async create(
    workspaceId: string,
    request: CreateRecordRequest,
    principal: Principal,
  ): Promise<RecordDetail> {
    // A verified session cannot get here for a workspace that does not exist,
    // but the unscoped development header can; answer 404, not a foreign-key 500.
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (workspace === null) {
      throw new NotFoundException({
        error: { code: 'WORKSPACE_NOT_FOUND', message: `No workspace with id '${workspaceId}'.` },
      });
    }

    const actor = await this.resolveActor(principal);
    const now = new Date();

    const source = createSource({
      id: toSourceId(randomUUID()),
      kind: request.source.kind as SourceKind,
      label: request.source.label,
      occurredAt: new Date(request.source.occurredAt),
    });

    const provenance = createProvenance({
      source,
      capturedBy: actor,
      // A source dated in the future would otherwise fail the domain's
      // "capture cannot precede its source" invariant with a confusing message.
      // Clamping is wrong here — the right answer is to let the domain reject it.
      capturedAt: now,
    });

    const outcome = captureRecord({
      id: toRecordId(randomUUID()),
      title: request.title,
      body: request.body,
      provenance,
      capturedAt: now,
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.source.create({
        data: {
          id: source.id,
          kind: source.kind,
          label: source.label,
          occurredAt: source.occurredAt,
        },
      });

      await tx.record.create({
        data: {
          id: outcome.record.id,
          workspaceId,
          title: outcome.record.title,
          body: outcome.record.body,
          reviewState: outcome.record.reviewState,
          sourceId: source.id,
          capturedById: actor.id,
          capturedAt: outcome.record.createdAt,
        },
      });

      await this.appendAudit(tx, outcome, now, { workspaceId });
    });

    return this.get(workspaceId, outcome.record.id);
  }

  async review(
    workspaceId: string,
    id: string,
    action: ReviewAction,
    principal: Principal,
  ): Promise<RecordDetail> {
    const actor = await this.resolveActor(principal);
    const current = await this.loadDomainRecord(workspaceId, id);
    const now = new Date();

    const outcome = this.applyAction(current, action, actor, now);

    await this.prisma.$transaction(async (tx) => {
      await tx.record.update({
        where: { id: outcome.record.id, workspaceId },
        data: { reviewState: outcome.record.reviewState, body: outcome.record.body },
      });

      await this.appendAudit(tx, outcome, now);
    });

    this.logger.log(
      `Record ${id}: ${current.reviewState} → ${outcome.record.reviewState} ` +
        `by ${principal.subject} (${ACTION_LABELS[action.action]})`,
    );

    return this.get(workspaceId, id);
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private applyAction(
    record: InstitutionalRecord,
    action: ReviewAction,
    actor: Actor,
    at: Date,
  ): RecordOutcome {
    switch (action.action) {
      case 'submit':
        return submitForReview(record, actor, at);
      case 'confirm':
        return confirmRecord(record, actor, at);
      case 'correct':
        return correctRecord(record, actor, action.body, at);
      case 'reject':
        return rejectRecord(record, actor, action.reason, at);
      case 'reopen':
        return reopenRecord(record, actor, action.reason, at);
    }
  }

  private permittedActionsFor(state: ReviewState): string[] {
    const next = permittedTransitions(state);
    const actions: string[] = [];

    if (next.includes('in_review')) actions.push(state === 'draft' ? 'submit' : 'reopen');
    if (next.includes('confirmed')) actions.push('confirm');
    if (next.includes('corrected')) actions.push('correct');
    if (next.includes('rejected')) actions.push('reject');

    return actions;
  }

  private toDomainActor(row: { id: string; kind: string; displayName: string }): Actor {
    return createActor({
      id: toActorId(row.id),
      kind: row.kind as Actor['kind'],
      displayName: row.displayName,
    });
  }

  private async loadDomainRecord(workspaceId: string, id: string): Promise<InstitutionalRecord> {
    const row = await this.prisma.record.findFirst({
      where: { id, workspaceId },
      include: { source: true, capturedBy: true },
    });

    if (row === null) {
      throw new NotFoundException({
        error: { code: 'RECORD_NOT_FOUND', message: `No record with id '${id}'.` },
      });
    }

    const source = createSource({
      id: toSourceId(row.source.id),
      kind: row.source.kind as SourceKind,
      label: row.source.label,
      occurredAt: row.source.occurredAt,
    });

    return {
      id: toRecordId(row.id),
      title: row.title,
      body: row.body,
      reviewState: row.reviewState as ReviewState,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      provenance: createProvenance({
        source,
        capturedBy: this.toDomainActor(row.capturedBy),
        capturedAt: row.capturedAt,
        ...(row.consentGrantId !== null ? { consentGrantId: row.consentGrantId } : {}),
      }),
    };
  }

  /** Find or create the Actor row for a principal. */
  private async resolveActor(principal: Principal): Promise<Actor> {
    const existing = await this.prisma.actor.findFirst({
      where: { displayName: principal.displayName, kind: principal.kind },
    });

    if (existing !== null) {
      return this.toDomainActor(existing);
    }

    const created = await this.prisma.actor.create({
      data: {
        id: randomUUID(),
        kind: principal.kind,
        displayName: principal.displayName,
      },
    });

    return this.toDomainActor(created);
  }

  /**
   * Append one event to the record's hash chain.
   *
   * Reads the current tail inside the transaction, guarded by a
   * `pg_advisory_xact_lock` keyed on the record's id — without it, two
   * concurrent reviews of the same record can both read the same tail before
   * either commits and both chain onto it, forking the chain. `hash` staying
   * globally unique does not catch this: the fork is two rows agreeing on
   * `previousHash`, not two rows sharing a `hash`. See
   * `infrastructure/audit.helper.ts`'s identical fix for the reproduction and
   * for why the lock call is feature-detected (this service's own tests use
   * a hand-rolled, single-threaded fake transaction that has no
   * `$executeRaw`, and no concurrent callers to race).
   *
   * Orders the tail lookup by `sequence`, not `occurredAt`, for the same
   * reason: `occurredAt` is read from the caller's clock before the lock is
   * acquired, so tied timestamps under concurrency give `ORDER BY
   * occurredAt DESC` no reliable tiebreak. See `sequence`'s doc comment on
   * the `AuditEvent` model.
   */
  private async appendAudit(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    outcome: RecordOutcome,
    at: Date,
    extraMetadata: Record<string, string> = {},
  ): Promise<void> {
    if (typeof tx.$executeRaw === 'function') {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('record'), hashtext(${outcome.record.id}))`;
    }

    const tail = await tx.auditEvent.findFirst({
      where: { subjectType: 'record', subjectId: outcome.record.id },
      orderBy: { sequence: 'desc' },
      select: { hash: true },
    });

    const event = createAuditEvent(
      {
        id: toAuditEventId(randomUUID()),
        subjectType: 'record',
        subjectId: outcome.record.id,
        action: outcome.event.action,
        actor: outcome.event.actor,
        occurredAt: at,
        previousHash: tail?.hash ?? null,
        metadata: { ...outcome.event.metadata, ...extraMetadata },
      },
      sha256,
    );

    await tx.auditEvent.create({
      data: {
        id: event.id,
        subjectType: event.subjectType,
        subjectId: event.subjectId,
        action: event.action,
        actorId: event.actor.id,
        occurredAt: event.occurredAt,
        previousHash: event.previousHash,
        hash: event.hash,
        metadata: event.metadata,
      },
    });
  }
}
