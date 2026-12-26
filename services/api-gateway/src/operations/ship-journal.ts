/**
 * Sends what the archive does not have yet. The API does this all the time; this
 * is for a database it no longer runs on, before a backup is restored over it.
 *
 *   node dist/operations/ship-journal.js
 */

import { archiveWriter } from '../security-journal/archive.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import { shipAll } from '../security-journal/ship.js';
import { archiveSettings, runOperation } from './run-operation.js';

await runOperation(async (db) => {
  const settings = archiveSettings();
  if ((await shipAll(db, archiveWriter(settings), settings)) === 'superseded') {
    throw new EvidenceRefusedError('The archive holds a later history than this database.');
  }
  process.stdout.write('The archive has everything this database knows of.\n');
  return true;
});
