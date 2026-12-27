// @vitest-environment jsdom
/**
 * The active workspace (ADR-0035): which one the interface says you are in,
 * what it does when that one goes away, and where switching leads.
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CurrentUserView, CurrentUserWorkspaceView } from '@witness/contracts';

const mock = vi.hoisted(() => ({
  pathname: '/activity',
  currentUser: null as unknown,
  refresh: vi.fn(async () => undefined),
  push: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => mock.pathname,
  useRouter: () => ({ push: mock.push }),
}));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    currentUser: mock.currentUser,
    errorMessage: null,
    refresh: mock.refresh,
    signOut: vi.fn(),
  }),
}));
vi.mock('@/lib/session', () => {
  const user = { name: 'Test User', role: 'reader' as const };
  return { useSession: () => ({ user, setUser: vi.fn(), ready: true }) };
});

const { WorkspaceContextProvider, switchPath, workspaceIdFromPath } =
  await import('@/lib/workspace-context');
const { WorkspaceSwitcher } = await import('@/components/workspace-switcher');
const { WorkspaceBoundary } = await import('@/components/workspace-boundary');

function workspace(
  id: string,
  overrides: Partial<CurrentUserWorkspaceView> = {},
): CurrentUserWorkspaceView {
  return {
    id,
    name: `Workspace ${id}`,
    organisationId: 'org-1',
    organisationName: 'Org One',
    description: null,
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    role: 'contributor',
    personal: false,
    affiliationType: null,
    affiliationLabel: null,
    accessExpiresAt: null,
    ...overrides,
  };
}

function signIn(
  workspaces: CurrentUserWorkspaceView[],
  id = 'user-1',
  personalAccess: CurrentUserView['personalAccess'] = 'open',
) {
  mock.currentUser = {
    id,
    displayName: 'Mele',
    organisations: [],
    workspaces,
    personalAccess,
  } as unknown as CurrentUserView;
}

const tree = () => (
  <WorkspaceContextProvider>
    <WorkspaceSwitcher />
    <WorkspaceBoundary>
      <p>page content</p>
    </WorkspaceBoundary>
  </WorkspaceContextProvider>
);

const trigger = () => screen.getByRole('button', { name: /switch workspace/i });

beforeEach(() => {
  mock.pathname = '/activity';
  mock.refresh.mockClear();
  window.localStorage.clear();
});
afterEach(cleanup);

describe('choosing the active workspace', () => {
  it('follows the address, and remembers it for pages outside any workspace', () => {
    signIn([workspace('a'), workspace('b')]);
    mock.pathname = '/workspaces/b/sessions';
    const view = render(tree());
    expect(trigger()).toHaveTextContent('Workspace b');

    mock.pathname = '/activity';
    view.rerender(tree());
    expect(trigger()).toHaveTextContent('Workspace b');
  });

  it('does not guess between several workspaces, but uses the only one', () => {
    signIn([workspace('a'), workspace('b')]);
    const view = render(tree());
    expect(trigger()).toHaveTextContent('Choose a workspace');
    view.unmount();

    signIn([workspace('a')]);
    render(tree());
    expect(trigger()).toHaveTextContent('Workspace a');
  });

  it('ignores a remembered workspace that is no longer available, or was someone else’s', () => {
    window.localStorage.setItem('witness.activeWorkspace.user-1', 'gone');
    window.localStorage.setItem('witness.activeWorkspace.user-2', 'a');
    signIn([workspace('a'), workspace('b')]);
    render(tree());
    expect(trigger()).toHaveTextContent('Choose a workspace');
  });
});

describe('losing access', () => {
  it('removes the page once a refreshed check still does not list the workspace', async () => {
    signIn([workspace('a'), workspace('b')]);
    mock.pathname = '/workspaces/a/records';
    const view = render(tree());
    expect(screen.getByText('page content')).toBeInTheDocument();

    signIn([workspace('b')]);
    view.rerender(tree());

    expect(await screen.findByRole('alert')).toHaveTextContent(/isn’t available to you/i);
    expect(mock.refresh).toHaveBeenCalledOnce();
    expect(screen.queryByText('page content')).not.toBeInTheDocument();
    // It must not quietly become the other workspace.
    expect(trigger()).toHaveTextContent('Not available to you');
  });

  it('does not reject a workspace joined a moment ago', async () => {
    signIn([workspace('a')]);
    mock.pathname = '/workspaces/new-one';
    mock.refresh.mockImplementationOnce(async () => {
      signIn([workspace('a'), workspace('new-one')]);
      return undefined;
    });
    const view = render(tree());
    await waitFor(() => expect(mock.refresh).toHaveBeenCalled());
    view.rerender(tree());

    await waitFor(() => expect(trigger()).toHaveTextContent('Workspace new-one'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('the switcher', () => {
  it('groups by organisation and links to the same section elsewhere, never the same item', async () => {
    signIn([
      workspace('a'),
      workspace('b', { organisationId: 'org-2', organisationName: 'Org Two', role: 'reviewer' }),
      workspace('c', { role: null }),
    ]);
    mock.pathname = '/workspaces/a/records/record-in-a';
    render(tree());
    await userEvent.click(trigger());

    const menu = screen.getByRole('navigation', { name: /switch workspace/i });
    expect(within(menu).getByText('Org Two')).toBeVisible();
    expect(within(menu).getByRole('link', { name: /workspace b.*reviewer/i })).toHaveAttribute(
      'href',
      '/workspaces/b/records',
    );
    expect(within(menu).getByRole('link', { current: true })).toHaveTextContent('Workspace a');
    expect(within(menu).queryByRole('link', { name: /workspace c/i })).not.toBeInTheDocument();

    await userEvent.keyboard('{Escape}');
    expect(menu).not.toBeVisible();
    expect(trigger()).toHaveFocus();
  });

  it('offers a personal workspace once, and never shows it as an organisation', async () => {
    signIn([workspace('a')]);
    const { unmount } = render(tree());
    await userEvent.click(screen.getByRole('button', { name: /switch workspace/iu }));
    expect(screen.getByRole('button', { name: 'Create my personal workspace' })).toBeTruthy();
    unmount();

    signIn([
      workspace('a'),
      workspace('p', { name: 'Personal', personal: true, organisationId: 'own' }),
    ]);
    render(tree());
    await userEvent.click(screen.getByRole('button', { name: /switch workspace/iu }));
    expect(screen.queryByRole('button', { name: 'Create my personal workspace' })).toBeNull();
    expect(screen.getByText('Yours alone')).toBeTruthy();
  });

  it('sends someone with only a work sign-in to set up a personal one first', async () => {
    signIn([workspace('a')], 'user-1', 'set_up_personal_sign_in');
    render(tree());
    await userEvent.click(screen.getByRole('button', { name: /switch workspace/iu }));
    expect(screen.queryByRole('button', { name: 'Create my personal workspace' })).toBeNull();
    const link = screen.getByRole('link', { name: 'set up a personal sign-in' });
    expect(link.getAttribute('href')).toBe('/profile');
  });

  it('says who the person is here and when their access ends', () => {
    signIn([
      workspace('a', {
        role: 'reviewer',
        affiliationType: 'organisation',
        affiliationLabel: 'Fiji Teachers Association',
        // Midnight local time on 1 July: 30 June is the last day of access.
        accessExpiresAt: new Date(2027, 6, 1).toISOString(),
      }),
    ]);
    render(tree());
    expect(screen.getByText('Fiji Teachers Association')).toBeInTheDocument();
    expect(screen.getByText(/last day of access/i)).toHaveTextContent(/30/);
  });
});

describe('paths', () => {
  it.each([
    ['/workspaces/a/records', 'a'],
    ['/workspaces/a', 'a'],
    ['/workspaces/new', null],
    ['/workspaces', null],
    ['/organisations/a', null],
  ])('%s is in workspace %s', (path, id) => {
    expect(workspaceIdFromPath(path)).toBe(id);
  });

  it('drops role-specific sections when switching', () => {
    expect(switchPath('/workspaces/a/manage', 'b')).toBe('/workspaces/b');
    expect(switchPath('/workspaces/a/sessions/s1/evidence', 'b')).toBe('/workspaces/b/sessions');
    expect(switchPath('/activity', 'b')).toBe('/workspaces/b');
  });
});
