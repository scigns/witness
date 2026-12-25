import type { WorkspaceMembershipView } from '@witness/contracts';

/**
 * How to show a member in this workspace. A name chosen for the workspace
 * never appears without the account name, so it cannot pass for another person.
 */
export function memberIdentity(member: WorkspaceMembershipView): {
  name: string;
  subtitle?: string;
} {
  const { profile, userDisplayName } = member;
  const chosen = profile?.displayName ?? null;
  const renamed = chosen !== null && chosen !== userDisplayName;
  const subtitle = [
    renamed ? `Account: ${userDisplayName}` : null,
    profile?.title,
    profile?.department,
    profile?.affiliation,
  ]
    .filter((part) => part !== null && part !== undefined)
    .join(' · ');

  return { name: renamed ? chosen : userDisplayName, ...(subtitle === '' ? {} : { subtitle }) };
}
