/**
 * What participants' current consent lets an export hold.
 *
 * The permission basis is the workspace's own continued use of what it took
 * down: `internal_use`. An export is not a report or a publication, so
 * `external_reporting` and `publication` are neither needed nor implied, and
 * holding a copy permits neither. Every answer comes from
 * `ConsentPolicyService`, which refuses whatever it cannot establish, and each
 * further use needs the consent it needed when it was made.
 */

import type { EvidenceAttributionMode, PerspectiveTag, SensitivityClass } from '@witness/domain';

import { ConsentPolicyService } from '../consent/consent-policy.service.js';
import type { PrismaService } from '../infrastructure/prisma.service.js';
import { batches } from './batches.js';
import { fieldsOf } from './model-fields.js';
import type { ExportTransaction, Row, Sections } from './workspace-content.js';

interface Permission {
  /** Without this, nothing of theirs is exported, nor who they are. */
  readonly use: boolean;
  readonly attribute: boolean;
  readonly audio: boolean;
  readonly upload: boolean;
  readonly transcript: boolean;
  readonly ai: boolean;
  readonly knowledge: boolean;
}

/** Drawn from what participants said, and so needing their consent to that use. */
const KNOWLEDGE = [
  'KnowledgeEntity',
  'KnowledgeEntityMergeLog',
  'KnowledgeCandidateAssertion',
  'KnowledgeAssertion',
  'KnowledgeRelationship',
] as const;

type Count = (model: string) => void;

export interface Withheld {
  /** How many of each kind were left out. */
  readonly counts: Readonly<Record<string, number>>;
  /** Never exported: used only to leave out whatever else mentions them. */
  readonly ids: ReadonlySet<string>;
}

/** Edits `sections` in place. `sensitivities` are the ones left out. */
export async function withholdByConsent(
  tx: ExportTransaction,
  sections: Sections,
  sensitivities: readonly SensitivityClass[] = ['restricted'],
): Promise<Withheld> {
  const counts: Record<string, number> = {};
  const count: Count = (kind) => {
    counts[kind] = (counts[kind] ?? 0) + 1;
  };

  const participants = sections['SessionParticipant'] ?? [];
  const permissions = await permissionsOf(tx, participants);

  const ids = new Set<string>();
  const notForAi = new Set<string>();
  const notForKnowledge = new Set<string>();
  const lostParticipant = await withLostParticipant(tx, sections['Evidence'] ?? []);
  sections['Evidence'] = (sections['Evidence'] ?? []).map((row) => {
    const { sourceParticipantId, consentBasis: _basis, withdrawalReason: _reason, ...kept } = row;
    // Withdrawn on its own, whatever its participant still agrees to.
    if (row['withdrawnAt'] !== null || lostParticipant.has(row.id)) {
      ids.add(row.id);
      return kept as Row;
    }
    if (typeof sourceParticipantId !== 'string') return kept as Row;

    const may = permissions.get(sourceParticipantId);
    if (may?.use !== true) {
      ids.add(row.id);
      return kept as Row;
    }
    if (!may.ai) notForAi.add(row.id);
    if (!may.knowledge) notForKnowledge.add(row.id);

    const evidence: Row = { ...kept, id: row.id };
    const attachment = row['attachment'] as { id: string; kind: string } | null;
    if (attachment !== null && !(attachment.kind === 'audio' ? may.audio : may.upload)) {
      evidence['attachment'] = null;
      ids.add(attachment.id);
      count('EvidenceAttachment');
    }
    const transcript = row['transcript'] as { id: string } | null;
    // What was said in a recording is not exported without the recording.
    if (transcript !== null && (!may.transcript || evidence['attachment'] === null)) {
      evidence['transcript'] = null;
      ids.add(transcript.id);
      count('Transcript');
    }
    // Witness says who gave evidence only where they agreed to be named for it.
    if (
      may.attribute &&
      row['attributionMode'] === 'attributed' &&
      row['identityVisibility'] !== 'facilitators_only'
    ) {
      evidence['sourceParticipantId'] = sourceParticipantId;
    }
    return evidence;
  });

  for (const id of withheldKnowledge(sections, sensitivities, count)) ids.add(id);
  // Some of the evidence was erased, and no reviewer has confirmed it since. A
  // proposal may never have become an assertion, and says the same.
  for (const row of sections['KnowledgeCandidateAssertion'] ?? []) {
    if ((row['evidenceErasedAt'] ?? null) !== null) ids.add(row.id);
  }
  for (const row of sections['KnowledgeAssertion'] ?? []) {
    if ((row['quarantinedAt'] ?? null) === null) continue;
    ids.add(row.id);
    if (typeof row['candidateId'] === 'string') ids.add(row['candidateId']);
  }
  for (const row of sections['KnowledgeCandidateAssertion'] ?? []) {
    if (row['extractionMethod'] === 'ai_model' && refersTo(row, notForAi)) ids.add(row.id);
  }
  const without = (models: readonly string[], evidenceIds: ReadonlySet<string>) => {
    const found = new Set(evidenceIds);
    leaveOut(sections, models, found, count);
    for (const id of found) if (!evidenceIds.has(id)) ids.add(id);
  };
  without(['SessionSummary'], notForAi);
  without(KNOWLEDGE, notForKnowledge);
  leaveOut(sections, Object.keys(sections), ids, count);

  sections['SessionParticipant'] = participants.map((row) =>
    withheldParticipant(row, permissions.get(row.id)?.use === true),
  );
  return { counts, ids };
}

/** Set by a community, or by whoever curated it: no role lifts either in an export. */
function isRestricted(row: Row, sensitivities: readonly SensitivityClass[]): boolean {
  const tags = (row['perspectiveTags'] ?? []) as readonly PerspectiveTag[];
  return (
    (row['communityRestrictionId'] ?? null) !== null ||
    sensitivities.includes(row['sensitivityClass'] as SensitivityClass) ||
    tags.includes('community_restricted')
  );
}

/**
 * Restricted knowledge, everything that states it, and the evidence it was
 * drawn from, which says the same in other words.
 */
function withheldKnowledge(
  sections: Sections,
  sensitivities: readonly SensitivityClass[],
  count: Count,
): Set<string> {
  const rows = (model: string) => sections[model] ?? [];
  const ids = new Set<string>();
  for (const row of rows('KnowledgeEntity').filter((entity) =>
    isRestricted(entity, sensitivities),
  )) {
    ids.add(row.id);
    for (const attribute of (row['attributes'] ?? []) as Row[]) {
      ids.add(attribute['assertionId'] as string);
    }
  }
  for (const row of rows('KnowledgeRelationship')) {
    if (refersTo(row, ids)) ids.add(row['assertionId'] as string);
  }
  for (const row of rows('KnowledgeAssertion')) {
    if (!isRestricted(row, sensitivities) && !refersTo(row, ids)) continue;
    ids.add(row.id);
    if (typeof row['candidateId'] === 'string') ids.add(row['candidateId']);
  }
  if (ids.size === 0) return ids;

  const entities = rows('KnowledgeEntity');
  const sources = [
    ...rows('KnowledgeCandidateAssertion').map((row) => ({ id: row.id, from: row })),
    ...rows('KnowledgeAssertion').map((row) => ({
      id: row.id,
      from: row['provenanceChain'] as Row,
    })),
  ];
  leaveOut(sections, KNOWLEDGE, ids, count);
  for (const { id, from } of sources) {
    if (!ids.has(id)) continue;
    for (const evidenceId of from['sourceEvidenceIds'] as string[]) ids.add(evidenceId);
  }
  // An alias is what someone called it, in the words of the evidence it came from.
  for (const entity of entities.filter(({ id }) => ids.has(id))) {
    for (const { sourceEvidenceId } of (entity['aliases'] ?? []) as Row[]) {
      if (typeof sourceEvidenceId === 'string') ids.add(sourceEvidenceId);
    }
  }
  return ids;
}

/** Evidence of these kinds has no participant whose consent could be asked. */
const NEVER_A_PARTICIPANTS: ReadonlySet<unknown> = new Set<EvidenceAttributionMode>([
  'facilitator_observation',
  'institutional_source',
  'unattributed',
]);

/**
 * Evidence that came from a participant and no longer says which. Nobody's
 * consent can be checked, and that must not read as nobody's being needed. A
 * correction can turn it into evidence of a kind that never had one, so its
 * own history is asked as well.
 */
async function withLostParticipant(
  tx: ExportTransaction,
  evidence: readonly Row[],
): Promise<Set<string>> {
  const unlinked = evidence.filter((row) => row['sourceParticipantId'] === null);
  const lost = new Set(
    unlinked.filter((row) => !NEVER_A_PARTICIPANTS.has(row['attributionMode'])).map(({ id }) => id),
  );
  for (const some of batches(unlinked.map(({ id }) => id))) {
    const events = await tx.auditEvent.findMany({
      where: { subjectType: 'evidence', subjectId: { in: some } },
      select: { subjectId: true, metadata: true },
    });
    for (const { subjectId, metadata } of events) {
      const { sourceParticipantId = '', changedFields = '' } = metadata as Record<string, string>;
      // A correction records that the participant changed, not from whom.
      const changed = changedFields.split(',').includes('sourceParticipantId');
      if (sourceParticipantId !== '' || changed) lost.add(subjectId);
    }
  }
  return lost;
}

async function permissionsOf(
  tx: ExportTransaction,
  participants: readonly Row[],
): Promise<Map<string, Permission>> {
  // Asked through the export's own snapshot, so that consent and content are
  // of one moment.
  const consent = new ConsentPolicyService(tx as unknown as PrismaService);
  const now = new Date();
  const permissions = new Map<string, Permission>();
  for (const row of participants) {
    const about = [row['sessionId'] as string, row.id, now] as const;
    const { allowed } = await consent.mayUseInternally(...about);
    const use = row['withdrawnAt'] === null && allowed;
    permissions.set(row.id, {
      use,
      attribute:
        use &&
        row['identityVisibility'] !== 'facilitators_only' &&
        (await consent.mayAttributeQuotation(...about)).allowed,
      audio: use && (await consent.mayRecordAudio(...about)).allowed,
      upload: use && (await consent.maySubmitEvidence(...about)).allowed,
      transcript: use && (await consent.mayTranscribe(...about)).allowed,
      ai: use && (await consent.mayProcessWithAi(...about)).allowed,
      knowledge: use && (await consent.mayIncludeInKnowledgeGraph(...about)).allowed,
    });
  }
  return permissions;
}

/**
 * Notes are the facilitators' own. An account is shown only for someone named
 * to everyone: for anyone else it says who they are.
 */
function withheldParticipant(
  { facilitatorNotes: _notes, linkedUserId, ...row }: Row,
  mayUse: boolean,
): Row {
  if (mayUse && row['identityVisibility'] !== 'facilitators_only') {
    return (row['identityMode'] === 'named' ? { ...row, linkedUserId } : row) as Row;
  }
  return {
    ...(row as Row),
    displayName: 'Restricted participant',
    preferredName: null,
    pronouns: null,
    affiliation: null,
    languagePreference: null,
    accessibilityRequirements: null,
  };
}

/**
 * Removes every item that mentions one of `ids`, and then whatever mentions
 * those: a summary or an assertion can repeat what the evidence said.
 */
function leaveOut(
  sections: Sections,
  models: readonly string[],
  ids: Set<string>,
  count: Count,
): void {
  if (ids.size === 0) return;
  for (let before = -1; before !== ids.size;) {
    before = ids.size;
    for (const model of models) {
      const rows = sections[model] ?? [];
      sections[model] = keep(model, rows, ids, count);
    }
  }
}

/** A report is written from its sources, so it goes with any one of them. */
const WRITTEN_FROM: ReadonlySet<string> = new Set(['ReportSource']);

/** An entry in any other nested list goes alone. Any other mention takes the item. */
function keep(model: string, rows: readonly Row[], ids: Set<string>, count: Count): Row[] {
  const nested = fieldsOf(model).filter((field) => field.kind === 'object');
  const childrenOf = (row: Row, name: string) =>
    [row[name] ?? []].flat().filter((child) => isObject(child)) as Row[];

  const lists = nested.filter((field) => field.isList && !WRITTEN_FROM.has(field.type));

  const kept: Row[] = [];
  for (const row of rows) {
    const own = { ...row };
    for (const { name } of lists) delete (own as Record<string, unknown>)[name];
    if (refersTo(own, ids)) {
      ids.add(row.id);
      count(model);
      for (const { name, type } of nested) {
        for (const child of childrenOf(row, name)) {
          ids.add(child.id);
          count(type);
        }
      }
      continue;
    }
    const copy: Row = { ...row };
    for (const { name, type } of lists) {
      if (copy[name] !== undefined) copy[name] = keep(type, childrenOf(row, name), ids, count);
    }
    kept.push(copy);
  }
  return kept;
}

/** Whether a value is, or anywhere within it has, one of these ids. */
function refersTo(value: unknown, ids: ReadonlySet<string>): boolean {
  if (ids.size === 0) return false;
  if (typeof value === 'string') return ids.has(value);
  if (Array.isArray(value)) return value.some((item) => refersTo(item, ids));
  return isObject(value) && Object.values(value).some((child) => refersTo(child, ids));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}
