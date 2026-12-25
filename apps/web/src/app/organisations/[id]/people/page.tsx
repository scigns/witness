'use client';

/**
 * Organisation dashboard — People.
 *
 * Membership/role management, split out of the old all-in-one organisation
 * page. `permittedActions` comes from the server, same reasoning as the
 * record detail page: the client renders what the domain says is possible
 * rather than reimplementing the membership state machine.
 */

import Link from 'next/link';
import { use, useCallback, useEffect, useState } from 'react';

import type {
  MembershipAction,
  OrganisationMembershipView,
  OrganisationSummary,
  RoleAssignmentView,
  RoleDefinition,
  UserSummary,
  WitnessRole,
} from '@witness/contracts';

import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import {
  Button,
  Card,
  ErrorNotice,
  MembershipStateBadge,
  RoleAssignmentControl,
} from '@/components/ui';
import { OffboardingPanel } from '@/components/offboarding-panel';
import { OrganisationNav } from '@/components/organisation-nav';

const ACTION_LABELS: Record<MembershipAction['action'], string> = {
  activate: 'Activate',
  suspend: 'Suspend access',
  revoke: 'Revoke membership',
};

export default function OrganisationPeoplePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { user, ready } = useSession();

  const [organisation, setOrganisation] = useState<OrganisationSummary | null>(null);
  const [memberships, setMemberships] = useState<OrganisationMembershipView[]>([]);
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [usersUnavailable, setUsersUnavailable] = useState(false);
  const [roles, setRoles] = useState<RoleDefinition[]>([]);
  const [roleAssignments, setRoleAssignments] = useState<Record<string, RoleAssignmentView>>({});
  const [selectedUserId, setSelectedUserId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [leavingId, setLeavingId] = useState<string | null>(null);

  const load = useCallback(
    async (cancelledRef: { current: boolean }) => {
      try {
        const [organisationsResult, membershipsResult, rolesResult] = await Promise.all([
          api.listOrganisations(user),
          api.listOrganisationMemberships(id, user),
          api.listRoles(user),
        ]);
        if (cancelledRef.current) return;

        setOrganisation(organisationsResult.organisations.find((o) => o.id === id) ?? null);
        setMemberships(membershipsResult.memberships);
        setRoles(rolesResult.roles);

        try {
          // Reads the platform-wide user directory, which today's domain
          // model has no role for anyone to hold (see
          // `RoleResolutionService.globalGrantTiers` and `prisma/invite.ts`)
          // — an organisation admin gets `FORBIDDEN` here even though
          // everything else on this page is properly in their scope.
          const usersResult = await api.listUsers(user);
          if (cancelledRef.current) return;
          setUsers(usersResult.users);
          setUsersUnavailable(false);
        } catch {
          if (cancelledRef.current) return;
          setUsers([]);
          setUsersUnavailable(true);
        }

        const assignments = await Promise.all(
          membershipsResult.memberships.map((membership) =>
            api.getOrganisationRoleAssignment(id, membership.id, user),
          ),
        );
        if (cancelledRef.current) return;
        setRoleAssignments(Object.fromEntries(assignments.map((a) => [a.membershipId, a])));

        setError(null);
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

  const memberUserIds = new Set(memberships.map((m) => m.userId));
  const leaving = memberships.find((m) => m.id === leavingId);
  const eligibleUsers = users.filter((candidate) => !memberUserIds.has(candidate.id));

  const addMember = async () => {
    if (selectedUserId === '') return;
    setBusy(true);
    try {
      await api.addOrganisationMembership(id, { userId: selectedUserId }, user);
      setSelectedUserId('');
      await load({ current: false });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const applyAction = async (membershipId: string, action: MembershipAction['action']) => {
    setBusy(true);
    try {
      await api.transitionOrganisationMembership(id, membershipId, { action }, user);
      await load({ current: false });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const assignRole = async (membershipId: string, role: string) => {
    setBusy(true);
    try {
      await api.assignOrganisationRole(id, membershipId, { role: role as WitnessRole }, user);
      await load({ current: false });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const removeRole = async (membershipId: string) => {
    setBusy(true);
    try {
      await api.removeOrganisationRole(id, membershipId, user);
      await load({ current: false });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <p role="status" className="text-[var(--color-ink-muted)]">
        Loading…
      </p>
    );
  }

  if (organisation === null) {
    return (
      <div className="space-y-4">
        <ErrorNotice message={error ?? `No organisation with id '${id}'.`} />
        <Link href="/organisations" className="text-sm underline">
          ← Back to organisations
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Link href="/organisations" className="inline-block text-sm underline">
        ← Back to organisations
      </Link>

      {error !== null && <ErrorNotice message={error} />}

      <h1 className="text-2xl font-semibold tracking-tight">{organisation.name}</h1>

      <OrganisationNav organisationId={id} />

      <section aria-labelledby="add-member-heading">
        <h2 id="add-member-heading" className="mb-3 text-lg font-semibold">
          Add an existing Witness user
        </h2>
        <Card className="space-y-3">
          {usersUnavailable ? (
            <p className="text-sm text-[var(--color-ink-muted)]">
              You can&apos;t browse the full user directory from here — that needs a
              platform-administrator role nobody holds yet, by design (see{' '}
              <code>prisma/invite.ts</code>). This only affects moving someone who already has a
              Witness account into this organisation; use the{' '}
              <Link href={`/organisations/${id}/invitations`} className="underline">
                Invitations
              </Link>{' '}
              tab for anyone new.
            </p>
          ) : eligibleUsers.length === 0 ? (
            <p className="text-sm text-[var(--color-ink-muted)]">
              Every registered user is already a member, or none exist yet. Use the{' '}
              <Link href={`/organisations/${id}/invitations`} className="underline">
                Invitations
              </Link>{' '}
              tab to register someone new.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="userId" className="sr-only">
                User to add
              </label>
              <select
                id="userId"
                value={selectedUserId}
                onChange={(event) => setSelectedUserId(event.target.value)}
                className="rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
              >
                <option value="">Choose a user…</option>
                {eligibleUsers.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.displayName}
                    {candidate.email !== null && ` (${candidate.email})`}
                  </option>
                ))}
              </select>
              <Button
                variant="primary"
                disabled={busy || selectedUserId === ''}
                onClick={() => void addMember()}
              >
                Add to organisation
              </Button>
            </div>
          )}
        </Card>
      </section>

      <section aria-labelledby="members-heading">
        <h2 id="members-heading" className="mb-3 text-lg font-semibold">
          Members
        </h2>
        {memberships.length === 0 ? (
          <Card>
            <p className="text-sm text-[var(--color-ink-muted)]">No members yet.</p>
          </Card>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <caption className="sr-only">Organisation members and their status</caption>
              <thead>
                <tr className="border-b border-[var(--color-line)]">
                  <th scope="col" className="py-2 pr-4 font-medium">
                    User
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Membership status
                  </th>
                  <th scope="col" className="py-2 pr-4 font-medium">
                    Role
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                {memberships.map((membership) => {
                  const assignment: RoleAssignmentView = roleAssignments[membership.id] ?? {
                    membershipId: membership.id,
                    userId: membership.userId,
                    userEmail: membership.userEmail,
                    userDisplayName: membership.userDisplayName,
                    role: null,
                    roleLabel: null,
                    permittedActions: [],
                    updatedAt: null,
                  };

                  return (
                    <tr key={membership.id} className="border-b border-[var(--color-line)]">
                      <td className="py-3 pr-4">
                        <div className="font-medium">{membership.userDisplayName}</div>
                        <div className="text-xs text-[var(--color-ink-muted)]">
                          {membership.userEmail}
                        </div>
                      </td>
                      <td className="py-3 pr-4">
                        <MembershipStateBadge state={membership.state} />
                      </td>
                      <td className="py-3 pr-4">
                        <RoleAssignmentControl
                          roles={roles}
                          assignment={assignment}
                          busy={busy}
                          onAssign={(role) => void assignRole(membership.id, role)}
                          onRemove={() => void removeRole(membership.id)}
                        />
                      </td>
                      <td className="py-3">
                        <div className="flex flex-wrap gap-2">
                          {membership.permittedActions.map((action) => (
                            <Button
                              key={action}
                              variant={action === 'revoke' ? 'danger' : 'secondary'}
                              disabled={busy}
                              onClick={() =>
                                action === 'revoke'
                                  ? setLeavingId(membership.id)
                                  : void applyAction(membership.id, action)
                              }
                            >
                              {ACTION_LABELS[action]}
                            </Button>
                          ))}
                          {membership.state === 'revoked' && (
                            <Button
                              variant="secondary"
                              disabled={busy}
                              onClick={() => setLeavingId(membership.id)}
                            >
                              Hand over
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {leaving !== undefined && (
        <OffboardingPanel
          key={leaving.id}
          organisationId={id}
          membership={leaving}
          colleagues={memberships.filter(
            (m) => m.state !== 'suspended' && m.state !== 'revoked' && m.id !== leaving.id,
          )}
          onEndMembership={async () => {
            await api.transitionOrganisationMembership(id, leaving.id, { action: 'revoke' }, user);
            await load({ current: false });
          }}
          onClose={() => setLeavingId(null)}
        />
      )}
    </div>
  );
}
