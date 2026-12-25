// @vitest-environment jsdom
/** Who is offered an organisation's data, and what they are told it leaves out. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import OrganisationPage from '@/app/organisations/[id]/page';
import { api } from '@/lib/api';

const account = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ currentUser: { organisations: [{ id: 'org', role: account.role }] } }),
}));
vi.mock('@/lib/session', () => {
  const user = { name: 'Ana', role: 'admin' };
  return { useSession: () => ({ user, ready: true }) };
});
vi.mock('next/navigation', () => ({ usePathname: () => '/organisations/org' }));

const NAME = 'Download this organisation’s data';
const params = Promise.resolve({ id: 'org' });
const open = async () => {
  await act(async () => {
    render(<OrganisationPage params={params} />);
    await params;
  });
  await screen.findByText('Storage');
};

describe('organisation data export', () => {
  beforeEach(() => {
    vi.spyOn(api, 'listOrganisations').mockResolvedValue({
      organisations: [{ id: 'org', name: 'Org' }],
    } as never);
    for (const method of [
      'getOrganisationStorage',
      'getOrganisationUsage',
      'listWorkspaces',
      'listPendingOrganisationInvitations',
    ] as const) {
      vi.spyOn(api, method).mockRejectedValue(new Error('not needed here'));
    }
    URL.createObjectURL = vi.fn(() => 'blob:copy');
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('is offered to an administrator, with its limits said first', async () => {
    account.role = 'admin';
    const saved = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const fetched = vi.spyOn(api, 'exportOrganisation').mockResolvedValue(new Blob(['zip']));
    await open();

    expect(screen.getByText(/Of deleted items, only the history is/u)).toBeTruthy();
    expect(screen.getByText(/do not now agree to your own use/u)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: NAME }));
    await waitFor(() => expect(screen.getByText('Your copy has been downloaded.')).toBeTruthy());
    expect(fetched).toHaveBeenCalledWith('org', expect.anything());
    expect(saved).toHaveBeenCalledOnce();
  });

  it.each(['facilitator', 'reviewer', 'reader'])('is not offered to a %s', async (role) => {
    account.role = role;
    await open();
    expect(screen.queryByRole('button', { name: NAME })).toBeNull();
  });
});
