/**
 * `RoleResolutionService.scopedGrantTiers` is the part of Milestone 1.4
 * (Authorisation hardening) that closes the fail-closed gap left open since
 * Authentication (Milestone 1.3): an `admin` `RoleAssignment` scoped to one
 * organisation or workspace must grant the `admin` tier *there*, and nowhere
 * else — not in a sibling organisation, not in a workspace that merely
 * shares a name, not without a membership row backing it.
 */

import { describe, expect, it } from 'vitest';

import type { PrismaService } from '../infrastructure/prisma.service.js';
import { RoleResolutionService } from './role-resolution.service.js';
import { REACHES_ALL } from '../../test/one-sign-in.js';

const USER_1 = 'user-1';
const ORG_1 = 'org-1';
const ORG_2 = 'org-2';
const WORKSPACE_1 = 'workspace-1';
const WORKSPACE_2 = 'workspace-2';

function fakePrisma(options: {
  roleAssignments?: { role: string; organisationId: string | null; workspaceId: string | null }[];
  organisationMemberships?: { organisationId: string; state: string }[];
  workspaceMemberships?: {
    workspaceId: string;
    state: string;
    expiresAt?: Date;
    /** `null` for an internal member; external unless stated. */
    affiliationType?: string | null;
  }[];
  workspaces?: { id: string; organisationId: string }[];
}) {
  const roleAssignments = options.roleAssignments ?? [];
  const organisationMemberships = options.organisationMemberships ?? [];
  const workspaceMemberships = options.workspaceMemberships ?? [];
  const workspaces = options.workspaces ?? [{ id: WORKSPACE_1, organisationId: ORG_1 }];

  const directRow = (m: (typeof workspaceMemberships)[number]) => ({
    state: m.state,
    expiresAt: m.expiresAt ?? null,
    affiliationType: m.affiliationType === undefined ? 'independent' : m.affiliationType,
  });

  const prisma = {
    roleAssignment: {
      findMany: async ({
        where,
      }: {
        where: { userId: string; organisationId?: string; workspaceId?: string };
      }) =>
        roleAssignments.filter(
          (a) =>
            (where.organisationId === undefined || a.organisationId === where.organisationId) &&
            (where.workspaceId === undefined || a.workspaceId === where.workspaceId),
        ),
    },
    organisationMembership: {
      findUnique: async ({
        where,
      }: {
        where: { organisationId_userId: { organisationId: string; userId: string } };
      }) => {
        const m = organisationMemberships.find(
          (om) => om.organisationId === where.organisationId_userId.organisationId,
        );
        return m === undefined
          ? null
          : { state: m.state, identityLinkId: null, organisation: { personalOwnerId: null } };
      },
      // `globalGrantTiers` batches its good-standing check rather than asking
      // per assignment, so the double needs both shapes.
      findMany: async ({ where }: { where: { organisationId: { in: string[] } } }) =>
        organisationMemberships
          .filter((om) => where.organisationId.in.includes(om.organisationId))
          .map((om) => ({
            organisationId: om.organisationId,
            state: om.state,
            organisation: { personalOwnerId: null },
          })),
    },
    workspaceMembership: {
      findUnique: async ({
        where,
      }: {
        where: { workspaceId_userId: { workspaceId: string; userId: string } };
      }) => {
        const m = workspaceMemberships.find(
          (wm) => wm.workspaceId === where.workspaceId_userId.workspaceId,
        );
        return m === undefined ? null : directRow(m);
      },
      findMany: async ({ where }: { where: { workspaceId: { in: string[] } } }) =>
        workspaceMemberships
          .filter((wm) => where.workspaceId.in.includes(wm.workspaceId))
          .map((wm) => ({
            workspaceId: wm.workspaceId,
            state: wm.state,
            ...directRow(wm),
            workspace: {
              organisation: {
                personalOwnerId: null,
                memberships: organisationMemberships.filter(
                  (om) =>
                    om.organisationId ===
                    workspaces.find((w) => w.id === wm.workspaceId)?.organisationId,
                ),
              },
            },
          })),
    },
    workspace: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const w = workspaces.find((ws) => ws.id === where.id);
        return w === undefined
          ? null
          : { organisationId: w.organisationId, organisation: { personalOwnerId: null } };
      },
    },
  };

  return prisma as unknown as PrismaService;
}

describe('RoleResolutionService.scopedGrantTiers — organisation scope', () => {
  it('grants the admin tier for an admin RoleAssignment backed by an active membership', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [{ organisationId: ORG_1, state: 'active' }],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'organisation',
        organisationId: ORG_1,
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual(['admin']);
  });

  it('ATTACK — an admin RoleAssignment in one organisation grants nothing in a sibling organisation', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [
        { organisationId: ORG_1, state: 'active' },
        { organisationId: ORG_2, state: 'active' },
      ],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'organisation',
        organisationId: ORG_2,
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual([]);
  });

  it('ATTACK — a role assignment with no backing membership grants nothing, even though the assignment row exists', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'organisation',
        organisationId: ORG_1,
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual([]);
  });

  it('ATTACK — a suspended membership revokes the grant even though the role assignment row still exists', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'reviewer', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [{ organisationId: ORG_1, state: 'suspended' }],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'organisation',
        organisationId: ORG_1,
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual([]);
  });
});

describe('RoleResolutionService.scopedGrantTiers — workspace scope', () => {
  it('grants the tier from a direct workspace-scoped role assignment', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'reviewer', organisationId: null, workspaceId: WORKSPACE_1 }],
      workspaceMemberships: [{ workspaceId: WORKSPACE_1, state: 'active' }],
      workspaces: [{ id: WORKSPACE_1, organisationId: ORG_1 }],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'workspace',
        workspaceId: WORKSPACE_1,
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual(['reviewer']);
  });

  it('cascades an organisation admin role down to the workspaces under that organisation', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [{ organisationId: ORG_1, state: 'active' }],
      workspaces: [{ id: WORKSPACE_1, organisationId: ORG_1 }],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'workspace',
        workspaceId: WORKSPACE_1,
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual(['admin']);
  });

  it('ATTACK — an organisation admin role does not cascade into a workspace under a different organisation', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [{ organisationId: ORG_1, state: 'active' }],
      workspaces: [{ id: WORKSPACE_2, organisationId: ORG_2 }],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'workspace',
        workspaceId: WORKSPACE_2,
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual([]);
  });

  it('ATTACK — a workspace-scoped role assignment in one workspace grants nothing in a sibling workspace under the same organisation', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: null, workspaceId: WORKSPACE_1 }],
      workspaceMemberships: [
        { workspaceId: WORKSPACE_1, state: 'active' },
        { workspaceId: WORKSPACE_2, state: 'active' },
      ],
      workspaces: [
        { id: WORKSPACE_1, organisationId: ORG_1 },
        { id: WORKSPACE_2, organisationId: ORG_1 },
      ],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'workspace',
        workspaceId: WORKSPACE_2,
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual([]);
  });

  it('unions a direct workspace role with a parent-organisation role when both are held', async () => {
    const prisma = fakePrisma({
      roleAssignments: [
        { role: 'reviewer', organisationId: null, workspaceId: WORKSPACE_1 },
        { role: 'contributor', organisationId: ORG_1, workspaceId: null },
      ],
      workspaceMemberships: [{ workspaceId: WORKSPACE_1, state: 'active' }],
      organisationMemberships: [{ organisationId: ORG_1, state: 'active' }],
      workspaces: [{ id: WORKSPACE_1, organisationId: ORG_1 }],
    });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'workspace',
        workspaceId: WORKSPACE_1,
      },
      REACHES_ALL,
    );

    expect(new Set(tiers)).toEqual(new Set(['reviewer', 'contributor']));
  });

  it('returns nothing for a workspace that does not exist', async () => {
    const prisma = fakePrisma({ workspaces: [] });
    const service = new RoleResolutionService(prisma);

    const tiers = await service.scopedGrantTiers(
      USER_1,
      {
        type: 'workspace',
        workspaceId: 'ghost',
      },
      REACHES_ALL,
    );

    expect(tiers).toEqual([]);
  });
});

describe('globalGrantTiers', () => {
  it('an organisation-scoped admin assignment never grants the global admin tier', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [{ organisationId: ORG_1, state: 'active' }],
    });
    const service = new RoleResolutionService(prisma);

    expect(await service.globalGrantTiers(USER_1, REACHES_ALL)).not.toContain('admin');
  });

  it('a platform-scope admin assignment grants the global admin tier — organisation:create and user:create become reachable', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: null, workspaceId: null }],
    });
    const service = new RoleResolutionService(prisma);

    expect(await service.globalGrantTiers(USER_1, REACHES_ALL)).toEqual(['admin']);
  });

  it('a platform-scope admin assignment needs no backing membership — there is no scope to hold membership in', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: null, workspaceId: null }],
      organisationMemberships: [],
      workspaceMemberships: [],
    });
    const service = new RoleResolutionService(prisma);

    expect(await service.globalGrantTiers(USER_1, REACHES_ALL)).toEqual(['admin']);
  });

  it('counts an admin assignment as reader, so an organisation administrator is not locked out of the membership-filtered lists', async () => {
    // Before this, an admin-only user held no global tier at all and was
    // denied organisation:read / workspace:read / record:read — the endpoints
    // that return only their own memberships, and every UI picker built on
    // them. Only a real signed-in session reaches this path; the development
    // header resolves a flat global tier instead.
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [{ organisationId: ORG_1, state: 'active' }],
    });
    const service = new RoleResolutionService(prisma);

    expect(await service.globalGrantTiers(USER_1, REACHES_ALL)).toEqual(['reader']);
  });

  it('ATTACK — an admin assignment with no backing membership in good standing grants nothing globally', async () => {
    const prisma = fakePrisma({
      roleAssignments: [{ role: 'admin', organisationId: ORG_1, workspaceId: null }],
      organisationMemberships: [{ organisationId: ORG_1, state: 'suspended' }],
    });
    const service = new RoleResolutionService(prisma);

    expect(await service.globalGrantTiers(USER_1, REACHES_ALL)).toEqual([]);
  });

  it('a user with no role assignments anywhere holds no global tier', async () => {
    const prisma = fakePrisma({ roleAssignments: [], organisationMemberships: [] });
    const service = new RoleResolutionService(prisma);

    expect(await service.globalGrantTiers(USER_1, REACHES_ALL)).toEqual([]);
  });
});

describe('RoleResolutionService — time-limited workspace membership', () => {
  const withEndDate = (expiresAt: Date) =>
    new RoleResolutionService(
      fakePrisma({
        roleAssignments: [{ role: 'reviewer', organisationId: null, workspaceId: WORKSPACE_1 }],
        workspaceMemberships: [{ workspaceId: WORKSPACE_1, state: 'active', expiresAt }],
      }),
    );
  const scope = { type: 'workspace' as const, workspaceId: WORKSPACE_1 };

  it('grants the role until the end date', async () => {
    const service = withEndDate(new Date(Date.now() + 60_000));
    expect(await service.scopedGrantTiers(USER_1, scope, REACHES_ALL)).toEqual(['reviewer']);
    expect(await service.globalGrantTiers(USER_1, REACHES_ALL)).toEqual(['reviewer']);
  });

  it('ATTACK — grants nothing once it has passed, though the row still says active', async () => {
    const service = withEndDate(new Date(Date.now() - 1));
    expect(await service.scopedGrantTiers(USER_1, scope, REACHES_ALL)).toEqual([]);
    expect(await service.globalGrantTiers(USER_1, REACHES_ALL)).toEqual([]);
  });
});

describe('RoleResolutionService — a direct restriction overrides an inherited role (ADR-0035)', () => {
  const scope = { type: 'workspace' as const, workspaceId: WORKSPACE_1 };
  const PAST = new Date(Date.now() - 1);
  const withDirect = (workspaceMemberships: { state: string; expiresAt?: Date }[]) =>
    new RoleResolutionService(
      fakePrisma({
        roleAssignments: [
          { role: 'admin', organisationId: ORG_1, workspaceId: null },
          { role: 'reviewer', organisationId: null, workspaceId: WORKSPACE_1 },
        ],
        organisationMemberships: [{ organisationId: ORG_1, state: 'active' }],
        workspaceMemberships: workspaceMemberships.map((m) => ({ workspaceId: WORKSPACE_1, ...m })),
      }),
    );

  it.each([
    ['suspended', { state: 'suspended' }],
    ['revoked', { state: 'revoked' }],
    ['expired', { state: 'active', expiresAt: PAST }],
  ])('ATTACK — %s closes the workspace even to an organisation administrator', async (_n, m) => {
    expect(await withDirect([m]).scopedGrantTiers(USER_1, scope, REACHES_ALL)).toEqual([]);
  });

  it('leaves the organisation scope itself untouched', async () => {
    const service = withDirect([{ state: 'revoked' }]);
    expect(
      await service.scopedGrantTiers(
        USER_1,
        { type: 'organisation', organisationId: ORG_1 },
        REACHES_ALL,
      ),
    ).toEqual(['admin']);
  });

  it('no direct membership is not a restriction, and a usable one combines both roles', async () => {
    expect(await withDirect([]).scopedGrantTiers(USER_1, scope, REACHES_ALL)).toEqual(['admin']);
    expect(
      (await withDirect([{ state: 'active' }]).scopedGrantTiers(USER_1, scope, REACHES_ALL)).sort(),
    ).toEqual(['admin', 'reviewer']);
  });

  it('ATTACK — a workspace named beside an organisation it does not belong to grants nothing', async () => {
    const service = withDirect([]);
    expect(
      await service.scopedGrantTiers(
        USER_1,
        { ...scope, withinOrganisationId: ORG_2 },
        REACHES_ALL,
      ),
    ).toEqual([]);
    expect(
      await service.scopedGrantTiers(
        USER_1,
        { ...scope, withinOrganisationId: ORG_1 },
        REACHES_ALL,
      ),
    ).toEqual(['admin']);
  });
});

describe('RoleResolutionService — access derived from an organisation membership', () => {
  const resolve = (organisationState: string | null, affiliationType: string | null) => {
    const service = new RoleResolutionService(
      fakePrisma({
        roleAssignments: [{ role: 'contributor', organisationId: null, workspaceId: WORKSPACE_1 }],
        workspaceMemberships: [{ workspaceId: WORKSPACE_1, state: 'active', affiliationType }],
        organisationMemberships:
          organisationState === null ? [] : [{ organisationId: ORG_1, state: organisationState }],
      }),
    );
    return Promise.all([
      service.scopedGrantTiers(
        USER_1,
        { type: 'workspace', workspaceId: WORKSPACE_1 },
        REACHES_ALL,
      ),
      service.globalGrantTiers(USER_1, REACHES_ALL),
    ]);
  };

  it('an internal member has access while the organisation membership stands', async () => {
    expect(await resolve('active', null)).toEqual([['contributor'], ['contributor']]);
  });

  it.each(['suspended', 'revoked', null])(
    'ATTACK — an internal member reaches nothing once it is %s',
    async (state) => {
      expect(await resolve(state, null)).toEqual([[], []]);
    },
  );

  it.each(['suspended', 'revoked', null])(
    'an external collaborator is judged on their own membership when it is %s',
    async (state) => {
      expect(await resolve(state, 'independent')).toEqual([['contributor'], ['contributor']]);
    },
  );
});
