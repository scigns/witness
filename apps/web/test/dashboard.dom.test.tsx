// @vitest-environment jsdom
/**
 * Behavioural coverage for the authenticated home (`/`, `DashboardPage`) —
 * WEB-NEXT-01. Verifies product truth, not implementation trivia: the
 * signed-out splash shows exactly one sign-in path, an authenticated user
 * with no programmes sees an honest empty state (not a fabricated "getting
 * started" flow), and role-gated actions (Capture evidence) only appear for
 * roles that can actually capture.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CurrentUserView, CurrentUserWorkspaceView } from '@witness/contracts';

import type * as ApiModule from '@/lib/api';

const mockAuth: {
  status: 'loading' | 'authenticated' | 'unauthenticated' | 'suspended' | 'deactivated' | 'error';
  currentUser: CurrentUserView | null;
} = { status: 'unauthenticated', currentUser: null };

vi.mock('@/lib/auth', () => ({
  useAuth: () => ({
    status: mockAuth.status,
    currentUser: mockAuth.currentUser,
    errorMessage: null,
    refresh: vi.fn(async () => undefined),
    signOut: vi.fn(),
  }),
}));

// The real provider resolves the active workspace from `useAuth` above; only
// the router is stubbed.
vi.mock('next/navigation', () => ({ usePathname: () => '/activity' }));

vi.mock('@/lib/session', () => {
  // A stable reference, not a fresh literal per call: several pages depend
  // on `user` in an effect's dependency array, and a new object identity on
  // every render would retrigger those effects forever.
  const stableUser = { name: 'Test User', role: 'reader' as const };
  return { useSession: () => ({ user: stableUser, setUser: vi.fn(), ready: true }) };
});

const mockApi = {
  listRecords: vi.fn(async (..._args: unknown[]) => ({ records: [] })),
  listSessions: vi.fn(async (..._args: unknown[]) => ({ sessions: [] })),
};

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, ...mockApi } };
});

const { default: DashboardPage } = await import('@/app/activity/page');
const { WorkspaceContextProvider } = await import('@/lib/workspace-context');

function renderDashboard() {
  return render(
    <WorkspaceContextProvider>
      <DashboardPage />
    </WorkspaceContextProvider>,
  );
}

function workspace(
  id: string,
  name: string,
  role: CurrentUserWorkspaceView['role'],
): CurrentUserWorkspaceView {
  return {
    id,
    name,
    role,
    organisationId: 'org-1',
    organisationName: 'Org One',
    description: null,
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    affiliationType: null,
    affiliationLabel: null,
    accessExpiresAt: null,
  };
}

function baseUser(overrides: Partial<CurrentUserView> = {}): CurrentUserView {
  return {
    id: 'user-1',
    displayName: 'Mele Tupou',
    email: 'mele@example.org',
    bio: null,
    accountState: 'active',
    organisations: [],
    workspaces: [],
    ...overrides,
  } as CurrentUserView;
}

afterEach(() => {
  cleanup();
  mockApi.listRecords.mockClear();
  mockApi.listSessions.mockClear();
  window.localStorage.clear();
});

describe('DashboardPage — signed out', () => {
  it('shows exactly one sign-in path and no product data', () => {
    mockAuth.status = 'unauthenticated';
    mockAuth.currentUser = null;

    renderDashboard();

    expect(screen.getByRole('link', { name: /sign in to witness/i })).toHaveAttribute(
      'href',
      '/signin',
    );
    expect(screen.queryByText(/welcome back/i)).not.toBeInTheDocument();
  });
});

describe('DashboardPage — signed in, no programmes', () => {
  it('shows an honest empty state and no capture CTA', async () => {
    mockAuth.status = 'authenticated';
    mockAuth.currentUser = baseUser({ workspaces: [] });

    renderDashboard();

    expect(await screen.findByText(/no programs assigned yet/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /capture evidence/i })).not.toBeInTheDocument();
  });
});

describe('DashboardPage — signed in, with a capture-capable programme', () => {
  it('shows the programme and a role-gated capture CTA', async () => {
    mockAuth.status = 'authenticated';
    mockAuth.currentUser = baseUser({
      workspaces: [workspace('ws-1', 'Coastal Resilience Programme', 'contributor')],
    });

    renderDashboard();

    expect(
      await screen.findByRole('link', { name: /coastal resilience programme/i }),
    ).toHaveAttribute('href', '/workspaces/ws-1');
    const captureLinks = screen.getAllByRole('link', { name: /capture evidence/i });
    expect(captureLinks.length).toBeGreaterThan(0);
    for (const link of captureLinks) {
      expect(link).toHaveAttribute('href', '/workspaces/ws-1/records/new');
    }
  });
});

describe('DashboardPage — signed in, reader-only role', () => {
  it('does not offer a capture CTA the role cannot use', async () => {
    mockAuth.status = 'authenticated';
    mockAuth.currentUser = baseUser({
      workspaces: [workspace('ws-2', 'Community Listening', 'reader')],
    });

    renderDashboard();

    await screen.findByRole('link', { name: /community listening/i });
    expect(screen.queryByRole('link', { name: /capture evidence/i })).not.toBeInTheDocument();
  });
});

describe('DashboardPage — several workspaces', () => {
  it('asks for content from the active workspace only', async () => {
    mockAuth.status = 'authenticated';
    mockAuth.currentUser = baseUser({
      workspaces: [workspace('ws-1', 'First', 'reviewer'), workspace('ws-2', 'Second', 'reader')],
    });
    window.localStorage.setItem('witness.activeWorkspace.user-1', 'ws-2');

    renderDashboard();

    await screen.findByText(/next step in second/i);
    expect(mockApi.listRecords.mock.calls).toEqual([['ws-2', expect.anything()]]);
    expect(mockApi.listSessions.mock.calls).toEqual([['ws-2', expect.anything()]]);
  });

  it('asks for nothing until one is chosen', async () => {
    mockAuth.status = 'authenticated';
    mockAuth.currentUser = baseUser({
      workspaces: [workspace('ws-1', 'First', 'reviewer'), workspace('ws-2', 'Second', 'reader')],
    });

    renderDashboard();

    await screen.findByText(/choose a workspace to see what needs a next step/i);
    expect(mockApi.listRecords).not.toHaveBeenCalled();
    expect(mockApi.listSessions).not.toHaveBeenCalled();
  });
});
