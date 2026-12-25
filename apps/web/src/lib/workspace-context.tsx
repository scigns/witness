'use client';

/**
 * Which workspace the person is operating in right now (ADR-0035).
 *
 * The URL is the source of truth: on `/workspaces/:id/…` the active workspace
 * is that one, in that tab, with nothing to fall out of step. Everywhere else
 * it is the workspace this person last opened in this browser, and only if they
 * still have access to it.
 *
 * Nothing here grants access. The list comes from `GET /api/v1/me`, and the API
 * re-derives membership and role on every workspace request. What this module
 * does own is not *misleading* anyone: it never falls back to some other
 * workspace when the expected one is unavailable, because content saved into a
 * workspace nobody chose is precisely the mistake a visible context prevents.
 */

import { usePathname } from 'next/navigation';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import type { CurrentUserWorkspaceView } from '@witness/contracts';

import { api, ApiError, IS_DEVELOPMENT_BUILD } from './api';
import { useAuth } from './auth';
import { useSession } from './session';

const STORAGE_PREFIX = 'witness.activeWorkspace.';

/** Roles the API grants `record:create` — for deciding what to offer, never what to allow. */
const CAPTURE_ROLES = new Set(['admin', 'facilitator', 'contributor', 'reviewer']);

export function canCaptureRecords(workspace: CurrentUserWorkspaceView | null): boolean {
  return workspace !== null && workspace.role !== null && CAPTURE_ROLES.has(workspace.role);
}

interface WorkspaceContextValue {
  status: 'loading' | 'ready' | 'error';
  errorMessage: string | null;
  /** Every workspace this person may switch into. */
  workspaces: CurrentUserWorkspaceView[];
  active: CurrentUserWorkspaceView | null;
  /** The URL names a workspace this person cannot use: revoked, expired, or never theirs. */
  unavailable: boolean;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

/** The workspace a path belongs to, or `null` for pages outside any workspace. */
export function workspaceIdFromPath(pathname: string): string | null {
  const id = /^\/workspaces\/([^/]+)/.exec(pathname)?.[1];
  return id === undefined || id === 'new' ? null : decodeURIComponent(id);
}

/** Sections that exist in every workspace, so switching can keep the person's place. */
const PORTABLE_SECTIONS = new Set([
  'records',
  'sessions',
  'agenda',
  'resources',
  'knowledge',
  'search',
]);

/**
 * Where switching to `workspaceId` leads. Keeps the section but never anything
 * deeper: a record or session id belongs to the workspace being left.
 */
export function switchPath(pathname: string, workspaceId: string): string {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}`;
  if (workspaceIdFromPath(pathname) === null) return base;
  const section = pathname.split('/')[3];
  return section !== undefined && PORTABLE_SECTIONS.has(section) ? `${base}/${section}` : base;
}

function readStored(ownerKey: string): string | null {
  try {
    return window.localStorage.getItem(STORAGE_PREFIX + ownerKey);
  } catch {
    return null;
  }
}

export function WorkspaceContextProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { status: authStatus, currentUser, refresh } = useAuth();
  const { user, ready } = useSession();

  // Development builds may run on the unverified header with nobody signed in.
  // The list still comes from the API, never from a fixture.
  const usesDevelopmentHeader =
    IS_DEVELOPMENT_BUILD && currentUser === null && authStatus === 'unauthenticated';
  const [development, setDevelopment] = useState<{
    workspaces: CurrentUserWorkspaceView[];
    error: string | null;
  } | null>(null);

  const urlWorkspaceId = workspaceIdFromPath(pathname);

  useEffect(() => {
    if (!usesDevelopmentHeader || !ready) return;
    let cancelled = false;

    void Promise.all([api.listWorkspaces(user), api.listOrganisations(user)])
      .then(([{ workspaces }, { organisations }]) => {
        if (cancelled) return;
        const names = new Map(organisations.map((o) => [o.id, o.name]));
        setDevelopment({
          error: null,
          workspaces: workspaces.map((workspace) => ({
            ...workspace,
            role: user.role,
            personal: false,
            organisationName: names.get(workspace.organisationId) ?? 'Organisation',
            affiliationType: null,
            affiliationLabel: null,
            accessExpiresAt: null,
          })),
        });
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setDevelopment({
          workspaces: [],
          error: caught instanceof ApiError ? caught.message : 'Could not load your workspaces.',
        });
      });

    return () => {
      cancelled = true;
    };
    // `urlWorkspaceId`: a workspace created a moment ago must be found too.
  }, [usesDevelopmentHeader, ready, user, urlWorkspaceId]);

  const workspaces = useMemo(
    () => currentUser?.workspaces ?? (usesDevelopmentHeader ? (development?.workspaces ?? []) : []),
    [currentUser, usesDevelopmentHeader, development],
  );
  const loaded = currentUser !== null || (usesDevelopmentHeader && development !== null);
  const ownerKey = currentUser?.id ?? 'development';

  const named = workspaces.find((workspace) => workspace.id === urlWorkspaceId) ?? null;

  // `/me` is polled, so a workspace created or accepted seconds ago may be
  // missing from it. Ask once more before telling anyone they have no access.
  const missingId =
    currentUser !== null && urlWorkspaceId !== null && named === null ? urlWorkspaceId : null;
  const [confirmedMissing, setConfirmedMissing] = useState<string | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (missingId === null) {
      setConfirmedMissing(null);
      return;
    }
    let cancelled = false;
    void refreshRef.current().finally(() => {
      if (!cancelled) setConfirmedMissing(missingId);
    });
    return () => {
      cancelled = true;
    };
  }, [missingId]);

  // Remembered per person, so a shared browser never carries one user's choice
  // over to the next.
  useEffect(() => {
    if (named === null) return;
    try {
      window.localStorage.setItem(STORAGE_PREFIX + ownerKey, named.id);
    } catch {
      // Storage unavailable: the choice simply is not remembered.
    }
  }, [named, ownerKey]);

  const value = useMemo<WorkspaceContextValue>(() => {
    if (!loaded) {
      return {
        status: 'loading',
        errorMessage: null,
        workspaces: [],
        active: null,
        unavailable: false,
      };
    }

    let active = named;
    if (urlWorkspaceId === null) {
      const usable = workspaces.filter((workspace) => workspace.role !== null);
      const storedId = readStored(ownerKey);
      active =
        usable.find((workspace) => workspace.id === storedId) ??
        // One workspace is not a guess. Several are, so the person chooses.
        (usable.length === 1 ? (usable[0] ?? null) : null);
    }

    const error = currentUser === null ? (development?.error ?? null) : null;
    return {
      status: error !== null ? 'error' : 'ready',
      errorMessage: error,
      workspaces,
      active,
      unavailable:
        missingId !== null && confirmedMissing === missingId
          ? true
          : usesDevelopmentHeader && error === null && urlWorkspaceId !== null && named === null,
    };
  }, [
    loaded,
    named,
    urlWorkspaceId,
    workspaces,
    ownerKey,
    currentUser,
    development,
    missingId,
    confirmedMissing,
    usesDevelopmentHeader,
  ]);

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspaceContext(): WorkspaceContextValue {
  const context = useContext(WorkspaceContext);
  if (context === null) {
    throw new Error('useWorkspaceContext must be used inside a WorkspaceContextProvider.');
  }
  return context;
}
