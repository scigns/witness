'use client';

/**
 * People directory — a browsable, human view of who is in this program
 * (Client-Ready Experience overhaul, Phase 6). Deliberately cards, not the
 * admin membership table (that lives at `/manage` for facilitators/admins
 * who need to change roles or revoke access).
 */

import Link from 'next/link';
import { use, useCallback, useEffect, useState } from 'react';

import type {
  RoleAssignmentView,
  WorkspaceMembershipView,
  WorkspaceSummary,
} from '@witness/contracts';

import { memberIdentity } from '@/lib/member-identity';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { Card, EmptyState, ErrorNotice, PersonCard, RoleBadge } from '@/components/ui';

export default function PeoplePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { user, ready } = useSession();

  const [workspace, setWorkspace] = useState<WorkspaceSummary | null>(null);
  const [members, setMembers] = useState<WorkspaceMembershipView[]>([]);
  const [roleAssignments, setRoleAssignments] = useState<Record<string, RoleAssignmentView>>({});
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Distinct from "no one has joined yet" — `workspace_membership:read` is
  // admin-only (least privilege, see `role-grants.ts`), so most roles get a
  // 403 here rather than a genuinely empty list. Telling a facilitator or
  // reviewer "no one has joined yet" when the program plainly has people in
  // it would be actively misleading.
  const [membersForbidden, setMembersForbidden] = useState(false);

  const load = useCallback(
    async (cancelledRef: { current: boolean }) => {
      try {
        const workspaceResult = await api.getWorkspace(id, user);
        if (cancelledRef.current) return;
        setWorkspace(workspaceResult);
        setError(null);

        try {
          const membershipsResult = await api.listWorkspaceMemberships(id, user);
          if (cancelledRef.current) return;
          // Former and suspended members are managed elsewhere. Listing them here
          // would present them as still taking part.
          const current = membershipsResult.memberships.filter((member) => member.current);
          setMembers(current);
          setMembersForbidden(false);

          const assignments = await Promise.all(
            current.map((membership) =>
              api.getWorkspaceRoleAssignment(id, membership.id, user).catch(() => null),
            ),
          );
          if (cancelledRef.current) return;
          setRoleAssignments(
            Object.fromEntries(
              assignments
                .filter((a): a is RoleAssignmentView => a !== null)
                .map((a) => [a.membershipId, a]),
            ),
          );
        } catch (membersCaught) {
          if (cancelledRef.current) return;
          setMembers([]);
          setRoleAssignments({});
          // A 403 is the expected, silent case for every non-admin role —
          // anything else (network failure, timeout, a real server error)
          // is not the same as "you can't see this" and must still surface
          // as a real error, not the permission empty-state.
          if (membersCaught instanceof ApiError && membersCaught.status === 403) {
            setMembersForbidden(true);
          } else {
            setMembersForbidden(false);
            setError(
              membersCaught instanceof ApiError
                ? membersCaught.message
                : "Couldn't load this program's people.",
            );
          }
        }
      } catch (caught) {
        if (cancelledRef.current) return;
        setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
      } finally {
        if (!cancelledRef.current) setLoading(false);
      }
    },
    [id, user],
  );

  useEffect(() => {
    if (!ready) return;
    const cancelledRef = { current: false };
    void load(cancelledRef);
    return () => {
      cancelledRef.current = true;
    };
  }, [ready, load]);

  const visible = members.filter((member) => {
    if (query.trim() === '') return true;
    const needle = query.trim().toLowerCase();
    return (
      member.userDisplayName.toLowerCase().includes(needle) ||
      (member.profile?.displayName ?? '').toLowerCase().includes(needle) ||
      (member.userBio ?? '').toLowerCase().includes(needle)
    );
  });

  const facilitators = visible.filter((m) => roleAssignments[m.id]?.role === 'facilitator');
  const others = visible.filter((m) => roleAssignments[m.id]?.role !== 'facilitator');

  if (loading) {
    return (
      <p role="status" className="text-[var(--color-ink-muted)]">
        Loading…
      </p>
    );
  }

  if (workspace === null) {
    return (
      <div className="space-y-4">
        <ErrorNotice message={error ?? `No program with id '${id}'.`} />
        <Link href="/workspaces" className="text-sm underline">
          ← Back to programs
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Link href={`/workspaces/${id}`} className="inline-block text-sm underline">
        ← Back to {workspace.name}
      </Link>

      {error !== null && <ErrorNotice message={error} />}

      <div>
        <h1 className="text-2xl font-semibold tracking-tight">People</h1>
        <p className="mt-1 text-sm text-[var(--color-ink-muted)]">
          Everyone taking part in {workspace.name} now.
        </p>
      </div>

      {members.length > 0 && (
        <div>
          <label htmlFor="people-search" className="sr-only">
            Search people
          </label>
          <input
            id="people-search"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by name or background…"
            className="w-full max-w-sm rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2 text-sm"
          />
        </div>
      )}

      {membersForbidden ? (
        <EmptyState
          title="You don't have permission to view the people list"
          body="Ask a program facilitator or organisation admin if you need to know who's taking part."
        />
      ) : members.length === 0 ? (
        <EmptyState
          title="No one is taking part at present"
          body="Invite the people who will take part in this co-design from the manage-program screen."
        />
      ) : visible.length === 0 ? (
        <Card>
          <p className="text-sm text-[var(--color-ink-muted)]">
            No one matches &ldquo;{query}&rdquo;.
          </p>
        </Card>
      ) : (
        <div className="space-y-6">
          {facilitators.length > 0 && (
            <section aria-labelledby="facilitators-heading" className="space-y-3">
              <h2
                id="facilitators-heading"
                className="text-sm font-semibold uppercase tracking-wide text-[var(--color-ink-muted)]"
              >
                Facilitators
              </h2>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {facilitators.map((member) => (
                  <PersonCard
                    key={member.id}
                    {...memberIdentity(member)}
                    bio={member.userBio}
                    role={<RoleBadge role={roleAssignments[member.id]?.role ?? null} />}
                  />
                ))}
              </div>
            </section>
          )}

          <section aria-labelledby="participants-heading" className="space-y-3">
            {facilitators.length > 0 && (
              <h2
                id="participants-heading"
                className="text-sm font-semibold uppercase tracking-wide text-[var(--color-ink-muted)]"
              >
                Participants
              </h2>
            )}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {others.map((member) => (
                <PersonCard
                  key={member.id}
                  {...memberIdentity(member)}
                  bio={member.userBio}
                  role={<RoleBadge role={roleAssignments[member.id]?.role ?? null} />}
                />
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
