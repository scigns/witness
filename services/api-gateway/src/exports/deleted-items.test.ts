import { AUDIT_ACTIONS } from '@witness/domain';
import { describe, expect, it } from 'vitest';

import { DELETIONS } from './deleted-items.js';

/** Deletions whose history no export of a workspace or organisation holds, and why. */
const NOT_FROM_A_WORKSPACE = [
  // How a person signs in: their account, not a workspace.
  'identity_link.removed',
];

describe('history of deleted items', () => {
  it('decides about every action that records a deletion, so a new one cannot be forgotten', () => {
    const deletions = AUDIT_ACTIONS.filter((action) =>
      /\.(?:removed|excluded|deleted|erased|purged)$/u.test(action),
    );
    expect([...Object.keys(DELETIONS), ...NOT_FROM_A_WORKSPACE].sort()).toEqual(deletions.sort());
  });
});
