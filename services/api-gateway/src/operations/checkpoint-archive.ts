/**
 * For whoever looks after the archive, on a machine of their own: never the
 * service, and never whoever recovers it. Needs no database.
 *
 *   node dist/operations/checkpoint-archive.js --retention-days <days> [--service-stopped]
 *
 * Every hour, it sees that the archive is whole, protected and still hears from
 * the service, and signs a checkpoint of it. It fails when something is wrong,
 * and also when the service has gone quiet, which the service itself may no
 * longer be able to tell anybody. Whatever runs it has to raise that.
 *
 * With `--service-stopped` it is the last one, for a recovery: it then fails
 * while the service may still be answering.
 *
 * The days are those of the oldest backup that could still be restored. Without
 * a key to sign with, it only looks.
 */

import { archiveInspector } from '../security-journal/archive.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { describeFailure } from '../observability/safe-error.js';
import { inspectArchive } from './checkpoint.js';
import { inspectionSettings, option } from './run-operation.js';

try {
  const args = process.argv.slice(2);
  const days = Number(option(args, '--retention-days') ?? '');
  if (!Number.isInteger(days) || days < 1) {
    throw new EvidenceRefusedError('--retention-days <days> is needed.');
  }
  const config = inspectionSettings();
  const found = await inspectArchive(archiveInspector(config), config, days);
  process.stdout.write(`${JSON.stringify(found)}\n`);
  const stopped = args.includes('--service-stopped');
  if (found.serviceSilent !== stopped) {
    process.stderr.write(
      stopped
        ? 'The service may still be answering. Do this again later.\n'
        : `Nothing has come from the service since ${found.lastStoredAt}. It is closed, or gone.\n`,
    );
    process.exitCode = 1;
  }
  if (found.shortcomings.length > 0) {
    process.stderr.write(
      `The archive is not protected as it has to be, so no checkpoint was made. ${found.shortcomings.join(' ')}\n`,
    );
    process.exitCode = 1;
  }
} catch (error) {
  const ours = error instanceof EvidenceRefusedError;
  process.stderr.write(`${ours ? error.message : describeFailure(error)}\n`);
  process.exitCode = 1;
}
