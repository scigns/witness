'use client';

/**
 * The always-visible answer to "where am I, and as whom?", and the way to
 * change it. A disclosure of ordinary links rather than a `<select>`: choosing
 * an option in a select would navigate on input (WCAG 3.2.2), and links keep
 * open-in-new-tab, which is how someone works in two workspaces at once.
 */

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

import type { CurrentUserWorkspaceView } from '@witness/contracts';

import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { lastDayOfAccess } from '@/lib/access-end-date';
import { switchPath, useWorkspaceContext } from '@/lib/workspace-context';
import { AffiliationTag, RoleBadge } from './ui';

function formatLastDay(expiresAt: string): string {
  return lastDayOfAccess(expiresAt).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function WorkspaceSwitcher() {
  const pathname = usePathname();
  const { status, workspaces, active, unavailable } = useWorkspaceContext();
  const { currentUser, refresh } = useAuth();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  // Grouped by id, not name: two organisations may be shown with similar names.
  const groups = useMemo(() => {
    const byOrganisation = new Map<string, CurrentUserWorkspaceView[]>();
    for (const workspace of workspaces) {
      const group = byOrganisation.get(workspace.organisationId) ?? [];
      group.push(workspace);
      byOrganisation.set(workspace.organisationId, group);
    }
    return [...byOrganisation.entries()];
  }, [workspaces]);

  useEffect(() => setOpen(false), [pathname]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const signedIn = currentUser !== null;
  const hasPersonal = workspaces.some((workspace) => workspace.personal);
  if (status !== 'ready' || (workspaces.length === 0 && !signedIn)) return null;

  const createPersonal = async () => {
    setCreating(true);
    setCreateError(null);
    try {
      const view = await api.createPersonalWorkspace();
      await refresh();
      const personal = view.workspaces.find((workspace) => workspace.personal);
      if (personal !== undefined) router.push(`/workspaces/${personal.id}`);
      setOpen(false);
    } catch (caught) {
      setCreateError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="border-b border-[var(--color-line)] bg-[var(--color-paper)]">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2 text-sm">
        <div ref={container} className="relative max-w-full">
          <button
            ref={trigger}
            type="button"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((value) => !value)}
            className="flex max-w-full items-center gap-2 rounded border border-[var(--color-line)] bg-[var(--color-paper-raised)] px-3 py-2 text-left hover:border-[var(--color-ink)]"
          >
            <span className="min-w-0">
              <span className="block text-xs text-[var(--color-ink-muted)]">
                {active === null
                  ? 'Workspace'
                  : active.personal
                    ? 'Yours alone'
                    : active.organisationName}
              </span>
              <span className="block break-words font-medium text-[var(--color-ink)]">
                {active?.name ?? (unavailable ? 'Not available to you' : 'Choose a workspace')}
              </span>
            </span>
            <span aria-hidden="true">▾</span>
            <span className="sr-only">Switch workspace</span>
          </button>

          <nav
            id={panelId}
            aria-label="Switch workspace"
            hidden={!open}
            className="absolute left-0 z-40 mt-2 max-h-[70vh] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto rounded border border-[var(--color-line)] bg-[var(--color-paper-raised)] p-2"
          >
            {groups.map(([organisationId, group]) => (
              <div key={organisationId} className="py-1">
                <p className="px-3 py-1 text-xs text-[var(--color-ink-muted)]">
                  {group[0]?.personal ? 'Yours alone' : group[0]?.organisationName}
                </p>
                <ul>
                  {group.map((workspace) => (
                    <li key={workspace.id}>
                      {workspace.role === null ? (
                        <div className="px-3 py-2 text-[var(--color-ink-muted)]">
                          <span className="block">{workspace.name}</span>
                          <span className="block text-xs">
                            No role yet. Ask an administrator to assign one.
                          </span>
                        </div>
                      ) : (
                        <Link
                          href={switchPath(pathname, workspace.id)}
                          aria-current={workspace.id === active?.id ? 'true' : undefined}
                          onClick={() => setOpen(false)}
                          className={[
                            'flex items-start justify-between gap-3 rounded px-3 py-2 hover:bg-[var(--color-paper)]',
                            workspace.id === active?.id
                              ? 'bg-[var(--color-paper)] font-medium text-[var(--color-ink)]'
                              : '',
                          ].join(' ')}
                        >
                          <span className="min-w-0 break-words">{workspace.name}</span>
                          {!workspace.personal && <RoleBadge role={workspace.role} />}
                        </Link>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {signedIn && currentUser.personalAccess !== 'open' && (
              <p className="border-t border-[var(--color-line)] px-3 py-3 text-xs text-[var(--color-ink-muted)]">
                {currentUser.personalAccess === 'verify_personal_address' ? (
                  <>
                    Your personal workspace is closed until your personal sign-in has a separate,
                    verified address.{' '}
                    <Link href="/profile" className="underline" onClick={() => setOpen(false)}>
                      See your sign-ins
                    </Link>
                  </>
                ) : currentUser.personalAccess === 'personal_sign_in_lost' ? (
                  <>
                    Your personal workspace is closed until your sign-ins have been reviewed.{' '}
                    <Link href="/profile" className="underline" onClick={() => setOpen(false)}>
                      See why
                    </Link>
                  </>
                ) : currentUser.personalAccess === 'use_personal_sign_in' ? (
                  'Sign in with your personal sign-in for your personal workspace and any other organisations.'
                ) : (
                  <>
                    For a personal workspace, first{' '}
                    <Link href="/profile" className="underline" onClick={() => setOpen(false)}>
                      set up a personal sign-in
                    </Link>
                    .
                  </>
                )}
              </p>
            )}
            {signedIn && currentUser.personalAccess === 'open' && !hasPersonal && (
              <div className="border-t border-[var(--color-line)] px-3 py-3">
                <button
                  type="button"
                  disabled={creating}
                  onClick={() => void createPersonal()}
                  className="text-left underline disabled:opacity-50"
                >
                  {creating ? 'Creating…' : 'Create my personal workspace'}
                </button>
                <p className="mt-1 text-xs text-[var(--color-ink-muted)]">
                  Private to you, and separate from every organisation.
                </p>
                {createError !== null && (
                  <p role="alert" className="mt-1 text-xs">
                    {createError}
                  </p>
                )}
              </div>
            )}
          </nav>
        </div>

        {active !== null && (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--color-ink-muted)]">
            {active.personal ? (
              <span>No organisation can open this workspace.</span>
            ) : (
              <>
                <RoleBadge role={active.role} />
                <Link href={`/workspaces/${active.id}/profile`} className="underline">
                  My profile here
                </Link>
              </>
            )}
            {active.affiliationType !== null && (
              <span>
                Taking part as{' '}
                <AffiliationTag type={active.affiliationType} label={active.affiliationLabel} />
              </span>
            )}
            {active.accessExpiresAt !== null && (
              <span>
                Last day of access{' '}
                <time dateTime={active.accessExpiresAt}>
                  {formatLastDay(active.accessExpiresAt)}
                </time>
              </span>
            )}
          </p>
        )}
      </div>
    </div>
  );
}
