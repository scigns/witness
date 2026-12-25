/**
 * Finding the history of items that have since been deleted.
 *
 * Deleting an item keeps its audit events, but takes away the row that said
 * where it was. The event recording the deletion still names what it was
 * deleted from, so the item is placed by what was recorded and never by a
 * guess. Its hash covers that too.
 *
 * A session can itself be erased when its retention period has ended. What was
 * in it left no such event, but its history names the erasure, which is the
 * program's.
 */

import { Prisma } from '@prisma/client';
import type { AuditAction, AuditSubjectType } from '@witness/domain';

import type { AuditSubjects, ExportTransaction, WorkspaceContent } from './workspace-content.js';

/**
 * Every action that records a deletion, and what its metadata calls the place
 * the item was deleted from.
 */
export const DELETIONS = {
  'resource.removed': ['workspaceId', 'sessionId', 'agendaItemId'],
  'co_design_session.erased': ['workspaceId'],
  'record.erased': ['workspaceId'],
  'evidence_link.removed': ['sessionId'],
  'outcome_support.removed': ['outcomeId'],
  'report_source.excluded': ['reportId'],
  'role_assignment.removed': ['workspaceId', 'organisationId'],
} as const satisfies Partial<Record<AuditAction, readonly string[]>>;

type Place = (typeof DELETIONS)[keyof typeof DELETIONS][number];
export type Places = Partial<Record<Place, readonly string[]>>;

/** Only what an export holds: a withheld report's history stays withheld. */
export function placesIn(workspaceId: string, sections: WorkspaceContent['sections']): Places {
  const ids = (...models: string[]) =>
    models.flatMap((model) => (sections[model] ?? []).map(({ id }) => id));
  return {
    workspaceId: [workspaceId],
    sessionId: ids('CoDesignSession'),
    outcomeId: ids('Decision', 'Commitment', 'ActionItem'),
    reportId: ids('Report'),
  };
}

/** Reads the audit table once, however many places there are. */
export async function deletedFrom(tx: ExportTransaction, places: Places): Promise<AuditSubjects[]> {
  const conditions = Object.entries(DELETIONS).flatMap(([action, names]) =>
    names.flatMap((name) => {
      const ids = places[name] ?? [];
      return ids.length === 0
        ? []
        : [Prisma.sql`(action = ${action} AND metadata->>${name} = ANY(${[...ids]}::text[]))`];
    }),
  );
  const workspaceIds = places.workspaceId ?? [];
  if (workspaceIds.length > 0) {
    const erasures = Prisma.sql`SELECT id FROM erasure WHERE workspace_id = ANY(${[...workspaceIds]}::uuid[])`;
    conditions.push(
      Prisma.sql`erasure_id IN (${erasures})`,
      Prisma.sql`(subject_type = 'erasure' AND subject_id IN (${erasures}))`,
    );
  }
  if (conditions.length === 0) return [];
  return tx.$queryRaw<{ type: AuditSubjectType; ids: string[] }[]>`
    SELECT subject_type AS type, array_agg(DISTINCT subject_id::text) AS ids
    FROM audit_event
    WHERE ${Prisma.join(conditions, ' OR ')}
    GROUP BY subject_type
    ORDER BY subject_type`;
}
