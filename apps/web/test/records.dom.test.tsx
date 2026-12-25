// @vitest-environment jsdom
/**
 * Behavioural coverage for `/workspaces/[id]/records` — WEB-NEXT-01. Verifies the empty
 * state names what the object is, why to create one, and the real next
 * action (matching the what/why/next-action rubric already used across the
 * app's other empty states), and that a populated table links each record
 * to its real detail route rather than a placeholder.
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RecordSummary } from '@witness/contracts';

import type * as ApiModule from '@/lib/api';

vi.mock('@/lib/session', () => {
  const stableUser = { name: 'Test User', role: 'contributor' as const };
  return { useSession: () => ({ user: stableUser, setUser: vi.fn(), ready: true }) };
});

const mockContext = vi.hoisted(() => ({
  active: { id: 'ws-1', name: 'Water Programme', role: 'contributor' as string },
}));
vi.mock('@/lib/workspace-context', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useWorkspaceContext: () => mockContext,
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/workspaces/ws-1/records' }));

const mockApi = {
  listRecords: vi.fn(async () => ({ records: [] as RecordSummary[] })),
};

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, ...mockApi } };
});

const { default: RecordsPage } = await import('@/app/workspaces/[id]/records/page');

/** The page unwraps `params` with `use`, which suspends once even for a settled promise. */
async function renderRecords() {
  const params = Promise.resolve({ id: 'ws-1' });
  await act(async () => {
    render(<RecordsPage params={params} />);
  });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockContext.active.role = 'contributor';
});

describe('RecordsPage — no records yet', () => {
  it('explains what a record is, why to capture one, and offers the real capture route', async () => {
    await renderRecords();

    expect(await screen.findByText(/no records yet/i)).toBeInTheDocument();
    expect(
      screen.getByText(/capture your first record to begin building institutional memory/i),
    ).toBeInTheDocument();

    const captureLinks = screen.getAllByRole('link', { name: /capture a record/i });
    expect(captureLinks.length).toBeGreaterThan(0);
    for (const link of captureLinks) {
      expect(link).toHaveAttribute('href', '/workspaces/ws-1/records/new');
    }
  });
});

describe('RecordsPage — a role that cannot capture', () => {
  it('does not offer capture', async () => {
    mockContext.active.role = 'reader';
    await renderRecords();

    expect(await screen.findByText(/nothing has been captured in this workspace/i)).toBeVisible();
    expect(screen.queryByRole('link', { name: /capture a record/i })).not.toBeInTheDocument();
  });
});

describe('RecordsPage — populated', () => {
  it('links each record to its real detail route, not a placeholder', async () => {
    mockApi.listRecords.mockResolvedValueOnce({
      records: [
        {
          id: 'rec-1',
          workspaceId: 'ws-1',
          title: 'Flood mitigation workshop minutes',
          reviewState: 'in_review',
          isInstitutionalRecord: false,
          sourceLabel: 'Session capture',
          capturedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    });

    await renderRecords();

    const link = await screen.findByRole('link', { name: /flood mitigation workshop minutes/i });
    expect(link).toHaveAttribute('href', '/workspaces/ws-1/records/rec-1');
    expect(screen.queryByText(/no records yet/i)).not.toBeInTheDocument();
  });
});
