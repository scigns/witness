/**
 * Audit events — append-only and tamper-evident (roadmap 3.7).
 *
 * Each event carries the hash of the one before it. Altering or deleting an event
 * breaks every subsequent hash, so tampering is detectable by recomputation
 * rather than by trusting the storage layer. That property matters because the
 * threat model includes an operator with database access — the institution
 * itself, under pressure, is a plausible adversary for a system whose job is
 * remembering what was decided.
 *
 * This is tamper-*evident*, not tamper-*proof*. An attacker who rewrites the
 * entire chain from the point of alteration produces a valid chain. Defeating
 * that needs external anchoring (published checkpoints), which is Phase 7 work
 * and is not claimed here.
 *
 * The hash function is injected. The domain must not import node:crypto — that
 * would put an infrastructure dependency in the pure layer and break ADR-0003.
 */

import { InvariantViolation } from './errors.js';
import type { Actor } from './actor.js';
import type { AuditEventId } from './ids.js';

export const AUDIT_ACTIONS = [
  'record.captured',
  'record.submitted_for_review',
  'record.confirmed',
  'record.corrected',
  'record.rejected',
  'record.reopened',
  'organisation.created',
  'organisation.storage_threshold_crossed',
  'organisation.storage_reserved',
  'organisation.storage_reconciled',
  'organisation.storage_quota_updated',
  'organisation.provisioning_verified',
  'subscription.created',
  'subscription.change_requested',
  'subscription.entitlement_override_set',
  'invoice.issued',
  'payment.settled',
  'invoice.paid',
  'receipt.issued',
  // Agreement — the commercial term an organisation's paid access is
  // authorised under (Phase 5, Workstream 2.4).
  'agreement.created',
  'agreement.renewed',
  'agreement.terminated',
  'subscription.activated',
  'entitlement.overridden',
  'workspace.created',
  'workspace.details_updated',
  'workspace.status_changed',
  'workspace.data_exported',
  'workspace.retention_period_changed',
  'co_design_session.retention_hold_placed',
  'co_design_session.retention_hold_released',
  'record.retention_hold_placed',
  'record.retention_hold_released',
  'co_design_session.erased',
  'record.erased',
  'erasure.confirmed',
  'erasure.completed',
  'organisation.data_exported',
  'user.created',
  'user.invited',
  'user.invitation_notification_sent',
  'user.invitation_notification_failed',
  'organisation_membership.created',
  'organisation_membership.state_changed',
  'organisation_membership.reinvited',
  'organisation_membership.invitation_held',
  'organisation_membership.invitation_taken_over',
  'workspace_membership.created',
  'workspace_membership.state_changed',
  'workspace_membership.expiry_changed',
  'workspace_membership.became_external',
  'workspace_profile.updated',
  'role_assignment.created',
  'role_assignment.changed',
  'role_assignment.removed',
  // Workspace invitation — external-collaborator onboarding (ADR-0028).
  'workspace_invitation.created',
  'workspace_invitation.resent',
  'workspace_invitation.accepted',
  'workspace_invitation.declined',
  'workspace_invitation.revoked',
  'workspace_invitation.expired',
  'workspace_invitation.taken_over',
  'workspace_invitation.delivery_sent',
  'workspace_invitation.delivery_failed',
  'platform_role.granted',
  'platform_role.revoked',
  'platform_role.recovered',
  'user.activated',
  'user.profile_updated',
  'user.data_exported',
  'user.notification_address_changed',
  'identity_link.created',
  'identity_link.removed',
  'identity_link.marked_personal',
  'database.enrolled',
  'database.restored',
  'identity_provider.enrolled',
  'identity_provider.recovered',
  'identity_provider.released',
  'stored_files.recovered',
  // Taken away again after a restoration, because the security journal says so.
  'security_change.reapplied',
  'identity_link.address_withheld',
  'identity_link.independence_lost',
  'authentication.denied',
  'co_design_session.created',
  'co_design_session.updated',
  'co_design_session.facilitator_changed',
  'co_design_session.scheduled',
  'co_design_session.opened',
  'co_design_session.closed',
  'co_design_session.reopened',
  'co_design_session.archived',
  'session_participant.added',
  'session_participant.updated',
  'session_participant.linked_user_changed',
  'session_participant.identity_visibility_changed',
  'session_participant.invitation_status_changed',
  'session_participant.attendance_status_changed',
  'session_participant.notes_changed',
  'session_participant.withdrawn',
  'session_participant.restored',
  'session_participant.joined_via_link',
  'session_participant.capture_access_revoked',
  // Governed QR/link session joining (Phase 5, Workstream 1.6).
  'session_join_link.created',
  'session_join_link.revoked',
  'session_join_link.expired',
  'consent_template.created',
  'consent_template.version_created',
  'consent_template.activated',
  'consent_template.retired',
  'session_consent_configuration.created',
  'session_consent_configuration.updated',
  'participant_consent_record.captured',
  'participant_consent_record.superseded',
  'participant_consent_record.withdrawn',
  'evidence.captured',
  'evidence.quick_captured',
  'evidence.updated',
  'evidence.submitted',
  'evidence.withdrawn',
  'evidence.review_started',
  'evidence.needs_clarification',
  'evidence.validated',
  'evidence.rejected',
  'evidence.corrected',
  'evidence_link.created',
  'evidence_link.removed',
  'evidence_attachment.captured',
  'transcript.requested',
  'transcript.processing_started',
  'transcript.completed',
  'transcript.failed',
  'transcript.retried',
  'transcript.edited',
  'transcript.confirmed',
  'session_summary.requested',
  'session_summary.processing_started',
  'session_summary.completed',
  'session_summary.failed',
  'session_summary.retried',
  'session_summary.edited',
  'session_summary.confirmed',
  'review_assignment.assigned',
  'review_assignment.started',
  'review_assignment.completed',
  'review_assignment.cancelled',
  'review_assignment.reassigned',
  'clarification.requested',
  'clarification.responded',
  'clarification.withdrawn',
  'clarification.closed',
  'decision.proposed',
  'decision.updated',
  'decision.confirmed',
  'decision.superseded',
  'decision.reversed',
  'commitment.proposed',
  'commitment.updated',
  'commitment.activated',
  'commitment.fulfilled',
  'commitment.withdrawn',
  'commitment.superseded',
  'action_item.created',
  'action_item.updated',
  'action_item.started',
  'action_item.progress_recorded',
  'action_item.blocked',
  'action_item.unblocked',
  'action_item.completed',
  'action_item.cancelled',
  'outcome_support.evidence_linked',
  'outcome_support.synthesis_recorded',
  'outcome_support.removed',
  'report.created',
  'report.updated',
  'report.submitted',
  'report.changes_requested',
  'report.approved',
  'report.published',
  'report.exported',
  'report.revised',
  'report_source.included',
  'report_source.excluded',
  'agenda_item.created',
  'agenda_item.updated',
  'agenda_item.status_changed',
  'agenda_item.reordered',
  'resource.uploaded',
  'resource.removed',
  // Evidence knowledge graph (ADR-0011, ADR-0012, ADR-0026).
  'knowledge_domain.created',
  'knowledge_domain.policy_updated',
  'knowledge_entity.created',
  'knowledge_entity.sensitivity_unchanged',
  'knowledge_entity.sensitivity_changed',
  'knowledge_entity.declassified',
  'knowledge_entity.merged',
  'knowledge_entity.merge_reversed',
  'entity_alias.added',
  'knowledge_candidate.proposed',
  'knowledge_candidate.rejected',
  'knowledge_candidate.expired',
  'knowledge_candidate.confirmed',
  'knowledge_candidate.corrected',
  'knowledge_candidate.clarification_requested',
  'knowledge_candidate.clarification_responded',
  'knowledge_candidate.returned_for_community_validation',
  'knowledge_review.decided',
  'knowledge_assertion.confirmed',
  'knowledge_assertion.transitioned',
  'knowledge_assertion.published',
  'knowledge_assertion.retracted',
  'knowledge_assertion.quarantined',
  'knowledge_assertion.revalidated',
  'knowledge_assertion.perspective_tag_unchanged',
  'knowledge_assertion.perspective_tag_added',
  'knowledge_relationship.created',
  'knowledge_relationship.validity_ended',
  'knowledge_entity_attribute.set',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * What the audit event is about. The chain is scoped per (subjectType, subjectId)
 * pair — verifying "the audit trail for record X" and "the audit trail for
 * organisation Y" are two independent chains, not one global one, so that adding
 * a new subject type never requires renumbering or re-hashing an existing one.
 */
export const AUDIT_SUBJECT_TYPES = [
  'record',
  'organisation',
  'workspace',
  'user',
  'organisation_membership',
  'workspace_membership',
  'workspace_profile',
  'role_assignment',
  'workspace_invitation',
  'session_join_link',
  'database',
  'identity_link',
  'co_design_session',
  'session_participant',
  'consent_template',
  'session_consent_configuration',
  'participant_consent_record',
  'evidence',
  'evidence_link',
  'evidence_attachment',
  'transcript',
  'session_summary',
  'review_assignment',
  'clarification',
  'decision',
  'commitment',
  'action_item',
  'outcome_support',
  'report',
  'report_source',
  'agenda_item',
  'resource',
  'subscription',
  'invoice',
  'payment',
  'receipt',
  'agreement',
  'knowledge_domain',
  'knowledge_entity',
  'entity_alias',
  'entity_merge_log',
  'candidate_assertion',
  'knowledge_review_decision',
  'knowledge_assertion',
  'knowledge_relationship',
  'knowledge_entity_attribute',
  'knowledge_provenance_chain',
  'erasure',
] as const;
export type AuditSubjectType = (typeof AUDIT_SUBJECT_TYPES)[number];

export interface AuditEvent {
  readonly id: AuditEventId;
  readonly subjectType: AuditSubjectType;
  /**
   * The branded ID of the subject, widened to `string`. A single field cannot be
   * typed as `RecordId | OrganisationId | ...` and still let this module stay
   * ignorant of every subject type that will ever exist — the branding is
   * re-applied by the caller, which already knows which subject type it has.
   */
  readonly subjectId: string;
  readonly action: AuditAction;
  readonly actor: Actor;
  readonly occurredAt: Date;
  /** Hash of the preceding event; `null` only for the first event in the chain. */
  readonly previousHash: string | null;
  /** Hash over this event's content and `previousHash`. */
  readonly hash: string;
  /**
   * Non-sensitive context, e.g. `{ from: 'in_review', to: 'confirmed' }`.
   *
   * Never put record content here. The audit log answers "who did what, when",
   * not "what did it say" — and it is retained under a different policy from the
   * content, so content leaked into it would outlive its own retention rule.
   */
  readonly metadata: Readonly<Record<string, string>>;
}

/** Injected hash function. Implemented by an adapter (node:crypto in practice). */
export type HashFunction = (input: string) => string;

/**
 * What the domain decided happened. The application layer turns this into a
 * persisted, hash-chained audit event (ADR-0003) — the domain itself never
 * touches an identifier, a clock or a hash function.
 */
export interface PendingAuditEvent {
  readonly action: AuditAction;
  readonly actor: Actor;
  readonly metadata: Readonly<Record<string, string>>;
}

/** Canonical serialisation — field order is fixed so hashes are reproducible. */
export function canonicalise(event: {
  id: AuditEventId;
  subjectType: AuditSubjectType;
  subjectId: string;
  action: AuditAction;
  actorId: string;
  occurredAt: Date;
  previousHash: string | null;
  metadata: Record<string, string>;
}): string {
  const orderedMetadata = Object.keys(event.metadata)
    .sort()
    .map((key) => `${key}=${event.metadata[key] ?? ''}`)
    .join(',');

  return [
    event.id,
    event.subjectType,
    event.subjectId,
    event.action,
    event.actorId,
    event.occurredAt.toISOString(),
    event.previousHash ?? '',
    orderedMetadata,
  ].join('|');
}

export function createAuditEvent(
  input: {
    id: AuditEventId;
    subjectType: AuditSubjectType;
    subjectId: string;
    action: AuditAction;
    actor: Actor;
    occurredAt: Date;
    previousHash: string | null;
    metadata?: Record<string, string>;
  },
  hash: HashFunction,
): AuditEvent {
  if (Number.isNaN(input.occurredAt.getTime())) {
    throw new InvariantViolation('Audit event occurredAt is not a valid date.', 'INVALID_DATE');
  }

  const metadata = input.metadata ?? {};

  const computed = hash(
    canonicalise({
      id: input.id,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      action: input.action,
      actorId: input.actor.id,
      occurredAt: input.occurredAt,
      previousHash: input.previousHash,
      metadata,
    }),
  );

  return {
    id: input.id,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    action: input.action,
    actor: input.actor,
    occurredAt: input.occurredAt,
    previousHash: input.previousHash,
    hash: computed,
    metadata: Object.freeze({ ...metadata }),
  };
}

export interface ChainVerification {
  readonly valid: boolean;
  /** Index of the first event that fails verification, or `null` when valid. */
  readonly brokenAt: number | null;
  readonly reason: string | null;
}

/**
 * Recompute the chain and report the first break.
 *
 * Returns a result rather than throwing: a broken chain is a finding to be
 * reported and investigated, not an exception to be caught and swallowed.
 */
export function verifyChain(events: readonly AuditEvent[], hash: HashFunction): ChainVerification {
  let expectedPrevious: string | null = null;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;

    if (event.previousHash !== expectedPrevious) {
      return {
        valid: false,
        brokenAt: index,
        reason:
          `Event ${index} expected previousHash '${expectedPrevious ?? 'null'}' ` +
          `but carries '${event.previousHash ?? 'null'}'. An event was inserted, removed or reordered.`,
      };
    }

    const recomputed = hash(
      canonicalise({
        id: event.id,
        subjectType: event.subjectType,
        subjectId: event.subjectId,
        action: event.action,
        actorId: event.actor.id,
        occurredAt: event.occurredAt,
        previousHash: event.previousHash,
        metadata: { ...event.metadata },
      }),
    );

    if (recomputed !== event.hash) {
      return {
        valid: false,
        brokenAt: index,
        reason: `Event ${index} hash does not match its content. The event was altered after it was written.`,
      };
    }

    expectedPrevious = event.hash;
  }

  return { valid: true, brokenAt: null, reason: null };
}
