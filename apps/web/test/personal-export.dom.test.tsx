// @vitest-environment jsdom
/** Downloading one's own data: what it promises, and what a failure says. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ProfilePage from '@/app/profile/page';
import { ApiError, authApi } from '@/lib/api';

const account = vi.hoisted(() => ({ workspaces: [] as { personal: boolean }[] }));
vi.mock('@/lib/auth', () => {
  const currentUser = { displayName: 'Ana', email: 'ana@example.org', bio: null, ...account };
  return {
    useAuth: () => ({
      status: 'authenticated',
      currentUser: Object.assign(currentUser, { workspaces: account.workspaces }),
    }),
  };
});

const button = () => screen.getByRole('button', { name: 'Download my data' });

describe('personal data export', () => {
  const saved = vi.fn();

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:copy');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(saved);
  });
  afterEach(() => {
    cleanup();
    account.workspaces = [];
    vi.restoreAllMocks();
    saved.mockReset();
  });

  it('says institutions’ content is left out, and mentions a personal workspace only to its owner', () => {
    render(<ProfilePage />);
    expect(screen.getByText(/Your organisations’ content is not included/u)).toBeTruthy();
    expect(screen.queryByText(/everything in your personal workspace/u)).toBeNull();
    cleanup();

    account.workspaces = [{ personal: true }];
    render(<ProfilePage />);
    expect(screen.getByText(/everything in your personal workspace/u)).toBeTruthy();
  });

  it('saves the copy and says so', async () => {
    vi.spyOn(authApi, 'exportPersonalData').mockResolvedValue(new Blob(['zip']));
    render(<ProfilePage />);
    fireEvent.click(button());
    await waitFor(() => expect(screen.getByText('Your copy has been downloaded.')).toBeTruthy());
    expect(saved).toHaveBeenCalledOnce();
  });

  it.each([
    ['refused', new ApiError('Your session has expired.', 401, 'SESSION_EXPIRED'), /has expired/u],
    ['broken off part way', new TypeError('network error'), /Nothing was saved/u],
  ])('saves nothing when the download is %s', async (_how, failure, message) => {
    vi.spyOn(authApi, 'exportPersonalData').mockRejectedValue(failure);
    render(<ProfilePage />);
    fireEvent.click(button());
    await waitFor(() => expect(screen.getByText(message)).toBeTruthy());
    expect(saved).not.toHaveBeenCalled();
    expect(button().hasAttribute('disabled')).toBe(false);
  });
});
