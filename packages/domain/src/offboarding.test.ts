import { describe, expect, it } from 'vitest';

import {
  hasLeftOrganisation,
  isAccountableInstitutionalOwner,
  joinLinkWithdrawalReason,
  type InstitutionalStanding,
} from './offboarding.js';

const PRESENT: InstitutionalStanding = {
  organisationState: 'active',
  accountActive: true,
  workspaceAccessEnded: false,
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
    ['someone shut out of this workspace', { workspaceAccessEnded: true }],
  ] as const)('refuses %s', (_who, change) => {
    expect(isAccountableInstitutionalOwner({ ...PRESENT, ...change })).toBe(false);
  });
});

describe('joinLinkWithdrawalReason', () => {
  const GONE: InstitutionalStanding = { ...PRESENT, organisationState: 'revoked' };

  it('keeps a link whose issuer still belongs, whoever facilitates', () => {
    expect(
      joinLinkWithdrawalReason({
        sessionStatus: 'open',
        issuerOrganisationState: 'active',
        facilitator: GONE,
      }),
    ).toBeNull();
  });

  it('keeps a departed issuer’s link while the facilitator answers for it', () => {
    expect(
      joinLinkWithdrawalReason({
        sessionStatus: 'open',
        issuerOrganisationState: 'revoked',
        facilitator: PRESENT,
      }),
    ).toBeNull();
  });

  it('withdraws it when nobody accountable remains', () => {
    expect(
      joinLinkWithdrawalReason({
        sessionStatus: 'open',
        issuerOrganisationState: 'revoked',
        facilitator: GONE,
      }),
    ).toBe('issuer_left_organisation');
  });

  it.each(['closed', 'archived'] as const)('withdraws every link of a %s session', (status) => {
    expect(
      joinLinkWithdrawalReason({
        sessionStatus: status,
        issuerOrganisationState: 'active',
        facilitator: PRESENT,
      }),
    ).toBe('session_ended');
  });
});
