'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';

import { useWorkspaceContext } from '@/lib/workspace-context';

/**
 * Takes a workspace's content off the screen as soon as the person can no
 * longer use it, including while the page is open. Presentation only: the API
 * already refuses every request for it.
 */
export function WorkspaceBoundary({ children }: { children: ReactNode }) {
  const { unavailable, workspaces } = useWorkspaceContext();
  if (!unavailable) return <>{children}</>;

  return (
    <section className="max-w-2xl space-y-4" role="alert">
      <h1 className="text-3xl">This workspace isn’t available to you</h1>
      <p>
        Your access may have ended or been removed, or this link may belong to a workspace you were
        never added to. Ask the workspace’s administrator if you think this is a mistake.
      </p>
      {workspaces.length > 0 && (
        <Link href="/workspaces" className="underline underline-offset-4">
          See the workspaces you can open
        </Link>
      )}
    </section>
  );
}
