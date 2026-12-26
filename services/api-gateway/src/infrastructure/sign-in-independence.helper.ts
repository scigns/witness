/**
 * Whether a personal sign-in is independent of the work ones (ADR-0036).
 *
 * A personal sign-in is what is left when a job ends, so it is worth nothing
 * if the employer can open it too. Two things are asked of it: that no
 * organisation provided it, and that its address is not in the same mailbox,
 * or at the same organisation, as any work address the account has or had.
 *
 * Addresses only go so far. Witness cannot see that one mailbox forwards to
 * another, or that an employer runs a domain nobody signs in to work with. The
 * owner is asked to confirm that they alone control it, and that stays theirs
 * to answer. Where the domain is not clear, this refuses.
 */

import type { Prisma } from '@prisma/client';

import { sha256 } from './hashing.js';

type Tx = Prisma.TransactionClient;

/** Anybody can have a mailbox at one of these, so sharing the domain says nothing. */
const PUBLIC_MAIL_DOMAINS = new Set([
  'aol.com',
  'bigpond.com',
  'bigpond.net.au',
  'fastmail.com',
  'gmail.com',
  'gmx.com',
  'gmx.net',
  'hey.com',
  'hotmail.co.uk',
  'hotmail.com',
  'icloud.com',
  'live.com',
  'mac.com',
  'mail.com',
  'me.com',
  'msn.com',
  'optusnet.com.au',
  'outlook.com',
  'outlook.com.au',
  'pm.me',
  'proton.me',
  'protonmail.com',
  'tuta.com',
  'tutanota.com',
  'xtra.co.nz',
  'yahoo.co.nz',
  'yahoo.co.uk',
  'yahoo.com',
  'yahoo.com.au',
  'ymail.com',
  'zoho.com',
]);

/** Second-level labels that countries sell names under, as in `example.org.au`. */
const SHARED_SECOND_LEVELS = new Set(
  'ac asn co com edu gen go gob gouv gov govt gv id info iwi law maori mil ne net or org res sch school'.split(
    ' ',
  ),
);

interface Whereabouts {
  /** One mailbox, however its address is written. */
  readonly mailbox: string;
  /** Who runs it, or `null` for a public provider. */
  readonly domain: string | null;
}

export function whereaboutsOf(address: string): Whereabouts {
  const at = address.lastIndexOf('@');
  const host = address
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^googlemail\.com$/, 'gmail.com');
  let name = address.slice(0, at).trim().toLowerCase().split('+')[0]!;
  if (host === 'gmail.com') name = name.replaceAll('.', '');
  const isPublic = PUBLIC_MAIL_DOMAINS.has(host);
  return { mailbox: `${name}@${host}`, domain: isPublic ? null : registrableDomain(host) };
}

/** `mail.example.org.au` and `example.org.au` are run by the same people. */
function registrableDomain(host: string): string {
  const labels = host.split('.');
  const [second, top] = labels.slice(-2);
  const shared = top?.length === 2 && second !== undefined && SHARED_SECOND_LEVELS.has(second);
  return labels.slice(shared ? -3 : -2).join('.');
}

function areSeparate(a: Whereabouts, b: Whereabouts): boolean {
  return a.mailbox !== b.mailbox && (a.domain === null || a.domain !== b.domain);
}

/** Whether two addresses are neither one mailbox nor run by one organisation. */
export function areIndependent(one: string, other: string): boolean {
  return areSeparate(whereaboutsOf(one), whereaboutsOf(other));
}

/**
 * Whether `address`, on the sign-in `linkId` or on one about to be added,
 * keeps the account's personal sign-ins apart from its work ones.
 */
export async function isIndependent(
  tx: Tx,
  userId: string,
  { address, personal, linkId }: { address: string; personal: boolean; linkId: string | null },
): Promise<boolean> {
  const links = await tx.identityLink.findMany({
    where: { userId, personal: !personal, ...(linkId === null ? {} : { id: { not: linkId } }) },
    select: { email: true },
  });
  if (links.some(({ email }) => email !== null && !areIndependent(address, email))) {
    return false;
  }
  if (!personal) return true;
  const { mailboxHash, domainHash } = hashed(whereaboutsOf(address));
  const former = await tx.formerWorkAddress.count({
    where: { userId, OR: [{ mailboxHash }, ...(domainHash === null ? [] : [{ domainHash }])] },
  });
  return former === 0;
}

/** Before a work address leaves an account. */
export async function rememberWorkAddress(
  tx: Tx,
  userId: string,
  address: string,
  recordedAt: Date,
): Promise<void> {
  const { mailboxHash, domainHash } = hashed(whereaboutsOf(address));
  await tx.formerWorkAddress.upsert({
    where: { userId_mailboxHash: { userId, mailboxHash } },
    create: { userId, mailboxHash, domainHash, recordedAt },
    update: { recordedAt },
  });
}

/**
 * Whether an organisation ever invited this address, to itself or to one of
 * its workspaces, and whatever came of it.
 */
export async function wasInvitedByAnOrganisation(tx: Tx, address: string): Promise<boolean> {
  const sameAddress = { equals: address, mode: 'insensitive' } as const;
  return (
    (await tx.workspaceInvitation.count({ where: { invitedEmail: sameAddress } })) > 0 ||
    (await tx.invitationNotification.count({ where: { recipientEmail: sameAddress } })) > 0
  );
}

/**
 * Whether an organisation provided this sign-in. Once it has, no later step
 * makes it personal: not adding another, and not the membership ending.
 */
export async function isProvidedByAnOrganisation(
  tx: Tx,
  userId: string,
  link: { readonly id: string; readonly email: string | null; readonly institutional: boolean },
): Promise<boolean> {
  if (link.institutional) return true;
  // From before it was recorded which sign-in a membership was given to.
  const given = await tx.organisationMembership.count({
    where: { userId, organisation: { personalOwnerId: null }, identityLinkId: null },
  });
  return given > 0 || (link.email !== null && (await wasInvitedByAnOrganisation(tx, link.email)));
}

function hashed({ mailbox, domain }: Whereabouts) {
  return { mailboxHash: sha256(mailbox), domainHash: domain === null ? null : sha256(domain) };
}
