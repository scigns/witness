'use client';

/**
 * Entry point for the old workspace-less record links. Sends the person to the
 * same page in their active workspace, or asks which workspace they mean.
 */

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { useWorkspaceContext } from '@/lib/workspace-context';
import { EmptyState, ErrorNotice, RoleBadge } from './ui';

export function ActiveWorkspaceRedirect({ section, title }: { section: string; title: string }) {
  const router = useRouter();
  const { status, errorMessage, active, workspaces } = useWorkspaceContext();
  const target = active === null ? null : `/workspaces/${active.id}/${section}`;

  useEffect(() => {
    if (target !== null) router.replace(target);
  }, [router, target]);

  const choices = workspaces.filter((workspace) => workspace.role !== null);

  return (
    <div className="max-w-2xl space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      {errorMessage !== null ? (
        <ErrorNotice message={errorMessage} />
      ) : status === 'loading' || target !== null ? (
        <p role="status" className="text-[var(--color-ink-muted)]">
          Opening your workspace…
        </p>
      ) : choices.length === 0 ? (
        <EmptyState
          title="No workspaces yet"
          body="Records belong to a workspace. Your organisation administrator can add you to one."
        />
      ) : (
        <>
          <p className="text-[var(--color-ink-muted)]">
            Records belong to a workspace. Choose the one you want to work in.
          </p>
          <ul className="divide-y divide-[var(--color-line)] border-y border-[var(--color-line)]">
            {choices.map((workspace) => (
              <li key={workspace.id}>
                <Link
                  href={`/workspaces/${workspace.id}/${section}`}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 hover:underline"
                >
                  <span>
                    <span className="block font-medium">{workspace.name}</span>
                    <span className="block text-sm text-[var(--color-ink-muted)]">
                      {workspace.organisationName}
                    </span>
                  </span>
                  <RoleBadge role={workspace.role} />
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
