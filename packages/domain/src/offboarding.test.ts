import { describe, expect, it } from 'vitest';

import {
  hasLeftOrganisation,
  isAccountableInstitutionalOwner,
  joinLinkStanding,
  type InstitutionalStanding,
} from './offboarding.js';

const PRESENT: InstitutionalStanding = {
  organisationState: 'active',
  accountActive: true,
  suspended: false,
  canRunSessions: true,
};

describe('hasLeftOrganisation', () => {
  it('does not treat someone who never belonged as having left', () => {
    expect(hasLeftOrganisation(null)).toBe(false);
  });

  it.each([
    ['invited', false],
    ['active', false],
    ['suspended', true],
    ['revoked', true],
  ] as const)('%s -> %s', (state, left) => {
    expect(hasLeftOrganisation(state)).toBe(left);
  });
});

describe('isAccountableInstitutionalOwner', () => {
  it('accepts a present member', () => {
    expect(isAccountableInstitutionalOwner(PRESENT)).toBe(true);
  });

  it.each([
    ['an outsider', { organisationState: null }],
    ['a former member', { organisationState: 'revoked' }],
    ['someone who has never signed in', { accountActive: false }],
    ['someone suspended', { suspended: true }],
    ['a member with no working role in the workspace', { canRunSessions: false }],
  ] as const)('refuses %s', (_who, change) => {
    expect(isAccountableInstitutionalOwner({ ...PRESENT, ...change })).toBe(false);
  });
});

describe('joinLinkStanding', () => {
  const HERE = { organisationState: 'active', workspaceAccessEnded: false } as const;
  const LEFT = { organisationState: 'revoked', workspaceAccessEnded: true } as const;
  const GONE: InstitutionalStanding = { ...PRESENT, organisationState: 'revoked' };

  it('keeps a link whose issuer still belongs, whoever facilitates', () => {
    expect(
      joinLinkStanding({
        sessionStatus: 'open',
        issuer: HERE,
        facilitator: GONE,
      }),
    ).toBe('usable');
  });

  it('keeps a departed issuer’s link while the facilitator answers for it', () => {
    expect(
      joinLinkStanding({
        sessionStatus: 'open',
        issuer: LEFT,
        facilitator: PRESENT,
      }),
    ).toBe('usable');
  });

  it('withdraws it when nobody accountable remains', () => {
    expect(
      joinLinkStanding({
        sessionStatus: 'open',
        issuer: LEFT,
        facilitator: GONE,
      }),
    ).toBe('issuer_left_organisation');
  });

  it.each([
    ['the issuer', { organisationState: 'suspended', workspaceAccessEnded: true } as const, GONE],
    ['the issuer, in this workspace', { ...HERE, workspaceAccessEnded: true }, GONE],
    ['the facilitator', LEFT, { ...PRESENT, suspended: true }],
  ])('only pauses while a suspension of %s could be lifted', (_who, issuer, facilitator) => {
    expect(joinLinkStanding({ sessionStatus: 'open', issuer, facilitator })).toBe('paused');
  });

  it.each(['closed', 'archived'] as const)('withdraws every link of a %s session', (status) => {
    expect(
      joinLinkStanding({
        sessionStatus: status,
        issuer: HERE,
        facilitator: PRESENT,
      }),
    ).toBe('session_ended');
  });
});
