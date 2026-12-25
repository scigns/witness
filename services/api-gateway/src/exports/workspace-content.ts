/**
 * Everything one workspace holds, for an export of it.
 *
 * Every query is bound to a single workspace, and the caller decides who may
 * ask. An export leaves Witness, so it follows the rule the participant export
 * already does: the detail a reader without special permission would see,
 * whoever is asking. Credentials and storage locations are never included.
 */

import type { Prisma } from '@prisma/client';
import type { AuditAction } from '@witness/domain';

export type ExportTransaction = Prisma.TransactionClient;

export interface WorkspaceScope {
  readonly workspaceId: string;
  readonly organisationId: string;
}

/** An uploaded file, to be read when its turn comes rather than all at once. */
export interface ExportFile {
  readonly kind: 'evidence-attachment' | 'resource';
  readonly id: string;
  readonly filename: string;
}

type Row = { readonly id: string } & Record<string, unknown>;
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
  ConsentTemplate: (tx, workspaceId) => tx.consentTemplate.findMany({ where: { workspaceId } }),
  CoDesignSession: (tx, workspaceId) => tx.coDesignSession.findMany({ where: { workspaceId } }),
  SessionConsentConfiguration: (tx, workspaceId) =>
    tx.sessionConsentConfiguration.findMany({ where: { workspaceId } }),
  SessionParticipant: async (tx, workspaceId) =>
    (await tx.sessionParticipant.findMany({ where: { workspaceId } })).map(withheldParticipant),
  ParticipantConsentRecord: async (tx, workspaceId) =>
    (await tx.participantConsentRecord.findMany({ where: { workspaceId } })).map(
      ({ categoryDecisions: _decisions, withdrawalReason: _reason, ...row }) => row,
    ),
  Evidence: async (tx, workspaceId) =>
    (
      await tx.evidence.findMany({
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
      })
    ).map(withheldEvidence),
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
}

export async function collectWorkspace(
  tx: ExportTransaction,
  { workspaceId }: WorkspaceScope,
): Promise<WorkspaceContent> {
  const sections: Record<string, Row[]> = {};
  for (const [model, load] of Object.entries(WORKSPACE_SECTIONS)) {
    sections[model] = await load(tx, workspaceId);
  }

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
  return { sections, files };
}

/** Every `id` in some exported rows, nested ones included: what an audit event can be about. */
export function idsIn(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) idsIn(item, found);
  else if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'id' && typeof child === 'string') found.add(child);
      else if (typeof child === 'object') idsIn(child, found);
    }
  }
  return found;
}

/** Only evidence a participant agreed to have attributed says which participant it came from. */
function withheldEvidence<
  T extends Row & { attributionMode: string; sourceParticipantId: string | null },
>({
  sourceParticipantId,
  consentBasis: _basis,
  withdrawalReason: _reason,
  ...row
}: T & Record<string, unknown>): Row {
  const source = row['attributionMode'] === 'attributed' ? { sourceParticipantId } : {};
  return { ...row, ...source } as Row;
}

/**
 * An audit event's detail without what its item withholds. The history of a
 * piece of evidence names its participant however it is attributed.
 */
export function exportedMetadata(event: { action: string; metadata: unknown }): unknown {
  // The one event that says which account a participant is.
  if (event.action === 'session_participant.linked_user_changed') return {};
  const {
    sourceParticipantId: _participant,
    consentBasis: _basis,
    ...metadata
  } = (event.metadata ?? {}) as Record<string, unknown>;
  if (WITHDRAWALS.has(event.action)) delete metadata['reason'];
  return metadata;
}

const WITHDRAWALS: ReadonlySet<string> = new Set<AuditAction>([
  'evidence.withdrawn',
  'session_participant.withdrawn',
  'participant_consent_record.withdrawn',
]);

/**
 * Whether an actor is a participant acting for themselves. The same actor
 * captures their evidence and records their consent, so its id would join
 * anonymous evidence to the person it came from.
 */
export function isParticipantActor(subject: string | null): boolean {
  return /^(?:participant_capture|session_join):/u.test(subject ?? '');
}

/** Notes are the facilitators' own; the rest is what "facilitators only" withholds. */
function withheldParticipant<
  T extends Row & { identityVisibility: string; identityMode: string; displayName: string },
>({ facilitatorNotes: _notes, linkedUserId, ...row }: T & Record<string, unknown>): Row {
  const linked = row['identityMode'] === 'named' ? { linkedUserId } : {};
  if (row['identityVisibility'] !== 'facilitators_only') return { ...row, ...linked } as Row;
  return {
    ...row,
    ...linked,
    displayName: 'Restricted participant',
    preferredName: null,
    pronouns: null,
    affiliation: null,
    languagePreference: null,
    accessibilityRequirements: null,
  } as unknown as Row;
}
