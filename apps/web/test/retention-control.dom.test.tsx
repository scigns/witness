// @vitest-environment jsdom
/** Setting how long a program keeps things, and keeping one item regardless. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RetentionView } from '@witness/contracts';

import { DeleteOwnItem } from '@/components/erasure-confirmation';
import { OwnRetentionControl, RetentionControl } from '@/components/retention-control';
import { api, ApiError } from '@/lib/api';

const user = { name: 'Ana', role: 'admin' } as never;
const none: RetentionView = { months: null, items: [], more: false, unfinished: [] };
const item = {
  type: 'record' as const,
  id: 'r1',
  title: 'Old minutes',
  since: '2020-03-04T00:00:00.000Z',
  holdReason: null,
};
const due: RetentionView = { months: 24, items: [item], more: false, unfinished: [] };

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
    expect(screen.getByText(/Nothing is\s+deleted until you confirm it/u)).toBeTruthy();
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

  it('says what will go, and deletes only once that is confirmed', async () => {
    const session = { ...item, type: 'co_design_session' as const };
    vi.spyOn(api, 'getRetention').mockResolvedValue({ ...due, items: [session] });
    vi.spyOn(api, 'previewErasure').mockResolvedValue({
      plan: 'p1',
      erased: { Evidence: 2, Report: 1 },
      quarantinedKnowledge: 1,
      untraceableUploads: 0,
    });
    const left = { id: 'e', type: session.type, confirmedAt: item.since, filesLeft: 2 };
    const erase = vi
      .spyOn(api, 'eraseItem')
      .mockRejectedValueOnce(new ApiError('It has changed since you looked.', 409, 'PLAN_CHANGED'))
      .mockResolvedValue({ ...due, items: [], unfinished: [left] });
    render(<RetentionControl workspaceId="w" user={user} />);

    const start = async () =>
      fireEvent.click(await screen.findByRole('button', { name: 'Delete Old minutes' }));
    await start();
    await screen.findByText(/2 pieces of evidence and 1 report\. Knowledge that other sessions/u);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(erase).not.toHaveBeenCalled();

    // Refused, so it must be looked at again before it can be confirmed.
    await start();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete for good' }));
    await screen.findByText('It has changed since you looked.');
    expect(screen.queryByRole('button', { name: 'Delete for good' })).toBeNull();

    await start();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete for good' }));
    await screen.findByText('Nothing is past the period.');
    expect(erase).toHaveBeenLastCalledWith('w', session, { plan: 'p1' }, user);
    expect(screen.getByRole('status').textContent).toMatch(/still removing 2 files/u);
  });

  it('lets an owner set a reminder and delete, with nothing to put on hold', async () => {
    vi.spyOn(api, 'getOwnRetention').mockResolvedValue(due);
    vi.spyOn(api, 'previewOwnErasure').mockResolvedValue({
      plan: 'p2',
      erased: {},
      quarantinedKnowledge: 0,
      untraceableUploads: 0,
    });
    const erase = vi.spyOn(api, 'eraseOwnItem').mockResolvedValue({ ...due, items: [] });
    render(<OwnRetentionControl />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Old minutes' }));
    expect(screen.queryByRole('button', { name: /on hold/u })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete for good' }));
    await screen.findByText('Nothing is past the period.');
    expect(erase).toHaveBeenCalledWith(item, { plan: 'p2' });
  });

  it('deletes from the page of the item itself, and stays there if refused', async () => {
    vi.spyOn(api, 'previewOwnErasure').mockResolvedValue({
      plan: 'p2',
      erased: {},
      quarantinedKnowledge: 0,
      untraceableUploads: 0,
    });
    const erase = vi
      .spyOn(api, 'eraseOwnItem')
      .mockRejectedValueOnce(new ApiError('File storage is unavailable.', 503, 'X'))
      .mockResolvedValueOnce(none);
    const onDeleted = vi.fn();
    render(<DeleteOwnItem type="record" id="r1" title="Old minutes" onDeleted={onDeleted} />);

    const look = () => fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    look();
    let confirm = await screen.findByRole('button', { name: 'Delete for good' });
    expect(erase).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    expect((await screen.findByRole('alert')).textContent).toContain('File storage');
    expect(onDeleted).not.toHaveBeenCalled();
    look();
    confirm = await screen.findByRole('button', { name: 'Delete for good' });
    fireEvent.click(confirm);
    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
  });
});
