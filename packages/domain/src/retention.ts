/**
 * Retention — how long a workspace keeps what it holds.
 *
 * A period never deletes anything. It says what is due for a decision, which a
 * person then makes (founder's decision, 2026-12-25). A hold keeps one item
 * from being deleted at all, for as long as it stands.
 */

import { isHuman, type Actor } from './actor.js';
import type { PendingAuditEvent } from './audit.js';
import { HumanConfirmationRequired, InvariantViolation } from './errors.js';

export const RETENTION_MONTHS_MAX = 1200;
export const HOLD_REASON_MAX = 500;

/** What a period applies to. Everything gathered in a session is kept as long as the session. */
export const RETAINED_TYPES = ['co_design_session', 'record'] as const;
export type RetainedType = (typeof RETAINED_TYPES)[number];

/** `null` means that no period has been set, not that everything is due. */
export function changeRetentionPeriod(
  current: number | null,
  months: number | null,
  actor: Actor,
): PendingAuditEvent | null {
  if (!isHuman(actor)) throw new HumanConfirmationRequired(actor.kind);
  if (
    months !== null &&
    (!Number.isInteger(months) || months < 1 || months > RETENTION_MONTHS_MAX)
  ) {
    throw new InvariantViolation(
      `A retention period must be a whole number of months from 1 to ${RETENTION_MONTHS_MAX}.`,
      'INVALID_RETENTION_PERIOD',
    );
  }
  if (months === current) return null;
  return {
    action: 'workspace.retention_period_changed',
    actor,
    metadata: { fromMonths: String(current ?? 'none'), toMonths: String(months ?? 'none') },
  };
}

/** Whatever was closed or captured at or before this moment is due. */
export function retentionCutoff(now: Date, months: number): Date {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  // One month before 31 March is the last day of February, not 3 March.
  if (cutoff.getUTCDate() !== now.getUTCDate()) cutoff.setUTCDate(0);
  return cutoff;
}

/**
 * The reason stays on the item and out of the audit trail, which outlives it.
 */
export function placeRetentionHold(
  type: RetainedType,
  reason: string,
  actor: Actor,
): { readonly reason: string; readonly event: PendingAuditEvent } {
  if (!isHuman(actor)) throw new HumanConfirmationRequired(actor.kind);
  const trimmed = reason.trim();
  if (trimmed === '' || trimmed.length > HOLD_REASON_MAX) {
    throw new InvariantViolation(
      `A hold needs a reason of ${HOLD_REASON_MAX} characters or fewer.`,
      'HOLD_REASON_REQUIRED',
    );
  }
  return {
    reason: trimmed,
    event: { action: `${type}.retention_hold_placed`, actor, metadata: {} },
  };
}

export function releaseRetentionHold(type: RetainedType, actor: Actor): PendingAuditEvent {
  if (!isHuman(actor)) throw new HumanConfirmationRequired(actor.kind);
  return { action: `${type}.retention_hold_released`, actor, metadata: {} };
}

/**
 * What is left of an erased item: that it existed, which program it was in,
 * how much went with it, and who confirmed it. Never what it said.
 */
export function eraseRetainedItem(
  type: RetainedType,
  workspaceId: string,
  erased: Readonly<Record<string, number>>,
  actor: Actor,
): PendingAuditEvent {
  if (!isHuman(actor)) throw new HumanConfirmationRequired(actor.kind);
  const counts = Object.entries(erased).map(([kind, count]) => [kind, String(count)]);
  return {
    action: `${type}.erased`,
    actor,
    metadata: { ...Object.fromEntries(counts), workspaceId },
  };
}
