import { describe, expect, it } from 'vitest';

import { isWorkspaceAccessRestricted, type WorkspaceStanding } from './membership.js';

const NOW = new Date('2026-12-25T00:00:00Z');
const member: WorkspaceStanding = {
  state: 'active',
  expiresAt: null,
  affiliationType: null,
  organisationState: 'active',
};

describe('isWorkspaceAccessRestricted', () => {
  it('having no direct membership is not a restriction', () => {
    expect(isWorkspaceAccessRestricted(null, NOW)).toBe(false);
  });

  it.each([
    ['an internal member in good standing', {}, false],
    ['an internal member who left the organisation', { organisationState: 'revoked' }, true],
    ['an internal member suspended there', { organisationState: 'suspended' }, true],
    ['an internal member with no organisation membership', { organisationState: null }, true],
    [
      'a collaborator who was never in it',
      { affiliationType: 'x', organisationState: null },
      false,
    ],
    [
      'a collaborator who left the organisation',
      { affiliationType: 'x', organisationState: 'revoked' },
      false,
    ],
    ['a collaborator who was revoked', { affiliationType: 'x', state: 'revoked' }, true],
    ['a membership at its end date', { expiresAt: NOW }, true],
  ] as [string, Partial<WorkspaceStanding>, boolean][])('%s: %s', (_name, change, restricted) => {
    expect(isWorkspaceAccessRestricted({ ...member, ...change }, NOW)).toBe(restricted);
  });
});
