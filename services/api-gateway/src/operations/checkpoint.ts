/**
 * What somebody outside production vouches for: that the archive was whole up
 * to a certain segment, and when.
 *
 * A recovery needs one for the very last segment there is. Nobody's memory of
 * when the service stopped comes into it. The store's own clock says when that
 * segment arrived and when the checkpoint did, and every segment says how long
 * the service that sent it goes on without sending another. With more time than
 * that in between and nothing sent, that service has answered nobody since. So
 * whatever it told anybody is in the archive, and nothing after it is missing.
 *
 * That is worth nothing if somebody could have removed a segment first. So none
 * is signed for an archive that falls short in any way, and a recovery looks for
 * itself as well: that the archive is protected now, and that every segment it
 * goes by was locked when the checkpoint was made.
 *
 * The key is not one the service has, and the service cannot write where these
 * are kept (docs/operations/DATABASE_RELEASE_GATES.md).
 */

import { z } from 'zod';

import type { SecurityArchiveConfig } from '@witness/config';

import type {
  ArchivedItem,
  ArchiveReader,
  ArchiveWriter,
} from '../security-journal/archive.port.js';
import { EvidenceRefusedError, openSigned, signed } from '../security-journal/segment.js';
import { changeIn, readEvidence, requireComplete, type Evidence } from './evidence.js';

/** Stores keep whole seconds, and a closing service may be a moment late. */
const MARGIN_MS = 10_000;
const DAY_MS = 24 * 60 * 60_000;

const checkpointSchema = z
  .object({
    version: z.literal(1),
    environment: z.string(),
    segment: z.number().int().min(1),
    hash: z.string().regex(/^[\da-f]{64}$/u),
    /** For how long the store was seen to protect what it is given. */
    retentionDays: z.number().int().min(1),
    /** By the clock of whoever signed it. The store's own is what is gone by. */
    at: z.string().datetime(),
  })
  .strict();
type Checkpoint = z.infer<typeof checkpointSchema>;

/** No environment can have such a name. */
export const checkpointsOf = (environment: string) => `_checkpoints/${environment}/`;
const checkpointName = ({ environment, segment, at }: Checkpoint) =>
  `${checkpointsOf(environment)}${String(segment).padStart(12, '0')}-${new Date(at).getTime()}.json`;

export interface FoundCheckpoint {
  readonly item: ArchivedItem;
  readonly checkpoint: Checkpoint;
  readonly lockedUntil: Date | null;
}

/** The latest, or null when there is none at all. One that is not right is refused. */
export async function latestCheckpoint(
  archive: ArchiveReader,
  environment: string,
  checkpointKeys: readonly string[],
): Promise<FoundCheckpoint | null> {
  const items = await archive.list(checkpointsOf(environment));
  if (items.some(({ versions }) => versions !== 1)) {
    throw new EvidenceRefusedError('A checkpoint was written over, or marked as deleted.');
  }
  // By segment, and then by time: that is how they are named.
  const item = items.at(-1);
  if (item === undefined) return null;
  const read = await archive.readLocked(item.name);
  let checkpoint: Checkpoint;
  try {
    checkpoint = checkpointSchema.parse(openSigned(read?.content ?? '', checkpointKeys));
  } catch {
    throw new EvidenceRefusedError(
      'The last checkpoint is damaged, or is not signed by a trusted checkpoint key.',
    );
  }
  if (checkpoint.environment !== environment || checkpointName(checkpoint) !== item.name) {
    throw new EvidenceRefusedError('The last checkpoint is about something else.');
  }
  return { item, checkpoint, lockedUntil: read?.lockedUntil ?? null };
}

export function requireSameHistory(
  { checkpoint }: FoundCheckpoint,
  { last, lastHash }: Evidence,
): void {
  if (last.number < checkpoint.segment) {
    throw new EvidenceRefusedError(
      `The archive ends with segment ${last.number}, and had ${checkpoint.segment} when it was ` +
        'last checked. Something is missing from it.',
    );
  }
  if (last.number === checkpoint.segment && lastHash !== checkpoint.hash) {
    throw new EvidenceRefusedError('The last checkpoint is about another history.');
  }
}

/** That the archive is protected now, as it was when that checkpoint was made. */
export async function requireProtected(
  archive: ArchiveReader,
  { checkpoint }: FoundCheckpoint,
): Promise<void> {
  const shortcomings = await archive.shortcomings(checkpoint.retentionDays);
  if (shortcomings.length > 0) {
    throw new EvidenceRefusedError(
      `The archive is not protected, so nobody can rely on it. ${shortcomings.join(' ')}`,
    );
  }
}

/** That nobody could have changed these, or the checkpoint, before it was made. */
export function requireLocked(
  { item, lockedUntil: checkpointLock }: FoundCheckpoint,
  locks: Evidence['locks'],
): void {
  const open = locks.find(
    ({ lockedUntil }) => lockedUntil === null || lockedUntil <= item.storedAt,
  );
  if (open !== undefined || checkpointLock === null) {
    throw new EvidenceRefusedError(
      `${open === undefined ? 'The last checkpoint' : `Segment ${open.number} of the archive`} was ` +
        'not locked when the archive was last checked, so nobody can rely on it.',
    );
  }
}

/** When the service that sent the last segment had to have closed. */
const closedBy = ({ last, lastStoredAt }: Evidence) =>
  new Date(lastStoredAt.getTime() + last.maxLagMinutes * 60_000 + MARGIN_MS);

export interface Inspection {
  readonly segments: number;
  readonly lastSegment: number;
  readonly lastStoredAt: string;
  /** How the store falls short of protecting what is in it. */
  readonly shortcomings: readonly string[];
  /** None is made while there are any. */
  readonly checkpoint: string | null;
  /** The service sent nothing for so long that it is closed, or is gone. */
  readonly serviceSilent: boolean;
}

/**
 * Reads the archive, sees that it is whole and still has all it had before, and
 * says so in a checkpoint. Everything from the last checkpoint on, or all of it.
 */
export async function inspectArchive(
  archive: ArchiveReader & Partial<Pick<ArchiveWriter, 'create'>>,
  config: {
    readonly environment: string;
    readonly trustedKeys: readonly string[];
    readonly checkpointKeys: readonly string[];
    readonly checkpointSigningKey: string | null;
  },
  minimumRetentionDays: number,
): Promise<Inspection> {
  const { environment, checkpointSigningKey } = config;
  const before =
    config.checkpointKeys.length === 0
      ? null
      : await latestCheckpoint(archive, environment, config.checkpointKeys);
  const evidence = await readEvidence(
    archive,
    config,
    before === null ? null : { number: before.checkpoint.segment, hash: before.checkpoint.hash },
  );
  if (before !== null) requireSameHistory(before, evidence);
  for (const entry of evidence.entries) changeIn(entry, environment);
  requireComplete(evidence);
  const shortcomings = [
    ...(await archive.shortcomings(minimumRetentionDays)),
    // The setting is for what comes next. These came before it was looked at.
    ...evidence.locks
      .filter(({ number }) => number > (before?.checkpoint.segment ?? 0))
      .filter(({ storedAt, lockedUntil }) => {
        const least = storedAt.getTime() + minimumRetentionDays * DAY_MS - MARGIN_MS;
        return lockedUntil === null || lockedUntil.getTime() < least;
      })
      .slice(0, 1)
      .map(
        ({ number }) =>
          `Segment ${number}, and perhaps more, is not locked for ${minimumRetentionDays} days.`,
      ),
  ];

  const at = new Date();
  let checkpoint: string | null = null;
  // Never for one that falls short: whoever recovers by it could not know.
  if (shortcomings.length === 0 && checkpointSigningKey !== null && archive.create !== undefined) {
    const content: Checkpoint = {
      version: 1,
      environment,
      segment: evidence.last.number,
      hash: evidence.lastHash,
      retentionDays: minimumRetentionDays,
      at: at.toISOString(),
    };
    checkpoint = checkpointName(content);
    const written = await archive.create(checkpoint, signed(content, checkpointSigningKey));
    if (written === 'exists') throw new EvidenceRefusedError('That checkpoint was made already.');
  }
  return {
    segments: evidence.segments,
    lastSegment: evidence.last.number,
    lastStoredAt: evidence.lastStoredAt.toISOString(),
    shortcomings,
    checkpoint,
    serviceSilent: at > closedBy(evidence),
  };
}

/**
 * The checkpoint that this evidence can be relied on by, or a refusal. There is
 * no other way: without one nobody could say what is missing.
 */
export async function requireCheckpoint(
  archive: ArchiveReader,
  { environment, checkpointKeys }: Pick<SecurityArchiveConfig, 'environment' | 'checkpointKeys'>,
  evidence: Evidence,
): Promise<{ readonly name: string; readonly storedAt: Date }> {
  const found = await latestCheckpoint(archive, environment, checkpointKeys);
  if (found === null) {
    throw new EvidenceRefusedError(
      'The archive has no checkpoint. Whoever looks after it has to make one, now that the ' +
        'service has stopped.',
    );
  }
  requireSameHistory(found, evidence);
  await requireProtected(archive, found);
  if (evidence.last.number > found.checkpoint.segment) {
    throw new EvidenceRefusedError(
      `The archive went on to segment ${evidence.last.number} after the last checkpoint, which is ` +
        `of segment ${found.checkpoint.segment}. See that nothing still uses the old database, and ` +
        'have another one made.',
    );
  }
  const { name, storedAt } = found.item;
  const closed = closedBy(evidence);
  if (storedAt <= closed) {
    throw new EvidenceRefusedError(
      'When the last checkpoint was made the service could still have been answering. Have ' +
        `another one made after ${closed.toISOString()}.`,
    );
  }
  requireLocked(found, evidence.locks);
  return { name, storedAt };
}
