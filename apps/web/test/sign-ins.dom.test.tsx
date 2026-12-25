// @vitest-environment jsdom
/** The sign-ins on one's own account: what is offered, and what each outcome says. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SignInsView } from '@witness/contracts';

import { SignIns } from '@/components/sign-ins';
import { ApiError, authApi } from '@/lib/api';

const at = '2026-12-25T10:00:00.000Z';
const home = {
  id: 'home',
  email: 'ana@home.example',
  addedAt: at,
  lastUsedAt: at,
  current: true,
  personal: true,
  notified: false,
};
const work = {
  ...home,
  id: 'work',
  email: 'ana@work.example',
  current: false,
  personal: false,
  notified: true,
};

const show = (
  given: Omit<SignInsView, 'mayConfirmPersonal'> & { mayConfirmPersonal?: boolean },
  search = '',
) => {
  const view = { mayConfirmPersonal: false, ...given };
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
    show({ signIns: [home, work], confirmed: false, readOnly: false });
    const confirm = await screen.findByRole('link', { name: 'Confirm it is you' });
    expect(confirm.getAttribute('href')).toContain('prompt=login&returnTo=%2Fprofile');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('removes another sign-in only once confirmed, and never offers the one in use', async () => {
    const remove = vi.spyOn(authApi, 'removeSignIn').mockResolvedValue({
      signIns: [home],
      confirmed: true,
      readOnly: false,
      mayConfirmPersonal: false,
    });
    show({ signIns: [home, work], confirmed: true, readOnly: false });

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
    show({ signIns: [home], confirmed: true, readOnly: false });
    const add = await screen.findByRole('button', { name: 'Add a sign-in' });
    // Which one is personal has to be said, not assumed.
    expect(add).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByLabelText('The one I am adding'));
    fireEvent.click(add);
    expect(await screen.findByRole('link', { name: 'Confirm it is you' })).toBeTruthy();
  });

  it('offers nothing but reading from a sign-in that is not the personal one', async () => {
    const signIns = [
      { ...home, current: false },
      { ...work, current: true },
    ];
    show({ signIns, confirmed: true, readOnly: true });
    await screen.findByText(/sign in with your personal sign-in/u);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says what a work sign-in risks, and what stays closed until there is a personal one', async () => {
    show({ signIns: [{ ...work, current: true }], confirmed: true, readOnly: false });
    expect((await screen.findByRole('note')).textContent).toMatch(/such as an employer/u);
    // An organisation added this one, so only another can be the personal one.
    expect(screen.queryByRole('checkbox')).toBeNull();
    cleanup();
    show({ signIns: [home, work], confirmed: true, readOnly: false });
    await screen.findByText(home.email);
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('calls the one in use personal only once its owner has said it is theirs alone', async () => {
    const own = { ...home, personal: false };
    const confirm = vi.spyOn(authApi, 'confirmPersonalSignIn').mockResolvedValue({
      signIns: [home],
      confirmed: true,
      readOnly: false,
      mayConfirmPersonal: false,
    });
    show({ signIns: [own], confirmed: true, readOnly: false, mayConfirmPersonal: true });
    const make = await screen.findByRole('button', { name: 'Make it my personal sign-in' });
    expect(make).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(make);
    await screen.findByText('Personal sign-in');
    expect(confirm).toHaveBeenCalledOnce();
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('lets the owner choose where Witness writes to', async () => {
    const choose = vi.spyOn(authApi, 'setNotified').mockResolvedValue({
      signIns: [
        { ...home, notified: true },
        { ...work, notified: false },
      ],
      confirmed: true,
      readOnly: false,
      mayConfirmPersonal: false,
    });
    show({ signIns: [home, work], confirmed: true, readOnly: false });
    fireEvent.click(await screen.findByRole('button', { name: `Write to me at ${home.email}` }));
    await screen.findByRole('button', { name: `Write to me at ${work.email}` });
    expect(choose).toHaveBeenCalledWith('home');
  });

  it.each([
    ['added', /was added/u],
    ['taken', /belongs to another/u],
    ['already_yours', /already have/u],
  ])('says what came of adding one: %s', async (result, message) => {
    show({ signIns: [home], confirmed: true, readOnly: false }, `?signIn=${result}`);
    expect(await screen.findByText(message)).toBeTruthy();
    // Reloading must not say it again.
    expect(window.location.search).toBe('');
  });
});
