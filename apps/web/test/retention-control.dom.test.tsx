// @vitest-environment jsdom
/** Setting how long a program keeps things, and keeping one item regardless. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RetentionView } from '@witness/contracts';

import { RetentionControl } from '@/components/retention-control';
import { api } from '@/lib/api';

const user = { name: 'Ana', role: 'admin' } as never;
const none: RetentionView = { months: null, items: [], more: false };
const item = {
  type: 'record' as const,
  id: 'r1',
  title: 'Old minutes',
  since: '2020-03-04T00:00:00.000Z',
  holdReason: null,
};
const due: RetentionView = { months: 24, items: [item], more: false };

describe('retention control', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('says nothing will be deleted, and saves a period', async () => {
    vi.spyOn(api, 'getRetention').mockResolvedValue(none);
    const saved = vi.spyOn(api, 'setRetentionPeriod').mockResolvedValue(due);
    render(<RetentionControl workspaceId="w" user={user} />);

    const input = await screen.findByLabelText('Months to keep');
    expect(screen.getByText(/Nothing is\s+deleted when the period ends/u)).toBeTruthy();
    expect(screen.getByText('No period is set.')).toBeTruthy();
    fireEvent.change(input, { target: { value: '24' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await screen.findByText('Old minutes');
    expect(saved).toHaveBeenCalledWith('w', { months: 24 }, user);
  });

  it('puts an item on hold with a reason, and releases it', async () => {
    vi.spyOn(api, 'getRetention').mockResolvedValue(due);
    const held = { ...due, items: [{ ...item, holdReason: 'Under appeal' }] };
    const hold = vi.spyOn(api, 'setRetentionHold').mockResolvedValueOnce(held);
    render(<RetentionControl workspaceId="w" user={user} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Put Old minutes on hold' }));
    const keep = screen.getByRole('button', { name: 'Keep it' });
    expect((keep as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Why must this be kept?'), {
      target: { value: 'Under appeal' },
    });
    fireEvent.click(keep);
    await screen.findByText('On hold: Under appeal');
    expect(hold).toHaveBeenLastCalledWith('w', item, { reason: 'Under appeal' }, user);

    hold.mockResolvedValueOnce(due);
    fireEvent.click(screen.getByRole('button', { name: 'Release the hold on Old minutes' }));
    await waitFor(() => expect(screen.queryByText(/On hold/u)).toBeNull());
    expect(hold.mock.lastCall?.[2]).toEqual({ reason: null });
  });

  it('says so when a change is refused', async () => {
    vi.spyOn(api, 'getRetention').mockResolvedValue(due);
    vi.spyOn(api, 'setRetentionPeriod').mockRejectedValue(new Error('offline'));
    render(<RetentionControl workspaceId="w" user={user} />);
    fireEvent.change(await screen.findByLabelText('Months to keep'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Nothing was changed');
  });
});
