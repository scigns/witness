/**
 * Everything one workspace holds, for an export of it.
 *
 * Every query is bound to a single workspace, and the caller decides who may
 * ask. An export leaves Witness, so it follows the rule the participant export
 * already does: the detail a reader without special permission would see,
 * whoever is asking. What participants have agreed to is applied to all of it
 * by `export-consent.ts`. Credentials and storage locations are never included.
 */

import type { Prisma } from '@prisma/client';
import { AUDIT_SUBJECT_TYPES, type AuditSubjectType } from '@witness/domain';

import { withholdByConsent, type Withheld } from './export-consent.js';
import { fieldsOf } from './model-fields.js';

export type ExportTransaction = Prisma.TransactionClient;

export interface WorkspaceScope {
  readonly workspaceId: string;
  readonly organisationId: string;
  /**
   * The copy goes to an institution, not to the one person who made it, so
   * confidential knowledge is left out as well as restricted.
   */
  readonly institutional?: boolean;
}

/** An uploaded file, to be read when its turn comes rather than all at once. */
export interface ExportFile {
  readonly kind: 'evidence-attachment' | 'resource';
  readonly id: string;
  readonly filename: string;
}

export type Row = { readonly id: string } & Record<string, unknown>;
/** Rows by Prisma model. */
export type Sections = Record<string, Row[]>;
type Load = (tx: ExportTransaction, workspaceId: string) => Promise<Row[]>;

/**
 * By Prisma model, so that `workspace-content.test.ts` can fail when a model
 * is added and nobody has decided whether it belongs in an export. Models
 * nested in another's rows are named in `NESTED`.
 */
export const WORKSPACE_SECTIONS: Readonly<Record<string, Load>> = {
  Workspace: (tx, id) => tx.workspace.findMany({ where: { id } }),
  Record: (tx, workspaceId) =>
    tx.record.findMany({ where: { workspaceId }, include: { source: true } }),
  // An organisation's own templates too, where a session here relies on one.
  ConsentTemplate: (tx, workspaceId) =>
    tx.consentTemplate.findMany({
      where: { OR: [{ workspaceId }, { sessionConsentConfigurations: { some: { workspaceId } } }] },
    }),
  CoDesignSession: (tx, workspaceId) => tx.coDesignSession.findMany({ where: { workspaceId } }),
  SessionConsentConfiguration: (tx, workspaceId) =>
    tx.sessionConsentConfiguration.findMany({ where: { workspaceId } }),
  SessionParticipant: (tx, workspaceId) =>
    tx.sessionParticipant.findMany({ where: { workspaceId } }),
  ParticipantConsentRecord: async (tx, workspaceId) =>
    (await tx.participantConsentRecord.findMany({ where: { workspaceId } })).map(
      ({
        categoryDecisions: _decisions,
        withdrawalReason: _reason,
        acknowledgementReference: _acknowledgement,
        language: _language,
        ...row
      }) => row,
    ),
  Evidence: (tx, workspaceId) =>
    tx.evidence.findMany({
      where: { workspaceId },
      include: {
        transcript: true,
        attachment: {
          select: {
            id: true,
            kind: true,
            originalFilename: true,
            contentType: true,
            sizeBytes: true,
            checksumSha256: true,
            createdAt: true,
          },
        },
      },
    }),
  EvidenceLink: (tx, workspaceId) => tx.evidenceLink.findMany({ where: { workspaceId } }),
  ReviewAssignment: (tx, workspaceId) => tx.reviewAssignment.findMany({ where: { workspaceId } }),
  Clarification: (tx, workspaceId) => tx.clarification.findMany({ where: { workspaceId } }),
  SessionSummary: (tx, workspaceId) =>
    tx.sessionSummary.findMany({ where: { session: { workspaceId } } }),
  Decision: (tx, workspaceId) => tx.decision.findMany({ where: { workspaceId } }),
  Commitment: (tx, workspaceId) => tx.commitment.findMany({ where: { workspaceId } }),
  ActionItem: (tx, workspaceId) => tx.actionItem.findMany({ where: { workspaceId } }),
  OutcomeSupport: (tx, workspaceId) => tx.outcomeSupport.findMany({ where: { workspaceId } }),
  Report: (tx, workspaceId) =>
    tx.report.findMany({ where: { workspaceId }, include: { sources: true } }),
  AgendaItem: (tx, workspaceId) => tx.agendaItem.findMany({ where: { workspaceId } }),
  Resource: (tx, workspaceId) =>
    tx.resource.findMany({
      where: { workspaceId },
      select: {
        id: true,
        sessionId: true,
        agendaItemId: true,
        title: true,
        description: true,
        resourceType: true,
        originalFilename: true,
        contentType: true,
        sizeBytes: true,
        externalUrl: true,
        uploadedById: true,
        createdAt: true,
      },
    }),
  KnowledgeDomain: (tx, workspaceId) => tx.knowledgeDomain.findMany({ where: { workspaceId } }),
  KnowledgeEntity: (tx, workspaceId) =>
    tx.knowledgeEntity.findMany({
      where: { workspaceId },
      include: { aliases: true, attributes: true },
    }),
  KnowledgeEntityMergeLog: (tx, workspaceId) =>
    tx.knowledgeEntityMergeLog.findMany({ where: { workspaceId } }),
  KnowledgeCandidateAssertion: (tx, workspaceId) =>
    tx.knowledgeCandidateAssertion.findMany({
      where: { workspaceId },
      include: { reviewDecisions: true },
    }),
  KnowledgeAssertion: (tx, workspaceId) =>
    tx.knowledgeAssertion.findMany({ where: { workspaceId }, include: { provenanceChain: true } }),
  KnowledgeRelationship: (tx, workspaceId) =>
    tx.knowledgeRelationship.findMany({ where: { workspaceId } }),
};

/** Models that travel inside another model's rows, or as files. */
export const NESTED: readonly string[] = [
  'Source',
  'Transcript',
  'EvidenceAttachment',
  'ReportSource',
  'EntityAlias',
  'KnowledgeEntityAttribute',
  'KnowledgeReviewDecision',
  'KnowledgeProvenanceChain',
];

export interface WorkspaceContent {
  readonly sections: Readonly<Record<string, readonly Row[]>>;
  readonly files: readonly ExportFile[];
  readonly withheld: Withheld;
}

export async function collectWorkspace(
  tx: ExportTransaction,
  { workspaceId, institutional = false }: WorkspaceScope,
): Promise<WorkspaceContent> {
  const sections: Sections = {};
  for (const [model, load] of Object.entries(WORKSPACE_SECTIONS)) {
    sections[model] = await load(tx, workspaceId);
  }
  const withheld = await withholdByConsent(
    tx,
    sections,
    institutional ? ['confidential', 'restricted'] : ['restricted'],
  );

  const files: ExportFile[] = [];
  for (const row of sections['Evidence'] ?? []) {
    const attachment = row['attachment'] as { id: string; originalFilename: string } | null;
    if (attachment !== null) {
      files.push({
        kind: 'evidence-attachment',
        id: attachment.id,
        filename: attachment.originalFilename,
      });
    }
  }
  for (const row of sections['Resource'] ?? []) {
    if (row['resourceType'] !== 'file') continue;
    files.push({
      kind: 'resource',
      id: row.id,
      filename: (row['originalFilename'] as string | null) ?? 'file',
    });
  }
  return { sections, files, withheld };
}

export interface AuditSubjects {
  readonly type: AuditSubjectType;
  readonly ids: readonly string[];
}

/** Which audit events and actors belong to some exported rows. */
export interface Referenced {
  readonly subjects: readonly AuditSubjects[];
  readonly actorIds: readonly string[];
}

/**
 * Read from the rows by the schema: an item's own id, and the columns that
 * refer to an actor. An id that merely appears in text or JSON is not one.
 */
export function referencedBy(sections: WorkspaceContent['sections']): Referenced {
  const subjects = new Map<AuditSubjectType, Set<string>>();
  const actorIds = new Set<string>();
  eachRow(sections, (model, row, actorColumns) => {
    const type = auditSubjectOf(model);
    if (type !== null) subjects.set(type, (subjects.get(type) ?? new Set()).add(row.id));
    for (const column of actorColumns) {
      const id = row[column];
      if (typeof id === 'string') actorIds.add(id);
    }
  });
  return {
    subjects: [...subjects].map(([type, ids]) => ({ type, ids: [...ids] })),
    actorIds: [...actorIds],
  };
}

/**
 * Clears actors from the rows: the same id twice says the same person did both.
 * Returns the ones still shown somewhere.
 */
export function hideActors(
  sections: WorkspaceContent['sections'],
  isHidden: (actorId: string, about: AuditSubjectType | undefined) => boolean,
): ReadonlySet<string> {
  const shown = new Set<string>();
  eachRow(sections, (model, row, actorColumns) => {
    const about = auditSubjectOf(model) ?? undefined;
    for (const column of actorColumns) {
      const id = row[column];
      if (typeof id !== 'string') continue;
      if (isHidden(id, about)) (row as Record<string, unknown>)[column] = null;
      else shown.add(id);
    }
  });
  return shown;
}

function eachRow(
  sections: WorkspaceContent['sections'],
  use: (model: string, row: Row, actorColumns: readonly string[]) => void,
): void {
  const visit = (model: string, row: Row): void => {
    const relations = fieldsOf(model).filter((field) => field.kind === 'object');
    const toActors = relations.filter((field) => field.type === 'Actor');
    use(
      model,
      row,
      toActors.flatMap((field) => field.relationFromFields ?? []),
    );
    for (const { name, type } of relations) {
      for (const child of [row[name] ?? []].flat()) visit(type, child as Row);
    }
  };
  for (const [model, rows] of Object.entries(sections)) {
    for (const row of rows) visit(model, row);
  }
}

const RENAMED: Readonly<Record<string, AuditSubjectType>> = {
  KnowledgeCandidateAssertion: 'candidate_assertion',
  KnowledgeEntityMergeLog: 'entity_merge_log',
};

/** What the audit trail calls a model, or `null` if it has no history of its own. */
export function auditSubjectOf(model: string): AuditSubjectType | null {
  const name = model.replace(/(?<=[a-z])(?=[A-Z])/gu, '_').toLowerCase();
  return RENAMED[model] ?? AUDIT_SUBJECT_TYPES.find((type) => type === name) ?? null;
}

/**
 * Whether an actor is a participant acting for themselves. The same actor
 * captures their evidence and records their consent, so its id would join
 * anonymous evidence to the person it came from.
 */
export function isParticipantActor(subject: string | null): boolean {
  return /^(?:participant_capture|session_join):/u.test(subject ?? '');
}
