/**
 * Domain tests.
 *
 * These test the invariants the architecture claims, not the getters. If one of
 * these fails, a promise made in PROJECT_CONTEXT.md is no longer true.
 */

import { describe, expect, it } from 'vitest';

import {
  activateAccount,
  addExternalWorkspaceCollaborator,
  addOrganisationMember,
  inviteExistingAccount,
  isInGoodStanding,
  mayTakeUpInvitation,
  reinviteOrganisationMember,
  addWorkspaceMember,
  assertAccountAccessible,
  assignExternalWorkspaceRole,
  assignRole,
  captureRecord,
  changeRoleAssignment,
  confirmRecord,
  correctRecord,
  createActor,
  createAuditEvent,
  createProvenance,
  createSource,
  createUser,
  createWorkspace,
  isInstitutionalRecord,
  linkIdentity,
  permittedTransitions,
  recordSignIn,
  rejectRecord,
  removeIdentityLink,
  removeRoleAssignment,
  reopenRecord,
  submitForReview,
  toActorId,
  toAuditEventId,
  toIdentityLinkId,
  toOrganisationId,
  toOrganisationMembershipId,
  toRecordId,
  toRoleAssignmentId,
  toSourceId,
  toUserId,
  toWorkspaceId,
  toWorkspaceInvitationId,
  toWorkspaceMembershipId,
  transitionOrganisationMembership,
  transitionWorkspace,
  transitionWorkspaceMembership,
  reopenWorkspace,
  verifyChain,
  HumanConfirmationRequired,
  type AuditEvent,
} from './index.js';

// A deterministic, non-cryptographic hash. Real adapters use SHA-256; the domain
// does not care which, which is the point of injecting it.
const testHash = (input: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};

const HUMAN = createActor({
  id: toActorId('11111111-1111-4111-8111-111111111111'),
  kind: 'human',
  displayName: 'A. Reviewer',
});

const MODEL = createActor({
  id: toActorId('22222222-2222-4222-8222-222222222222'),
  kind: 'model',
  displayName: 'ollama/llama3.3:70b-instruct',
});

const SOURCE = createSource({
  id: toSourceId('33333333-3333-4333-8333-333333333333'),
  kind: 'meeting',
  label: 'Water Committee, 14 March 2026',
  occurredAt: new Date('2026-03-14T09:00:00Z'),
});

const PROVENANCE = createProvenance({
  source: SOURCE,
  capturedBy: HUMAN,
  capturedAt: new Date('2026-03-14T11:00:00Z'),
});

const captured = () =>
  captureRecord({
    id: toRecordId('44444444-4444-4444-8444-444444444444'),
    title: 'Bore maintenance deferred to next quarter',
    body: 'The committee agreed to defer bore maintenance pending the budget review.',
    provenance: PROVENANCE,
    capturedAt: new Date('2026-03-14T11:00:00Z'),
  }).record;

describe('actors', () => {
  it('rejects an actor with no display name — provenance that names nobody is not provenance', () => {
    expect(() =>
      createActor({ id: toActorId(HUMAN.id), kind: 'human', displayName: '   ' }),
    ).toThrow(/display name/i);
  });

  it('rejects a model actor with no version, because an unversioned extraction is unreproducible', () => {
    expect(() =>
      createActor({ id: toActorId(MODEL.id), kind: 'model', displayName: 'llama' }),
    ).toThrow(/version/i);
  });

  it('accepts a versioned model actor', () => {
    expect(MODEL.displayName).toContain(':');
  });
});

describe('identifiers', () => {
  it('rejects a non-UUID identifier', () => {
    expect(() => toRecordId('not-a-uuid')).toThrow(/UUID/i);
  });
});

describe('workspace', () => {
  const ORGANISATION_ID = toOrganisationId('22222222-2222-4222-8222-222222222222');

  it('creates a workspace scoped to an organisation', () => {
    const outcome = createWorkspace({
      id: toWorkspaceId('33333333-3333-4333-8333-333333333333'),
      organisationId: ORGANISATION_ID,
      name: 'Water Committee Programme',
      createdBy: HUMAN,
      createdAt: new Date('2026-03-14T11:00:00Z'),
    });

    expect(outcome.workspace.organisationId).toBe(ORGANISATION_ID);
    expect(outcome.workspace.name).toBe('Water Committee Programme');
    expect(outcome.event.action).toBe('workspace.created');
    expect(outcome.event.metadata['organisationId']).toBe(ORGANISATION_ID);
  });

  it('trims the name and refuses an empty one', () => {
    const withPadding = createWorkspace({
      id: toWorkspaceId('33333333-3333-4333-8333-333333333333'),
      organisationId: ORGANISATION_ID,
      name: '  Padded  ',
      createdBy: HUMAN,
      createdAt: new Date('2026-03-14T11:00:00Z'),
    });
    expect(withPadding.workspace.name).toBe('Padded');

    expect(() =>
      createWorkspace({
        id: toWorkspaceId('33333333-3333-4333-8333-333333333333'),
        organisationId: ORGANISATION_ID,
        name: '   ',
        createdBy: HUMAN,
        createdAt: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/name/i);
  });

  it('refuses a name over the length bound', () => {
    expect(() =>
      createWorkspace({
        id: toWorkspaceId('33333333-3333-4333-8333-333333333333'),
        organisationId: ORGANISATION_ID,
        name: 'x'.repeat(201),
        createdBy: HUMAN,
        createdAt: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/200/);
  });

  it('starts life in draft, at version 1', () => {
    const outcome = createWorkspace({
      id: toWorkspaceId('33333333-3333-4333-8333-333333333333'),
      organisationId: ORGANISATION_ID,
      name: 'Water Committee Programme',
      createdBy: HUMAN,
      createdAt: new Date('2026-03-14T11:00:00Z'),
    });

    expect(outcome.workspace.status).toBe('draft');
    expect(outcome.workspace.version).toBe(1);
  });

  describe('lifecycle (Phase 4F, ADR-0028)', () => {
    const draft = () =>
      createWorkspace({
        id: toWorkspaceId('33333333-3333-4333-8333-333333333333'),
        organisationId: ORGANISATION_ID,
        name: 'Water Committee Programme',
        createdBy: HUMAN,
        createdAt: new Date('2026-03-14T11:00:00Z'),
      }).workspace;

    it('permits draft -> recruiting -> active -> review -> closed -> archived', () => {
      let current = draft();

      current = transitionWorkspace(current, HUMAN, 'recruiting', new Date()).workspace;
      expect(current.status).toBe('recruiting');
      expect(current.version).toBe(2);

      current = transitionWorkspace(current, HUMAN, 'active', new Date()).workspace;
      expect(current.status).toBe('active');

      current = transitionWorkspace(current, HUMAN, 'review', new Date()).workspace;
      expect(current.status).toBe('review');

      current = transitionWorkspace(current, HUMAN, 'closed', new Date()).workspace;
      expect(current.status).toBe('closed');

      current = transitionWorkspace(current, HUMAN, 'archived', new Date()).workspace;
      expect(current.status).toBe('archived');
      expect(current.version).toBe(6);
    });

    it('permits draft -> active directly, skipping recruiting', () => {
      const outcome = transitionWorkspace(draft(), HUMAN, 'active', new Date());
      expect(outcome.workspace.status).toBe('active');
    });

    it('permits review -> active (send back for more work)', () => {
      let current = transitionWorkspace(draft(), HUMAN, 'active', new Date()).workspace;
      current = transitionWorkspace(current, HUMAN, 'review', new Date()).workspace;
      current = transitionWorkspace(current, HUMAN, 'active', new Date()).workspace;
      expect(current.status).toBe('active');
    });

    it('rejects an archived -> anything transition', () => {
      let current = transitionWorkspace(draft(), HUMAN, 'active', new Date()).workspace;
      current = transitionWorkspace(current, HUMAN, 'closed', new Date()).workspace;
      current = transitionWorkspace(current, HUMAN, 'archived', new Date()).workspace;

      expect(() => transitionWorkspace(current, HUMAN, 'active', new Date())).toThrow(
        /cannot move/i,
      );
    });

    it('rejects closed -> active via transitionWorkspace — reopenWorkspace only', () => {
      let current = transitionWorkspace(draft(), HUMAN, 'active', new Date()).workspace;
      current = transitionWorkspace(current, HUMAN, 'closed', new Date()).workspace;

      expect(() => transitionWorkspace(current, HUMAN, 'active', new Date())).toThrow(
        /reopenWorkspace/,
      );
    });

    it('reopenWorkspace requires a human actor and a stated reason', () => {
      let current = transitionWorkspace(draft(), HUMAN, 'active', new Date()).workspace;
      current = transitionWorkspace(current, HUMAN, 'closed', new Date()).workspace;

      expect(() => reopenWorkspace(current, MODEL, 'because', new Date())).toThrow(
        HumanConfirmationRequired,
      );
      expect(() => reopenWorkspace(current, HUMAN, '   ', new Date())).toThrow(/reason/i);

      const outcome = reopenWorkspace(current, HUMAN, 'Community asked to continue', new Date());
      expect(outcome.workspace.status).toBe('active');
      expect(outcome.event.metadata['reason']).toBe('Community asked to continue');
    });

    it('rejects reopening a programme that is not closed', () => {
      expect(() => reopenWorkspace(draft(), HUMAN, 'reason', new Date())).toThrow(/cannot reopen/i);
    });
  });
});

describe('users', () => {
  it('creates a user, normalising the email address', () => {
    const outcome = createUser({
      id: toUserId('55555555-5555-4555-8555-555555555555'),
      email: '  Someone@Example.COM ',
      displayName: 'Someone',
      registeredBy: HUMAN,
      registeredAt: new Date('2026-03-14T11:00:00Z'),
    });

    expect(outcome.user.email).toBe('someone@example.com');
    expect(outcome.user.accountState).toBe('invited');
    expect(outcome.event.action).toBe('user.created');
    expect(outcome.event.metadata['email']).toBe('someone@example.com');
  });

  it('rejects an address with no @ or no domain dot', () => {
    expect(() =>
      createUser({
        id: toUserId('55555555-5555-4555-8555-555555555555'),
        email: 'not-an-email',
        displayName: 'Someone',
        registeredBy: HUMAN,
        registeredAt: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/valid email/i);
  });

  it('two addresses differing only by case normalise to the same value', () => {
    const a = createUser({
      id: toUserId('55555555-5555-4555-8555-555555555555'),
      email: 'Person@Example.com',
      displayName: 'Person',
      registeredBy: HUMAN,
      registeredAt: new Date('2026-03-14T11:00:00Z'),
    });
    const b = createUser({
      id: toUserId('55555555-5555-4555-8555-555555555555'),
      email: 'person@example.com',
      displayName: 'Person',
      registeredBy: HUMAN,
      registeredAt: new Date('2026-03-14T11:00:00Z'),
    });
    expect(a.user.email).toBe(b.user.email);
  });

  it('refuses an empty display name', () => {
    expect(() =>
      createUser({
        id: toUserId('55555555-5555-4555-8555-555555555555'),
        email: 'person@example.com',
        displayName: '   ',
        registeredBy: HUMAN,
        registeredAt: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/display name/i);
  });
});

describe('account activation (Milestone 1.3, Authentication)', () => {
  const invited = () =>
    createUser({
      id: toUserId('55555555-5555-4555-8555-555555555555'),
      email: 'person@example.com',
      displayName: 'Person',
      registeredBy: HUMAN,
      registeredAt: new Date('2026-03-14T11:00:00Z'),
    }).user;

  it('activates an invited user on first sign-in', () => {
    const outcome = activateAccount(invited(), HUMAN, new Date('2026-03-15T09:00:00Z'));
    expect(outcome.user.accountState).toBe('active');
    expect(outcome.event.action).toBe('user.activated');
  });

  it('refuses to activate a user who is not invited', () => {
    const active = activateAccount(invited(), HUMAN, new Date()).user;
    expect(() => activateAccount(active, HUMAN, new Date())).toThrow(/only an invited account/i);
  });

  it('permits sign-in for invited and active accounts', () => {
    expect(() => assertAccountAccessible('invited')).not.toThrow();
    expect(() => assertAccountAccessible('active')).not.toThrow();
  });

  it('refuses sign-in for a suspended account, naming the reason', () => {
    expect(() => assertAccountAccessible('suspended')).toThrow(/suspended/i);
  });

  it('refuses sign-in for a deactivated account, naming the reason', () => {
    expect(() => assertAccountAccessible('deactivated')).toThrow(/deactivated/i);
  });
});

describe('organisation membership', () => {
  const ORGANISATION_ID = toOrganisationId('22222222-2222-4222-8222-222222222222');
  const USER_ID = toUserId('55555555-5555-4555-8555-555555555555');

  const membership = () =>
    addOrganisationMember({
      id: toOrganisationMembershipId('66666666-6666-4666-8666-666666666666'),
      organisationId: ORGANISATION_ID,
      userId: USER_ID,
      addedBy: HUMAN,
      at: new Date('2026-03-14T11:00:00Z'),
    }).membership;

  it('starts invited', () => {
    const outcome = addOrganisationMember({
      id: toOrganisationMembershipId('66666666-6666-4666-8666-666666666666'),
      organisationId: ORGANISATION_ID,
      userId: USER_ID,
      addedBy: HUMAN,
      at: new Date('2026-03-14T11:00:00Z'),
    });

    expect(outcome.membership.state).toBe('invited');
    expect(outcome.event.action).toBe('organisation_membership.created');
  });

  it('gives an account that already exists nothing until its invitation is assessed', () => {
    const outcome = inviteExistingAccount({
      id: toOrganisationMembershipId('66666666-6666-4666-8666-666666666666'),
      organisationId: ORGANISATION_ID,
      userId: USER_ID,
      addedBy: HUMAN,
      at: new Date('2026-03-14T11:00:00Z'),
    });
    const again = reinviteOrganisationMember(
      { ...membership(), state: 'revoked' },
      false,
      HUMAN,
      new Date(),
    );

    for (const { membership: invited, event } of [outcome, again]) {
      expect(invited.state).toBe('on_hold');
      expect(isInGoodStanding(invited.state)).toBe(false);
      expect(event.metadata).toMatchObject({ to: 'on_hold' });
    }
  });

  it('admits an invitation nobody answers for only if it was made active directly', () => {
    expect(mayTakeUpInvitation('invited', null)).toBe(false);
    expect(mayTakeUpInvitation('on_hold', null)).toBe(false);
    expect(mayTakeUpInvitation('active', null)).toBe(true);
    for (const state of ['invited', 'on_hold', 'active'] as const) {
      expect(mayTakeUpInvitation(state, true)).toBe(true);
      expect(mayTakeUpInvitation(state, false)).toBe(false);
    }
  });

  it('permits invited -> active -> suspended -> active -> revoked', () => {
    let current = membership();

    current = transitionOrganisationMembership(current, 'active', HUMAN, new Date()).membership;
    expect(current.state).toBe('active');

    current = transitionOrganisationMembership(current, 'suspended', HUMAN, new Date()).membership;
    expect(current.state).toBe('suspended');

    current = transitionOrganisationMembership(current, 'active', HUMAN, new Date()).membership;
    expect(current.state).toBe('active');

    const revoked = transitionOrganisationMembership(current, 'revoked', HUMAN, new Date());
    expect(revoked.membership.state).toBe('revoked');
    expect(revoked.event.action).toBe('organisation_membership.state_changed');
    expect(revoked.event.metadata['from']).toBe('active');
    expect(revoked.event.metadata['to']).toBe('revoked');
  });

  it('refuses to transition out of revoked — revoked is terminal', () => {
    const revoked = transitionOrganisationMembership(
      membership(),
      'revoked',
      HUMAN,
      new Date(),
    ).membership;
    expect(() => transitionOrganisationMembership(revoked, 'active', HUMAN, new Date())).toThrow(
      /revoked/i,
    );
  });

  it('refuses to jump straight from invited to suspended', () => {
    expect(() =>
      transitionOrganisationMembership(membership(), 'suspended', HUMAN, new Date()),
    ).toThrow(/invited.*suspended/i);
  });
});

describe('workspace membership', () => {
  const WORKSPACE_ID = toWorkspaceId('33333333-3333-4333-8333-333333333333');
  const USER_ID = toUserId('55555555-5555-4555-8555-555555555555');

  it('admits a user who is invited or active in the parent organisation', () => {
    for (const state of ['invited', 'active'] as const) {
      const outcome = addWorkspaceMember({
        id: toWorkspaceMembershipId('77777777-7777-4777-8777-777777777777'),
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        organisationMembershipState: state,
        addedBy: HUMAN,
        at: new Date('2026-03-14T11:00:00Z'),
      });
      expect(outcome.membership.state).toBe('invited');
      expect(outcome.event.action).toBe('workspace_membership.created');
    }
  });

  it('refuses a user with no organisation membership at all', () => {
    expect(() =>
      addWorkspaceMember({
        id: toWorkspaceMembershipId('77777777-7777-4777-8777-777777777777'),
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        organisationMembershipState: null,
        addedBy: HUMAN,
        at: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/organisation/i);
  });

  it('refuses a user whose organisation membership is suspended', () => {
    expect(() =>
      addWorkspaceMember({
        id: toWorkspaceMembershipId('77777777-7777-4777-8777-777777777777'),
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        organisationMembershipState: 'suspended',
        addedBy: HUMAN,
        at: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/organisation/i);
  });

  it('refuses a user whose organisation membership was revoked', () => {
    expect(() =>
      addWorkspaceMember({
        id: toWorkspaceMembershipId('77777777-7777-4777-8777-777777777777'),
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        organisationMembershipState: 'revoked',
        addedBy: HUMAN,
        at: new Date('2026-03-14T11:00:00Z'),
      }),
    ).toThrow(/organisation/i);
  });

  it('follows the same transition rules as organisation membership', () => {
    const created = addWorkspaceMember({
      id: toWorkspaceMembershipId('77777777-7777-4777-8777-777777777777'),
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      organisationMembershipState: 'active',
      addedBy: HUMAN,
      at: new Date('2026-03-14T11:00:00Z'),
    }).membership;

    const activated = transitionWorkspaceMembership(created, 'active', HUMAN, new Date());
    expect(activated.membership.state).toBe('active');

    expect(() =>
      transitionWorkspaceMembership(activated.membership, 'invited', HUMAN, new Date()),
    ).toThrow(/active.*invited/i);
  });
});

describe('role assignment', () => {
  const ORGANISATION_ID = toOrganisationId('22222222-2222-4222-8222-222222222222');
  const WORKSPACE_ID = toWorkspaceId('33333333-3333-4333-8333-333333333333');
  const USER_ID = toUserId('55555555-5555-4555-8555-555555555555');
  const ASSIGNMENT_ID = toRoleAssignmentId('88888888-8888-4888-8888-888888888888');
  const AT = new Date('2026-03-14T11:00:00Z');

  const organisationScope = { type: 'organisation' as const, organisationId: ORGANISATION_ID };
  const workspaceScope = { type: 'workspace' as const, workspaceId: WORKSPACE_ID };

  it('assigns an organisation-scoped role to a member in good standing', () => {
    const outcome = assignRole({
      id: ASSIGNMENT_ID,
      userId: USER_ID,
      role: 'contributor',
      scope: organisationScope,
      membershipState: 'active',
      assignedBy: HUMAN,
      at: AT,
    });

    expect(outcome.assignment.role).toBe('contributor');
    expect(outcome.assignment.scope).toEqual(organisationScope);
    expect(outcome.event.action).toBe('role_assignment.created');
  });

  it('assigns a workspace-scoped role when both the workspace and parent organisation membership are in good standing', () => {
    const outcome = assignRole({
      id: ASSIGNMENT_ID,
      userId: USER_ID,
      role: 'reviewer',
      scope: workspaceScope,
      membershipState: 'active',
      parentOrganisationMembershipState: 'invited',
      assignedBy: HUMAN,
      at: AT,
    });

    expect(outcome.assignment.role).toBe('reviewer');
    expect(outcome.assignment.scope).toEqual(workspaceScope);
  });

  it('refuses an invalid role', () => {
    expect(() =>
      assignRole({
        id: ASSIGNMENT_ID,
        userId: USER_ID,
        role: 'superuser',
        scope: organisationScope,
        membershipState: 'active',
        assignedBy: HUMAN,
        at: AT,
      }),
    ).toThrow(/not a recognised Witness role/i);
  });

  it('refuses a member with no organisation membership at all', () => {
    expect(() =>
      assignRole({
        id: ASSIGNMENT_ID,
        userId: USER_ID,
        role: 'contributor',
        scope: organisationScope,
        membershipState: null,
        assignedBy: HUMAN,
        at: AT,
      }),
    ).toThrow(/membership in good standing/i);
  });

  it('refuses a member whose organisation membership is suspended or revoked', () => {
    for (const state of ['suspended', 'revoked'] as const) {
      expect(() =>
        assignRole({
          id: ASSIGNMENT_ID,
          userId: USER_ID,
          role: 'contributor',
          scope: organisationScope,
          membershipState: state,
          assignedBy: HUMAN,
          at: AT,
        }),
      ).toThrow(/membership in good standing/i);
    }
  });

  it('refuses a workspace-scoped role when the workspace membership itself is not in good standing', () => {
    expect(() =>
      assignRole({
        id: ASSIGNMENT_ID,
        userId: USER_ID,
        role: 'reviewer',
        scope: workspaceScope,
        membershipState: 'suspended',
        parentOrganisationMembershipState: 'active',
        assignedBy: HUMAN,
        at: AT,
      }),
    ).toThrow(/membership in good standing/i);
  });

  it('refuses a workspace-scoped role when the parent organisation membership has lapsed', () => {
    expect(() =>
      assignRole({
        id: ASSIGNMENT_ID,
        userId: USER_ID,
        role: 'reviewer',
        scope: workspaceScope,
        membershipState: 'active',
        parentOrganisationMembershipState: 'suspended',
        assignedBy: HUMAN,
        at: AT,
      }),
    ).toThrow(/organisation/i);
  });

  it('refuses a workspace-scoped role when no parent organisation membership state is given at all', () => {
    expect(() =>
      assignRole({
        id: ASSIGNMENT_ID,
        userId: USER_ID,
        role: 'reviewer',
        scope: workspaceScope,
        membershipState: 'active',
        assignedBy: HUMAN,
        at: AT,
      }),
    ).toThrow(/organisation/i);
  });

  it('changes an existing assignment to a different role', () => {
    const created = assignRole({
      id: ASSIGNMENT_ID,
      userId: USER_ID,
      role: 'contributor',
      scope: organisationScope,
      membershipState: 'active',
      assignedBy: HUMAN,
      at: AT,
    }).assignment;

    const changed = changeRoleAssignment(created, 'reviewer', HUMAN, new Date());

    expect(changed.assignment.role).toBe('reviewer');
    expect(changed.event.action).toBe('role_assignment.changed');
    expect(changed.event.metadata['from']).toBe('contributor');
    expect(changed.event.metadata['to']).toBe('reviewer');
  });

  it('refuses to change to an invalid role', () => {
    const created = assignRole({
      id: ASSIGNMENT_ID,
      userId: USER_ID,
      role: 'contributor',
      scope: organisationScope,
      membershipState: 'active',
      assignedBy: HUMAN,
      at: AT,
    }).assignment;

    expect(() => changeRoleAssignment(created, 'superuser', HUMAN, new Date())).toThrow(
      /not a recognised Witness role/i,
    );
  });

  it('refuses to "change" a role assignment to the role it already has — duplicate assignment prevention', () => {
    const created = assignRole({
      id: ASSIGNMENT_ID,
      userId: USER_ID,
      role: 'contributor',
      scope: organisationScope,
      membershipState: 'active',
      assignedBy: HUMAN,
      at: AT,
    }).assignment;

    expect(() => changeRoleAssignment(created, 'contributor', HUMAN, new Date())).toThrow(
      /already holds/i,
    );
  });

  it('removes an assignment, producing an audit event that names the role that was removed', () => {
    const created = assignRole({
      id: ASSIGNMENT_ID,
      userId: USER_ID,
      role: 'reviewer',
      scope: organisationScope,
      membershipState: 'active',
      assignedBy: HUMAN,
      at: AT,
    }).assignment;

    const event = removeRoleAssignment(created, HUMAN);

    expect(event.action).toBe('role_assignment.removed');
    expect(event.metadata['role']).toBe('reviewer');
  });
});

describe('external workspace collaboration (ADR-0028)', () => {
  const WORKSPACE_ID = toWorkspaceId('33333333-3333-4333-8333-333333333333');
  const USER_ID = toUserId('55555555-5555-4555-8555-555555555555');
  const INVITATION_ID = toWorkspaceInvitationId('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  const AT = new Date('2026-03-14T11:00:00Z');

  it('addExternalWorkspaceCollaborator grants active membership with no organisation membership check at all', () => {
    const outcome = addExternalWorkspaceCollaborator({
      id: toWorkspaceMembershipId('77777777-7777-4777-8777-777777777777'),
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      affiliationType: 'organisation',
      affiliationLabel: 'Fiji Teachers Association',
      viaInvitationId: INVITATION_ID,
      addedBy: HUMAN,
      at: AT,
    });

    expect(outcome.membership.state).toBe('active');
    expect(outcome.membership.affiliationType).toBe('organisation');
    expect(outcome.membership.affiliationLabel).toBe('Fiji Teachers Association');
    expect(outcome.membership.viaInvitationId).toBe(INVITATION_ID);
    expect(outcome.event.action).toBe('workspace_membership.created');
  });

  it('addExternalWorkspaceCollaborator refuses an unrecognised affiliation type', () => {
    expect(() =>
      addExternalWorkspaceCollaborator({
        id: toWorkspaceMembershipId('77777777-7777-4777-8777-777777777777'),
        workspaceId: WORKSPACE_ID,
        userId: USER_ID,
        affiliationType: 'employee',
        viaInvitationId: INVITATION_ID,
        addedBy: HUMAN,
        at: AT,
      }),
    ).toThrow(/not a recognised affiliation type/i);
  });

  it('the internal addWorkspaceMember path is unaffected: still requires organisation standing, and its output carries null affiliation fields', () => {
    const outcome = addWorkspaceMember({
      id: toWorkspaceMembershipId('77777777-7777-4777-8777-777777777777'),
      workspaceId: WORKSPACE_ID,
      userId: USER_ID,
      organisationMembershipState: 'active',
      addedBy: HUMAN,
      at: AT,
    });

    expect(outcome.membership.affiliationType).toBeNull();
    expect(outcome.membership.affiliationLabel).toBeNull();
    expect(outcome.membership.viaInvitationId).toBeNull();
  });

  it('assignExternalWorkspaceRole grants a workspace-scoped role with no membership or parent-organisation check', () => {
    const outcome = assignExternalWorkspaceRole({
      id: toRoleAssignmentId('88888888-8888-4888-8888-888888888888'),
      userId: USER_ID,
      role: 'reviewer',
      workspaceId: WORKSPACE_ID,
      viaInvitationId: INVITATION_ID,
      assignedBy: HUMAN,
      at: AT,
    });

    expect(outcome.assignment.role).toBe('reviewer');
    expect(outcome.assignment.scope).toEqual({ type: 'workspace', workspaceId: WORKSPACE_ID });
    expect(outcome.assignment.viaInvitationId).toBe(INVITATION_ID);
    expect(outcome.event.action).toBe('role_assignment.created');
    expect(outcome.event.metadata['viaInvitationId']).toBe(INVITATION_ID);
  });

  it('assignExternalWorkspaceRole refuses an invalid role, same as the internal path', () => {
    expect(() =>
      assignExternalWorkspaceRole({
        id: toRoleAssignmentId('88888888-8888-4888-8888-888888888888'),
        userId: USER_ID,
        role: 'superuser',
        workspaceId: WORKSPACE_ID,
        viaInvitationId: INVITATION_ID,
        assignedBy: HUMAN,
        at: AT,
      }),
    ).toThrow(/not a recognised Witness role/i);
  });

  it('the internal assignRole path is unaffected: its output carries a null viaInvitationId', () => {
    const outcome = assignRole({
      id: toRoleAssignmentId('88888888-8888-4888-8888-888888888888'),
      userId: USER_ID,
      role: 'contributor',
      scope: {
        type: 'organisation',
        organisationId: toOrganisationId('22222222-2222-4222-8222-222222222222'),
      },
      membershipState: 'active',
      assignedBy: HUMAN,
      at: AT,
    });

    expect(outcome.assignment.viaInvitationId).toBeNull();
  });

  it('an externally-granted role never resolves an organisation scope — it is structurally workspace-only', () => {
    const outcome = assignExternalWorkspaceRole({
      id: toRoleAssignmentId('88888888-8888-4888-8888-888888888888'),
      userId: USER_ID,
      role: 'admin',
      workspaceId: WORKSPACE_ID,
      viaInvitationId: INVITATION_ID,
      assignedBy: HUMAN,
      at: AT,
    });

    expect(outcome.assignment.scope.type).toBe('workspace');
    expect('organisationId' in outcome.assignment.scope).toBe(false);
  });
});

describe('identity link (Milestone 1.3, Authentication)', () => {
  const USER_ID = toUserId('55555555-5555-4555-8555-555555555555');
  const LINK_ID = toIdentityLinkId('99999999-9999-4999-8999-999999999999');
  const AT = new Date('2026-03-16T09:00:00Z');

  it('records the first link between a verified external identity and a Witness user', () => {
    const outcome = linkIdentity({
      id: LINK_ID,
      userId: USER_ID,
      provider: 'keycloak',
      providerSubject: 'a1b2c3',
      linkedBy: HUMAN,
      at: AT,
    });

    expect(outcome.link.provider).toBe('keycloak');
    expect(outcome.link.providerSubject).toBe('a1b2c3');
    expect(outcome.link.lastSignInAt).toEqual(AT);
    expect(outcome.event.action).toBe('identity_link.created');
  });

  it('records a subsequent sign-in without creating a new link', () => {
    const link = linkIdentity({
      id: LINK_ID,
      userId: USER_ID,
      provider: 'keycloak',
      providerSubject: 'a1b2c3',
      linkedBy: HUMAN,
      at: AT,
    }).link;

    const later = new Date('2026-03-17T09:00:00Z');
    const updated = recordSignIn(link, later);

    expect(updated.id).toBe(link.id);
    expect(updated.lastSignInAt).toEqual(later);
  });

  it('produces an audit event when an administrator removes a link', () => {
    const link = linkIdentity({
      id: LINK_ID,
      userId: USER_ID,
      provider: 'keycloak',
      providerSubject: 'a1b2c3',
      linkedBy: HUMAN,
      at: AT,
    }).link;

    const event = removeIdentityLink(link, HUMAN);
    expect(event.action).toBe('identity_link.removed');
    expect(event.metadata['provider']).toBe('keycloak');
  });
});

describe('provenance (P3)', () => {
  it('refuses a source with no label', () => {
    expect(() =>
      createSource({
        id: toSourceId(SOURCE.id),
        kind: 'meeting',
        label: '',
        occurredAt: new Date(),
      }),
    ).toThrow(/label/i);
  });

  it('refuses capture that precedes the source it captures', () => {
    expect(() =>
      createProvenance({
        source: SOURCE,
        capturedBy: HUMAN,
        capturedAt: new Date('2026-03-13T09:00:00Z'),
      }),
    ).toThrow(/before its source/i);
  });

  it('carries the consent grant when one is supplied', () => {
    const withConsent = createProvenance({
      source: SOURCE,
      capturedBy: HUMAN,
      capturedAt: new Date('2026-03-14T11:00:00Z'),
      consentGrantId: 'grant-123',
    });
    expect(withConsent.consentGrantId).toBe('grant-123');
  });
});

describe('capture', () => {
  it('always starts in draft — never as accepted', () => {
    const record = captured();
    expect(record.reviewState).toBe('draft');
    expect(isInstitutionalRecord(record)).toBe(false);
  });

  it('refuses an empty title', () => {
    expect(() =>
      captureRecord({
        id: toRecordId('44444444-4444-4444-8444-444444444444'),
        title: '  ',
        body: 'content',
        provenance: PROVENANCE,
        capturedAt: new Date(),
      }),
    ).toThrow(/title/i);
  });

  it('refuses empty content', () => {
    expect(() =>
      captureRecord({
        id: toRecordId('44444444-4444-4444-8444-444444444444'),
        title: 'A title',
        body: '   ',
        provenance: PROVENANCE,
        capturedAt: new Date(),
      }),
    ).toThrow(/content/i);
  });

  it('emits a capture audit intent that the caller cannot silently drop', () => {
    const outcome = captureRecord({
      id: toRecordId('44444444-4444-4444-8444-444444444444'),
      title: 'A title',
      body: 'Some content',
      provenance: PROVENANCE,
      capturedAt: new Date('2026-03-14T11:00:00Z'),
    });
    expect(outcome.event.action).toBe('record.captured');
    expect(outcome.event.metadata['sourceLabel']).toBe(SOURCE.label);
  });
});

describe('review state machine (P4)', () => {
  const at = new Date('2026-03-15T10:00:00Z');

  it('moves draft → in_review → confirmed', () => {
    const submitted = submitForReview(captured(), HUMAN, at).record;
    expect(submitted.reviewState).toBe('in_review');

    const confirmed = confirmRecord(submitted, HUMAN, at).record;
    expect(confirmed.reviewState).toBe('confirmed');
    expect(isInstitutionalRecord(confirmed)).toBe(true);
  });

  it('refuses to confirm straight from draft — review is not optional', () => {
    expect(() => confirmRecord(captured(), HUMAN, at)).toThrow(/Cannot move a record/i);
  });

  it('REFUSES CONFIRMATION BY A MODEL — this is principle P4 and it is the point', () => {
    const submitted = submitForReview(captured(), HUMAN, at).record;
    expect(() => confirmRecord(submitted, MODEL, at)).toThrow(/requires a human/i);
  });

  it('refuses correction and rejection by a model too', () => {
    const submitted = submitForReview(captured(), HUMAN, at).record;
    expect(() => correctRecord(submitted, MODEL, 'different text', at)).toThrow(
      /requires a human/i,
    );
    expect(() => rejectRecord(submitted, MODEL, 'wrong', at)).toThrow(/requires a human/i);
  });

  it('records a correction as a distinct state, preserving the correction-rate signal', () => {
    const submitted = submitForReview(captured(), HUMAN, at).record;
    const outcome = correctRecord(
      submitted,
      HUMAN,
      'The committee deferred maintenance to Q3.',
      at,
    );

    expect(outcome.record.reviewState).toBe('corrected');
    expect(outcome.record.body).toBe('The committee deferred maintenance to Q3.');
    expect(outcome.event.action).toBe('record.corrected');
    expect(isInstitutionalRecord(outcome.record)).toBe(true);
  });

  it('refuses a correction that changes nothing', () => {
    const submitted = submitForReview(captured(), HUMAN, at).record;
    expect(() => correctRecord(submitted, HUMAN, submitted.body, at)).toThrow(/must change/i);
  });

  it('refuses rejection with no reason', () => {
    const submitted = submitForReview(captured(), HUMAN, at).record;
    expect(() => rejectRecord(submitted, HUMAN, '  ', at)).toThrow(/reason/i);
  });

  it('allows a confirmed record to be reopened, with a reason', () => {
    const confirmed = confirmRecord(
      submitForReview(captured(), HUMAN, at).record,
      HUMAN,
      at,
    ).record;
    const reopened = reopenRecord(confirmed, HUMAN, 'New evidence from the March minutes.', at);

    expect(reopened.record.reviewState).toBe('in_review');
    expect(reopened.event.action).toBe('record.reopened');
    expect(reopened.event.metadata['reason']).toContain('New evidence');
  });

  it('refuses to reopen without a reason — this reverses an institutional decision', () => {
    const confirmed = confirmRecord(
      submitForReview(captured(), HUMAN, at).record,
      HUMAN,
      at,
    ).record;
    expect(() => reopenRecord(confirmed, HUMAN, '', at)).toThrow(/reason/i);
  });

  it('never mutates the record it was given', () => {
    const original = captured();
    submitForReview(original, HUMAN, at);
    expect(original.reviewState).toBe('draft');
  });

  it('exposes the permitted transitions so a UI need not hard-code them', () => {
    expect(permittedTransitions('draft')).toEqual(['in_review']);
    expect(permittedTransitions('in_review')).toContain('confirmed');
    expect(permittedTransitions('confirmed')).toEqual(['in_review']);
  });
});

describe('audit chain', () => {
  const recordId = toRecordId('44444444-4444-4444-8444-444444444444');

  const chain = (): AuditEvent[] => {
    const first = createAuditEvent(
      {
        id: toAuditEventId('55555555-5555-4555-8555-555555555551'),
        subjectType: 'record',
        subjectId: recordId,
        action: 'record.captured',
        actor: HUMAN,
        occurredAt: new Date('2026-03-14T11:00:00Z'),
        previousHash: null,
      },
      testHash,
    );

    const second = createAuditEvent(
      {
        id: toAuditEventId('55555555-5555-4555-8555-555555555552'),
        subjectType: 'record',
        subjectId: recordId,
        action: 'record.confirmed',
        actor: HUMAN,
        occurredAt: new Date('2026-03-15T11:00:00Z'),
        previousHash: first.hash,
        metadata: { from: 'in_review', to: 'confirmed' },
      },
      testHash,
    );

    return [first, second];
  };

  it('verifies an intact chain', () => {
    expect(verifyChain(chain(), testHash).valid).toBe(true);
  });

  it('detects an altered event', () => {
    const events = chain();
    const tampered = { ...events[1]!, action: 'record.rejected' as const };
    const result = verifyChain([events[0]!, tampered], testHash);

    expect(result.valid).toBe(false);
    expect(result.brokenAt).toBe(1);
    expect(result.reason).toMatch(/altered/i);
  });

  it('detects a removed event', () => {
    const events = chain();
    const result = verifyChain([events[1]!], testHash);

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/inserted, removed or reordered/i);
  });

  it('produces a stable hash regardless of metadata key order', () => {
    const base = {
      id: toAuditEventId('55555555-5555-4555-8555-555555555553'),
      subjectType: 'record',
      subjectId: recordId,
      action: 'record.confirmed' as const,
      actor: HUMAN,
      occurredAt: new Date('2026-03-15T11:00:00Z'),
      previousHash: null,
    };

    const a = createAuditEvent(
      { ...base, metadata: { to: 'confirmed', from: 'in_review' } },
      testHash,
    );
    const b = createAuditEvent(
      { ...base, metadata: { from: 'in_review', to: 'confirmed' } },
      testHash,
    );

    expect(a.hash).toBe(b.hash);
  });
});
