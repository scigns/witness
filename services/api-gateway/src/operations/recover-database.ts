/**
 * After restoring a backup into DATABASE_URL and migrating it, or after a
 * server's files were put back. Nothing is served from it before this has run
 * (docs/operations/DATABASE_RELEASE_GATES.md).
 *
 *   node dist/operations/recover-database.js --stopped-at <time>
 */

import { archiveReader, archiveWriter } from '../security-journal/archive.js';
import { recoverDatabase } from './restoration.js';
import { archiveSettings, quarantineDays, runOperation, timeOption } from './run-operation.js';

await runOperation(async (db, args) => {
  const config = archiveSettings();
  const settlement = await recoverDatabase(db, {
    reader: archiveReader(config),
    writer: archiveWriter(config),
    config,
    stoppedAt: timeOption(args, '--stopped-at', 'when the service last answered anybody'),
    quarantineDays: quarantineDays(),
  });
  process.stdout.write(`${JSON.stringify(settlement)}\n`);
  return true;
});
