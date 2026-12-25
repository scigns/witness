// @vitest-environment jsdom
/** The sign-ins on one's own account: what is offered, and what each outcome says. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SignInsView } from '@witness/contracts';

import { SignIns } from '@/components/sign-ins';
import { ApiError, authApi } from '@/lib/api';

const at = '2026-12-25T10:00:00.000Z';
const home = { id: 'home', email: 'ana@home.example', addedAt: at, lastUsedAt: at, current: true };
const work = { ...home, id: 'work', email: 'ana@work.example', current: false };

const show = (view: SignInsView, search = '') => {
  window.history.replaceState(null, '', `/profile${search}`);
  vi.spyOn(authApi, 'signIns').mockResolvedValue(view);
  render(<SignIns />);
};

describe('sign-ins', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('asks for the password again before anything can be changed', async () => {
    show({ signIns: [home, work], confirmed: false });
    const confirm = await screen.findByRole('link', { name: 'Confirm it is you' });
    expect(confirm.getAttribute('href')).toContain('prompt=login&returnTo=%2Fprofile');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('removes another sign-in only once confirmed, and never offers the one in use', async () => {
    const remove = vi
      .spyOn(authApi, 'removeSignIn')
      .mockResolvedValue({ signIns: [home], confirmed: true });
    show({ signIns: [home, work], confirmed: true });

    fireEvent.click(await screen.findByRole('button', { name: `Remove ${work.email}` }));
    expect(screen.queryByRole('button', { name: `Remove ${home.email}` })).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove sign-in' }));
    await waitFor(() => expect(screen.queryByText(work.email)).toBeNull());
    expect(remove).toHaveBeenCalledWith('work');
  });

  it('goes back to asking when the confirmation has run out', async () => {
    vi.spyOn(authApi, 'addSignIn').mockRejectedValue(
      new ApiError('Confirm it is you, then try again.', 403, 'CONFIRM_IT_IS_YOU'),
    );
    show({ signIns: [home], confirmed: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Add a sign-in' }));
    expect(await screen.findByRole('link', { name: 'Confirm it is you' })).toBeTruthy();
  });

  it.each([
    ['added', /was added/u],
    ['taken', /belongs to another/u],
    ['already_yours', /already have/u],
  ])('says what came of adding one: %s', async (result, message) => {
    show({ signIns: [home], confirmed: true }, `?signIn=${result}`);
    expect(await screen.findByText(message)).toBeTruthy();
    // Reloading must not say it again.
    expect(window.location.search).toBe('');
  });
});
