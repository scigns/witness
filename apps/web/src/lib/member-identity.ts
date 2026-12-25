import type { WorkspaceMembershipView } from '@witness/contracts';

/**
 * How to show a member in this workspace. A name chosen for the workspace
 * never appears without the account name, so it cannot pass for another
 * person, and what they say about themselves is kept apart from their role.
 */
export function memberIdentity(member: WorkspaceMembershipView): {
  name: string;
  accountName?: string;
  selfDescription?: string;
} {
  const { profile, userDisplayName } = member;
  const chosen = profile?.displayName ?? null;
  const renamed = chosen !== null && chosen !== userDisplayName;
  const selfDescription = [profile?.title, profile?.department, profile?.affiliation]
    .filter((part) => part !== null && part !== undefined)
    .join(' · ');

  return {
    name: renamed ? chosen : userDisplayName,
    ...(renamed ? { accountName: userDisplayName } : {}),
    ...(selfDescription === '' ? {} : { selfDescription }),
  };
}
