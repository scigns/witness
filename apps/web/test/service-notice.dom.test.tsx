// @vitest-environment jsdom
/** What people see while Witness is closed, or while a change is not final yet. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ServiceNoticeBanner } from '@/components/service-notice';
import { authApi } from '@/lib/api';
import { setNotice, UNCONFIRMED_HEADER } from '@/lib/service-notice';

const answer = (status: number, body: object, headers: Record<string, string> = {}) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    }),
  );
const ask = () =>
  act(() =>
    authApi
      .me()
      .then(() => undefined)
      .catch(() => undefined),
  );

describe('the service notice', () => {
  afterEach(() => {
    cleanup();
    setNotice(null);
    vi.restoreAllMocks();
  });

  it('says that Witness is closed, and goes once it answers again', async () => {
    render(<ServiceNoticeBanner />);
    answer(503, { error: { code: 'ACCESS_RESTRICTED', message: 'Closed' } });
    await ask();
    expect(screen.getByRole('status').textContent).toMatch(/closed for the moment/u);
    answer(200, {});
    await ask();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('says that a change is not final yet, for as long as the API does', async () => {
    render(<ServiceNoticeBanner />);
    const unconfirmed = { [UNCONFIRMED_HEADER]: 'true' };
    answer(503, { error: { code: 'SECURITY_CHANGE_NOT_CONFIRMED', message: 'x' } }, unconfirmed);
    await ask();
    expect(screen.getByRole('status').textContent).toMatch(/not final yet/u);
    answer(200, {}, unconfirmed);
    await ask();
    expect(screen.getByRole('status').textContent).toMatch(/not final yet/u);
    answer(200, {});
    await ask();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('does not take any other failure for that', async () => {
    render(<ServiceNoticeBanner />);
    answer(503, { error: { code: 'ELSEWHERE', message: 'x' } });
    await ask();
    expect(screen.getByRole('status').textContent).toBe('');
  });
});
