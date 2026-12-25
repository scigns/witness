import { describe, expect, it } from 'vitest';

import { createActor } from './actor.js';
import { toActorId, toUserId, toWorkspaceId, toWorkspaceMembershipId } from './ids.js';
import { isMembershipUsable, type MembershipState } from './membership.js';
import { setWorkspaceMembershipExpiry, type WorkspaceMembership } from './workspace-membership.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const LATER = new Date('2026-07-01T00:00:00.000Z');
const EARLIER = new Date('2026-05-01T00:00:00.000Z');

const ADMIN = createActor({
  id: toActorId('11111111-1111-4111-8111-111111111111'),
  kind: 'human',
  displayName: 'Admin',
});

const membership = (overrides: Partial<WorkspaceMembership> = {}): WorkspaceMembership => ({
  id: toWorkspaceMembershipId('22222222-2222-4222-8222-222222222222'),
  workspaceId: toWorkspaceId('33333333-3333-4333-8333-333333333333'),
  userId: toUserId('44444444-4444-4444-8444-444444444444'),
  state: 'active',
  affiliationType: null,
  affiliationLabel: null,
  viaInvitationId: null,
  expiresAt: null,
  createdAt: EARLIER,
  updatedAt: EARLIER,
  ...overrides,
});

describe('isMembershipUsable', () => {
  it('treats a membership with no end date as open-ended', () => {
    expect(isMembershipUsable({ state: 'active', expiresAt: null }, NOW)).toBe(true);
    expect(isMembershipUsable({ state: 'active' }, NOW)).toBe(true);
  });

  it('ends access at the stated instant, not after it', () => {
    const justBefore = new Date(LATER.getTime() - 1);
    expect(isMembershipUsable({ state: 'active', expiresAt: LATER }, justBefore)).toBe(true);
    expect(isMembershipUsable({ state: 'active', expiresAt: LATER }, LATER)).toBe(false);
  });

  it.each<MembershipState>(['suspended', 'revoked'])(
    'a future end date does not rescue a %s membership',
    (state) => {
      expect(isMembershipUsable({ state, expiresAt: LATER }, NOW)).toBe(false);
    },
  );
});

describe('setWorkspaceMembershipExpiry', () => {
  it('sets, then clears, an end date and records both in the audit event', () => {
    const set = setWorkspaceMembershipExpiry(membership(), LATER, ADMIN, NOW);
    expect(set.membership.expiresAt).toEqual(LATER);
    expect(set.event).toMatchObject({
      action: 'workspace_membership.expiry_changed',
      metadata: { from: 'none', to: LATER.toISOString() },
    });

    const cleared = setWorkspaceMembershipExpiry(set.membership, null, ADMIN, NOW);
    expect(cleared.membership.expiresAt).toBeNull();
    expect(cleared.event.metadata).toEqual({ from: LATER.toISOString(), to: 'none' });
  });

  it('restores access when an ended membership is extended', () => {
    const ended = membership({ expiresAt: EARLIER });
    const { membership: extended } = setWorkspaceMembershipExpiry(ended, LATER, ADMIN, NOW);
    expect(isMembershipUsable(extended, NOW)).toBe(true);
  });

  it('refuses a past or present end date, which would be an unlabelled revocation', () => {
    expect(() => setWorkspaceMembershipExpiry(membership(), EARLIER, ADMIN, NOW)).toThrow(/future/);
    expect(() => setWorkspaceMembershipExpiry(membership(), NOW, ADMIN, NOW)).toThrow(/future/);
  });

  it('refuses to touch a revoked membership', () => {
    expect(() =>
      setWorkspaceMembershipExpiry(membership({ state: 'revoked' }), LATER, ADMIN, NOW),
    ).toThrow(/revoked/i);
  });
});
