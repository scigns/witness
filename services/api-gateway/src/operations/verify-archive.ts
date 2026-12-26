/**
 * For whoever looks after the archive, and not the service: reads all of it, and
 * says whether it is whole, recent and protected. Needs no database.
 *
 *   node dist/operations/verify-archive.js --retention-days <days>
 *
 * The days are those of the oldest backup that could still be restored.
 */

import { archiveReader } from '../security-journal/archive.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { describeFailure } from '../observability/safe-error.js';
import { changeIn, readEvidence, requireFresh } from './evidence.js';
import { archiveSettings, option } from './run-operation.js';

try {
  const days = Number(option(process.argv.slice(2), '--retention-days') ?? '');
  if (!Number.isInteger(days) || days < 1) {
    throw new EvidenceRefusedError('--retention-days <days> is needed.');
  }
  const config = archiveSettings();
  const archive = archiveReader(config);
  const { segments, last, entries } = await readEvidence(archive, config, null);
  for (const entry of entries) changeIn(entry, config.environment);
  const arrived = entries.at(-1)?.sequence;
  if (arrived !== undefined && arrived < last.head.sequence) {
    throw new EvidenceRefusedError(
      `The journal had ${last.head.sequence} entries, and only ${arrived} arrived.`,
    );
  }
  requireFresh(last, new Date(), config.maxLagMinutes);
  const shortcomings = await archive.shortcomings(days);
  const found = { segments, entries: entries.length, last: last.at, shortcomings };
  process.stdout.write(`${JSON.stringify(found)}\n`);
  if (shortcomings.length > 0) process.exitCode = 1;
} catch (error) {
  const ours = error instanceof EvidenceRefusedError;
  process.stderr.write(`${ours ? error.message : describeFailure(error)}\n`);
  process.exitCode = 1;
}
