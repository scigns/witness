'use client';

import Link from 'next/link';
import { use, useEffect, useState } from 'react';

import type { RecordSummary } from '@witness/contracts';

import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { canCaptureRecords, useWorkspaceContext } from '@/lib/workspace-context';
import { ProgramNav } from '@/components/program-nav';
import { Card, EmptyState, ErrorNotice, StateBadge } from '@/components/ui';

export default function RecordsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id: workspaceId } = use(params);
  const { active } = useWorkspaceContext();
  const canCapture = canCaptureRecords(active);
  const { user, ready } = useSession();
  const [records, setRecords] = useState<RecordSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!ready) return;

    let cancelled = false;

    void (async () => {
      setLoading(true);
      try {
        const result = await api.listRecords(workspaceId, user);
        if (cancelled) return;
        setRecords(result.records);
        setError(null);
      } catch (caught) {
        if (cancelled) return;
        setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, user, workspaceId]);

  return (
    <div className="space-y-6">
      <ProgramNav workspaceId={workspaceId} role={active?.role ?? null} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Records</h1>
          <p className="mt-1 text-[var(--color-ink-muted)]">
            Everything captured in {active?.name ?? 'this workspace'}, and where it sits in review.
          </p>
        </div>
        {canCapture && (
          <Link
            href={`/workspaces/${workspaceId}/records/new`}
            className="rounded bg-[var(--color-accent)] px-3 py-1.5 text-sm font-medium text-[var(--color-accent-contrast)] hover:opacity-90"
          >
            Capture a record
          </Link>
        )}
      </div>

      {error !== null && <ErrorNotice message={error} />}

      {loading ? (
        <Card>
          <p role="status" className="text-[var(--color-ink-muted)]">
            Loading…
          </p>
        </Card>
      ) : error !== null ? null : records.length === 0 ? (
        <EmptyState
          title="No records yet"
          body={
            canCapture
              ? 'Capture your first record to begin building institutional memory.'
              : 'Nothing has been captured in this workspace yet.'
          }
          action={
            canCapture ? (
              <Link
                href={`/workspaces/${workspaceId}/records/new`}
                className="rounded-lg bg-[var(--color-accent)] px-4 py-2 text-sm font-medium text-[var(--color-accent-contrast)]"
              >
                Capture a record
              </Link>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <caption className="sr-only">
              Institutional records, most recently updated first
            </caption>
            <thead>
              <tr className="border-b border-[var(--color-line)]">
                <th scope="col" className="py-2 pr-4 font-medium">
                  Title
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  Source
                </th>
                <th scope="col" className="py-2 pr-4 font-medium">
                  State
                </th>
                <th scope="col" className="py-2 font-medium">
                  Updated
                </th>
              </tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <tr
                  key={record.id}
                  className="border-b border-[var(--color-line)] hover:bg-[var(--color-accent-soft)]"
                >
                  <td className="py-3 pr-4">
                    <Link
                      href={`/workspaces/${workspaceId}/records/${record.id}`}
                      className="font-medium hover:underline"
                    >
                      {record.title}
                    </Link>
                  </td>
                  <td className="py-3 pr-4 text-[var(--color-ink-muted)]">{record.sourceLabel}</td>
                  <td className="py-3 pr-4">
                    <StateBadge state={record.reviewState} />
                  </td>
                  <td className="py-3 text-[var(--color-ink-muted)]">
                    <time dateTime={record.updatedAt}>
                      {new Date(record.updatedAt).toLocaleDateString(undefined, {
                        year: 'numeric',
                        month: 'short',
                        day: 'numeric',
                      })}
                    </time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
