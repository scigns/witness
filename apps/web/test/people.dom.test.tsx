// @vitest-environment jsdom
/**
 * How people are presented on the workspace home, the People page and their own
 * profile: who counts as taking part, and that nobody's own words can pass for
 * their account name or an assigned role.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { act, Suspense, type ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { WorkspaceMembershipView } from '@witness/contracts';

import type * as ApiModule from '@/lib/api';

vi.mock('@/lib/session', () => {
  const user = { name: 'Test User', role: 'admin' as const };
  return { useSession: () => ({ user, setUser: vi.fn(), ready: true }) };
});
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ currentUser: null }) }));
vi.mock('@/lib/workspace-context', () => ({
  useWorkspaceContext: () => ({ active: { id: 'w-1', name: 'River Program', role: 'reader' } }),
}));
vi.mock('@/components/onboarding', () => ({
  OnboardingOverlay: () => null,
  useOnboardingVisible: () => [false, vi.fn()],
}));
vi.mock('@/components/program-nav', () => ({ ProgramNav: () => null }));

function member(
  id: string,
  userDisplayName: string,
  overrides: Partial<WorkspaceMembershipView> = {},
): WorkspaceMembershipView {
  return {
    id,
    workspaceId: 'w-1',
    userId: `u-${id}`,
    userEmail: `${id}@example.org`,
    userDisplayName,
    userBio: null,
    profile: null,
    current: true,
    state: 'active',
    expiresAt: null,
    expired: false,
    organisationAccessEnded: false,
    permittedActions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const RENAMED = member('ana', 'Ana Verified', {
  profile: {
    displayName: 'Trustee Ana',
    title: 'Administrator',
    department: null,
    affiliation: 'Harbour Trust',
  },
});
const FORMER = [
  member('sus', 'Sione Suspended', { current: false, state: 'suspended' }),
  member('exp', 'Elena Expired', { current: false, expired: true }),
  member('off', 'Omar Offboarded', { current: false, organisationAccessEnded: true }),
];

let memberships: WorkspaceMembershipView[] = [];
const getRole = vi.fn(async (_workspace: string, membershipId: string) => ({
  membershipId,
  role: 'reader',
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      getWorkspace: async () => ({
        id: 'w-1',
        name: 'River Program',
        organisationId: 'o-1',
        description: null,
        status: 'active',
        version: 1,
      }),
      listOrganisations: async () => ({ organisations: [] }),
      listSessions: async () => ({ sessions: [] }),
      listWorkspaceMemberships: async () => ({ memberships }),
      getWorkspaceRoleAssignment: (workspace: string, id: string) => getRole(workspace, id),
      getWorkspaceProfile: async () => ({
        workspaceId: 'w-1',
        accountDisplayName: 'Ana Verified',
        displayName: 'Trustee Ana',
        title: 'Administrator',
        department: null,
        affiliation: null,
        responsibility: null,
        qualifications: null,
        contact: null,
      }),
    },
  };
});

const { default: PeoplePage } = await import('@/app/workspaces/[id]/people/page');
const { default: HomePage } = await import('@/app/workspaces/[id]/page');
const { default: ProfilePage } = await import('@/app/workspaces/[id]/profile/page');

async function open(Page: ComponentType<{ params: Promise<{ id: string }> }>): Promise<void> {
  const params = Promise.resolve({ id: 'w-1' });
  await act(async () => {
    render(
      <Suspense>
        <Page params={params} />
      </Suspense>,
    );
  });
}

afterEach(() => {
  cleanup();
  getRole.mockClear();
});

describe.each([
  ['workspace home', HomePage],
  ['People page', PeoplePage],
])('people on the %s', (_name, Page) => {
  it('shows only those with access now', async () => {
    memberships = [RENAMED, ...FORMER];
    await open(Page);
    await screen.findByText('Trustee Ana');
    for (const former of FORMER) expect(screen.queryByText(former.userDisplayName)).toBeNull();
  });

  it('says so when nobody has access now', async () => {
    memberships = FORMER;
    await open(Page);
    await screen.findByText('No one is taking part at present');
  });

  it('always shows the account name in full, and marks a title as self-described', async () => {
    memberships = [RENAMED];
    await open(Page);
    const account = await screen.findByText('Account name: Ana Verified');
    expect(account.className).not.toContain('truncate');
    const own = screen.getByText('Self-described').parentElement as HTMLElement;
    expect(own.textContent).toContain('Administrator · Harbour Trust');
  });
});

describe('People page', () => {
  it('shows the assigned role apart from the title, and asks for no former member’s role', async () => {
    memberships = [RENAMED, ...FORMER];
    await open(PeoplePage);
    const role = (await screen.findByText(/^Assigned role/u)) as HTMLElement;
    await waitFor(() => expect(role.textContent).toContain('Read-only'));
    expect(role.textContent).not.toContain('Administrator');
    expect(getRole.mock.calls.map(([, id]) => id)).toEqual(['ana']);
  });
});

describe('My profile here', () => {
  it('tells the owner who sees what, beside their real name and role', async () => {
    await open(ProfilePage);
    const shown = await screen.findByRole('group', { name: 'Shown to administrators' });
    const mine = screen.getByRole('group', { name: 'Only you see these' });
    for (const label of ['Name to use here', 'Title', 'Department', 'Affiliation']) {
      within(shown).getByLabelText(label);
    }
    for (const label of [/responsibility/u, /qualifications/u, /Contact/u]) {
      within(mine).getByLabelText(label);
    }
    screen.getByText('Ana Verified');
    expect(screen.getByText(/^Role assigned to you here/u).textContent).toContain('Read-only');
  });
});
