import { describe, expect, it } from 'vitest';

import { withholdByConsent } from './export-consent.js';
import type { ExportTransaction, Row } from './workspace-content.js';

const evidence = (attributionMode: string): Row => ({
  id: attributionMode,
  attributionMode,
  sourceParticipantId: null,
  withdrawnAt: null,
});

describe('withholdByConsent', () => {
  // The database refuses such a row today, so only a unit test can hold one.
  it('leaves out evidence attributed to a participant it does not name', async () => {
    const tx = {
      auditEvent: { findMany: () => Promise.resolve([]) },
    } as unknown as ExportTransaction;
    const sections = {
      Evidence: [
        'attributed',
        'pseudonymous',
        'anonymous',
        'of a kind added later',
        'facilitator_observation',
        'institutional_source',
        'unattributed',
      ].map(evidence),
    };

    const { counts } = await withholdByConsent(tx, sections);

    expect(sections.Evidence.map(({ id }) => id)).toEqual([
      'facilitator_observation',
      'institutional_source',
      'unattributed',
    ]);
    expect(counts).toEqual({ Evidence: 4 });
  });
});
