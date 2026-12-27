/**
 * Taking away again, from a restored database, what the security journal says
 * was taken away after the backup.
 *
 * Only that. Where the journal ends with somebody having more than the backup
 * gives them, the backup stands and they are given it again by a person. Where
 * a restriction can only be told in part, the stricter reading is taken, and
 * where neither the backup nor the journal is the lesser, what it was about is
 * withheld until somebody with the authority to has looked at it.
 */

import type { Prisma } from '@prisma/client';
import { z } from 'zod';

import {
  ANONYMOUS_DISPLAY_NAME,
  removeIdentityLink,
  SENSITIVITY_CLASSES,
  toIdentityLinkId,
  toUserId,
  WORKSPACE_STATUSES,
  type Actor,
  type AuditSubjectType,
} from '@witness/domain';

import { destinationHash, settleAddresses } from '../infrastructure/addresses.helper.js';
import { permissionsOf } from '../authz/role-resolution.service.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { sha256 } from '../infrastructure/hashing.js';
import { planErasure } from '../retention/erasure-plan.js';
import { carryOut } from '../retention/erasure.service.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';
import type { SecurityChange } from './evidence.js';

type Tx = Prisma.TransactionClient;

export const REASON = 'database_restored';
export const NOT_USABLE = ['suspended', 'revoked'];
const HOLD = 'Placed again after a restoration. Why it was placed was lost with the database.';

const text = z.string();
const maybe = z.string().nullable();
const at = z.string().datetime({ offset: true });
const maybeAt = at.nullable();

/** `certificate_sha256` is null, or missing, for one from before it was written down. */
const backup = z.object({ sha256: text, taken_at: at, certificate_sha256: maybe.optional() });

/** What each kind says of a thing that is still there. Unknown kinds are refused. */
export const DETAIL = {
  credential: z.object({ provider: text, provider_subject: text, retired_at: at }),
  address: z.object({ address_hash: text, removed_at: at, quarantined_until: at }),
  work_address: z.object({
    user_id: text,
    mailbox_hash: text,
    domain_hash: maybe,
    recorded_at: at,
  }),
  sign_in: z.object({
    user_id: text,
    provider: text,
    provider_subject: text,
    personal: z.boolean(),
    institutional: z.boolean(),
    email_confirmed: z.boolean(),
  }),
  account: z.object({ account_state: text }),
  notification: z.object({ destination_hash: maybe }),
  /** Which copy of the provider's database was relied on. */
  identity_provider: z.object({ binding: maybe, rules: maybe }),
  provider_identity: z.object({
    enabled: z.boolean(),
    removed: z.boolean(),
    address_hash: maybe,
    second_factors: z.array(text),
    second_factor_required: z.boolean(),
    unsettled: z.boolean(),
    changed_at: at,
  }),
  identity_backup: backup,
  witness_backup: backup,
  organisation_membership: z.object({ state: text, identity_link_id: maybe }),
  workspace_membership: z.object({
    workspace_id: text,
    user_id: text,
    affiliation_type: maybe,
    state: text,
    expires_at: maybeAt,
    identity_link_id: maybe,
  }),
  role: z.object({ role: text }),
  workspace: z.object({ status: text }),
  session_hold: z.object({ retention_hold_reason: z.boolean() }),
  record_hold: z.object({ retention_hold_reason: z.boolean() }),
  consent: z.object({
    withdrawn_at: maybeAt,
    superseded_by_record_id: maybe,
    expires_at: maybeAt,
  }),
  participant: z.object({
    withdrawn_at: maybeAt,
    identity_mode: text,
    identity_visibility: text,
  }),
  evidence: z.object({
    withdrawn_at: maybeAt,
    attribution_mode: text,
    identity_visibility: text,
  }),
  knowledge_entity: z.object({ community_restriction_id: maybe, sensitivity_class: text }),
  knowledge_domain: z.object({
    default_sensitivity: text,
    validation_policy: z.object({
      requiresReviewerValidation: z.boolean(),
      requiresCommunityValidation: z.boolean(),
      permitsExternalPublication: z.boolean(),
    }),
  }),
  knowledge_assertion: z.object({
    retracted_at: maybeAt,
    quarantined_at: maybeAt,
    sensitivity_class: text,
    perspective_tags: z.array(text),
  }),
  erasure: z.object({
    workspace_id: text,
    item_type: z.enum(['co_design_session', 'record']),
    item_id: text,
    plan_digest: text,
    confirmed_at: at,
  }),
  erasure_file: z.object({ erasure_id: text, storage_key: text }),
} as const;
type Kind = keyof typeof DETAIL;
type Detail<K extends Kind> = z.infer<(typeof DETAIL)[K]>;

interface Change<K extends Kind> {
  readonly subject: string;
  readonly at: Date;
  /** Null when it was removed altogether. */
  readonly detail: Detail<K> | null;
}

/** The journal by kind. Refuses what this release does not understand, rather than pass it over. */
export class Changes {
  private readonly byKind = new Map<string, Change<Kind>[]>();

  constructor(changes: readonly SecurityChange[]) {
    for (const change of changes) {
      const schema = (DETAIL as Record<string, z.ZodTypeAny | undefined>)[change.kind];
      const detail = change.removed ? null : schema?.safeParse(change.detail);
      if (schema === undefined || detail?.success === false) {
        throw new EvidenceRefusedError(
          `The journal has a change of kind '${change.kind}' that this release cannot apply.`,
        );
      }
      const list = this.byKind.get(change.kind) ?? [];
      list.push({
        subject: change.subject ?? '',
        at: new Date(change.at),
        detail: (detail?.data ?? null) as Detail<Kind> | null,
      });
      this.byKind.set(change.kind, list);
    }
  }

  all<K extends Kind>(kind: K): Detail<K>[] {
    return this.list(kind).flatMap(({ detail }) => (detail === null ? [] : [detail]));
  }

  /** How each ended up. */
  last<K extends Kind>(kind: K): Change<K>[] {
    return [...new Map(this.list(kind).map((change) => [change.subject, change])).values()];
  }

  private list<K extends Kind>(kind: K): Change<K>[] {
    return (this.byKind.get(kind) ?? []) as Change<K>[];
  }
}

/** Gives back the addresses that were removed after the backup, as hashes. */
export async function importRemovals(tx: Tx, changes: Changes): Promise<Set<string>> {
  const skipDuplicates = true;
  const learned = new Set<string>();
  await tx.retiredIdentity.createMany({
    data: changes.all('credential').map((one) => ({
      provider: one.provider,
      providerSubject: one.provider_subject,
      retiredAt: new Date(one.retired_at),
    })),
    skipDuplicates,
  });
  for (const one of changes.all('address')) {
    const { address_hash: addressHash } = one;
    const removal = {
      removedAt: new Date(one.removed_at),
      quarantinedUntil: new Date(one.quarantined_until),
    };
    const known = await tx.removedAddress.findUnique({ where: { addressHash } });
    // One the backup knows of may since have been given to somebody else.
    if (known !== null && known.removedAt >= removal.removedAt) continue;
    learned.add(addressHash);
    await tx.removedAddress.upsert({
      where: { addressHash },
      create: { addressHash, ...removal },
      update: removal,
    });
  }
  const former = changes.all('work_address');
  const accounts = await tx.user.findMany({
    where: { id: { in: former.map((one) => one.user_id) } },
    select: { id: true },
  });
  const here = new Set(accounts.map(({ id }) => id));
  await tx.formerWorkAddress.createMany({
    data: former
      .filter((one) => here.has(one.user_id))
      .map((one) => ({
        userId: one.user_id,
        mailboxHash: one.mailbox_hash,
        domainHash: one.domain_hash,
        recordedAt: new Date(one.recorded_at),
      })),
    skipDuplicates,
  });
  return learned;
}

/** Where one was written down twice, the second time says more. */
function taken(changes: Changes, kind: 'witness_backup' | 'identity_backup') {
  return changes.last(kind).flatMap(({ subject: id, detail }) => {
    if (detail === null) return [];
    const { sha256, taken_at, certificate_sha256: certificateSha256 = null } = detail;
    return [{ id, sha256, takenAt: new Date(taken_at), certificateSha256 }];
  });
}

/**
 * The backups taken since, and whether this database is one of them. A file that
 * nobody wrote down could have been made by anybody who has the certificate.
 */
export async function importBackups(tx: Tx, changes: Changes): Promise<void> {
  for (const { id, ...backup } of taken(changes, 'witness_backup')) {
    await tx.witnessBackup.upsert({ where: { id }, create: { id, ...backup }, update: backup });
  }
  const from = await tx.restoredBackup.findUnique({ where: { id: 1 } });
  if (from === null) return;
  if ((await tx.witnessBackup.count({ where: { sha256: from.sha256 } })) === 0) {
    throw new EvidenceRefusedError(
      'The security archive knows of no such backup as this database was restored from. It was ' +
        'made by somebody else, or its record never arrived. Restore another one.',
    );
  }
  await tx.restoredBackup.deleteMany();
}

/**
 * What happened at the identity provider. Nobody signs in through it until it
 * was reconciled with this database: `lastSegment` is the last that the archive
 * had, and tells whether the provider's own database was in use until then.
 */
export async function importProvider(tx: Tx, changes: Changes, lastSegment: number): Promise<void> {
  for (const { subject: id, detail } of changes.last('provider_identity')) {
    if (detail === null) continue;
    const data = {
      enabled: detail.enabled,
      removed: detail.removed,
      addressHash: detail.address_hash,
      secondFactors: detail.second_factors,
      secondFactorRequired: detail.second_factor_required,
      unsettled: detail.unsettled,
      changedAt: new Date(detail.changed_at),
    };
    await tx.providerIdentity.upsert({ where: { id }, create: { id, ...data }, update: data });
  }
  for (const { id, ...backup } of taken(changes, 'identity_backup')) {
    await tx.identityBackup.upsert({ where: { id }, create: { id, ...backup }, update: backup });
  }
  const last = changes.all('identity_provider').at(-1);
  await tx.identityProviderState.update({
    where: { id: 1 },
    data: {
      ...(last === undefined ? {} : { binding: last.binding, rules: last.rules }),
      ...{ settled: false, recoveredFromSegment: lastSegment },
    },
  });
}

/**
 * Takes retired identities off again, and removed addresses off whatever is
 * left. An address that a sign-in still has at the provider comes back when it
 * is next used, as it always does.
 */
export async function removeSignIns(
  tx: Tx,
  removed: ReadonlySet<string>,
  actor: Actor,
  now: Date,
  quarantineDays: number,
): Promise<number> {
  const wasRemoved = (email: string | null) => email !== null && removed.has(sha256(email));
  const retired = new Set(
    (await tx.retiredIdentity.findMany()).map((one) => `${one.provider} ${one.providerSubject}`),
  );
  const affected = new Map<string, string | null>();
  let count = 0;
  for (const link of await tx.identityLink.findMany({ orderBy: { id: 'asc' } })) {
    if (retired.has(`${link.provider} ${link.providerSubject}`)) {
      await tx.identityLink.delete({ where: { id: link.id } });
      const event = removeIdentityLink(
        { ...link, id: toIdentityLinkId(link.id), userId: toUserId(link.userId) },
        actor,
      );
      const metadata = { ...event.metadata, reason: REASON };
      await appendAuditEvent(tx, 'user', link.userId, { ...event, metadata }, now);
      count += 1;
    } else if (wasRemoved(link.email)) {
      await tx.identityLink.update({ where: { id: link.id }, data: { email: null } });
    } else {
      continue;
    }
    affected.set(link.userId, link.email);
  }
  // Including accounts that nobody had signed in to when the backup was taken:
  // whoever is given the address next must not find one waiting.
  for (const { id, email, notificationEmail } of await tx.user.findMany({
    select: { id: true, email: true, notificationEmail: true },
  })) {
    if (affected.has(id)) continue;
    const gone = [email, notificationEmail].find(wasRemoved);
    if (gone !== undefined) affected.set(id, gone);
  }
  for (const [userId, address] of affected) {
    const others = await tx.identityLink.findMany({
      where: { userId, personal: true, email: { not: null } },
      orderBy: [{ linkedAt: 'asc' }, { id: 'asc' }],
    });
    const change = { removed: address, fallback: others[0]?.email ?? null, quarantineDays };
    await settleAddresses(tx, userId, change, actor, now);
  }
  return count;
}

/** Accounts with a personal sign-in, before any is taken off again. */
export async function withPersonalSignIn(tx: Tx): Promise<string[]> {
  const links = await tx.identityLink.findMany({
    where: { personal: true },
    distinct: ['userId'],
    select: { userId: true },
  });
  return links.map(({ userId }) => userId);
}

/**
 * What the remaining sign-ins are, as it was written down: provided by an
 * organisation, or with an address nobody vouches for now. Neither is undone.
 *
 * Which one is personal decides what all the others reach, so that has to be as
 * it was too. A sign-in the backup has is personal again if it was. One added
 * after the backup is gone, and then the account is marked: the rest stay as
 * limited as they were beside it, and none of them can take its place.
 */
export async function reclassifySignIns(
  tx: Tx,
  changes: Changes,
  hadPersonal: readonly string[],
  actor: Actor,
  now: Date,
): Promise<{ readonly changed: number; readonly personalLost: number }> {
  const note = noting(tx, actor, now);
  for (const { subject: id, detail } of changes.last('sign_in')) {
    if (detail === null) continue;
    const row = await tx.identityLink.findUnique({ where: { id } });
    if (row === null || row.userId !== detail.user_id) continue;
    const institutional = row.institutional || detail.institutional;
    const data = {
      institutional,
      personal: detail.personal && (row.personal || !institutional),
      emailConfirmed: row.emailConfirmed && detail.email_confirmed,
    };
    if (
      data.institutional === row.institutional &&
      data.personal === row.personal &&
      data.emailConfirmed === row.emailConfirmed
    ) {
      continue;
    }
    await tx.identityLink.update({ where: { id }, data });
    await note('user', row.userId, {
      signIn: id,
      personal: String(data.personal),
      institutional: String(data.institutional),
      addressWithheld: String(!data.emailConfirmed),
    });
  }
  const everPersonal = new Set([
    ...hadPersonal,
    ...changes.all('sign_in').flatMap((one) => (one.personal ? [one.user_id] : [])),
  ]);
  const lost = await tx.user.findMany({
    where: {
      id: { in: [...everPersonal] },
      personalSignInLostAt: null,
      identityLinks: { none: { personal: true } },
    },
    select: { id: true },
  });
  for (const { id } of lost) {
    await tx.user.update({ where: { id }, data: { personalSignInLostAt: now } });
    await note('user', id, { personalSignIn: 'lost' });
  }
  return { changed: note.count() - lost.length, personalLost: lost.length };
}

/**
 * Where each account is written to. The backup may have a former employer's
 * address where its owner had chosen another since. If one of the account's
 * sign-ins still has the address they chose, that is it again. If not, nobody
 * can tell what it was, and nothing is sent until they choose.
 */
export async function restoreDestinations(
  tx: Tx,
  changes: Changes,
  actor: Actor,
  now: Date,
): Promise<number> {
  const note = noting(tx, actor, now);
  let withheld = 0;
  for (const { subject: id, detail } of changes.last('notification')) {
    const user = await tx.user.findUnique({
      where: { id },
      select: {
        ...{ email: true, notificationEmail: true, notificationWithheldAt: true },
        identityLinks: { where: { email: { not: null } }, select: { email: true } },
      },
    });
    if (user === null) continue;
    const recorded = detail?.destination_hash ?? null;
    const isIt = (address: string | null): address is string =>
      address !== null && recorded === destinationHash(id, address);
    const writesTo = user.notificationEmail ?? user.email;
    if (user.notificationWithheldAt === null && isIt(writesTo)) continue;
    const chosen = user.identityLinks.map(({ email }) => email).find(isIt);
    if (chosen !== undefined) {
      const data = { notificationEmail: chosen, notificationWithheldAt: null };
      await tx.user.update({ where: { id }, data });
      await note('user', id, { notifications: 'as_chosen' });
      continue;
    }
    withheld += 1;
    if (user.notificationWithheldAt !== null) continue;
    await tx.user.update({ where: { id }, data: { notificationWithheldAt: now } });
    await note('user', id, { notifications: 'withheld' });
  }
  return withheld;
}

/** Carried out again, by nobody's decision but the one that was made then. */
export async function repeatErasures(
  tx: Tx,
  changes: Changes,
  actor: Actor,
  now: Date,
): Promise<number> {
  let count = 0;
  for (const { subject, detail } of changes.last('erasure')) {
    if (detail === null) continue;
    const { workspace_id: workspaceId, item_type: type, item_id: id } = detail;
    const where = { where: { id, workspaceId } };
    const here =
      type === 'record' ? await tx.record.count(where) : await tx.coDesignSession.count(where);
    // Made and erased since the backup.
    if (here === 0) continue;
    const { organisation } = await tx.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { organisation: { select: { personalOwnerId: true } } },
    });
    const ownerId = organisation.personalOwnerId;
    const place = ownerId === null ? workspaceId : { ownerId };
    const plan = await planErasure(tx, place, type, id, 'system:restoration', true);
    const repeats = {
      planDigest: detail.plan_digest,
      confirmedAt: new Date(detail.confirmed_at).toISOString(),
    };
    await carryOut(tx, subject, type, id, plan, actor, now, repeats);
    count += 1;
  }
  return count;
}

/**
 * The files that those erasures were to remove, also of items that were made
 * after the backup, which nothing else here speaks of. They may still be in the
 * file store, which no restoration of a database changes.
 */
export async function importErasedFiles(tx: Tx, changes: Changes): Promise<number> {
  const files = changes.all('erasure_file').map((one) => ({
    ...{ storageKey: one.storage_key, erasureId: one.erasure_id },
  }));
  return (await tx.erasedFile.createMany({ data: files, skipDuplicates: true })).count;
}

/**
 * Which of two roles a person is left with: the one that permits nothing the
 * other does not. `null` when each permits something of its own.
 */
export function lesserRole(restored: string, recorded: string, scopeType: string): string | null {
  const [had, has] = [permissionsOf(restored, scopeType), permissionsOf(recorded, scopeType)];
  if (had === null || has === null) return null;
  const within = (one: ReadonlySet<string>, other: ReadonlySet<string>) =>
    [...one].every((permission) => other.has(permission));
  if (within(has, had)) return recorded;
  return within(had, has) ? restored : null;
}

const ATTRIBUTION = ['attributed', 'pseudonymous', 'anonymous'];
const stricter = (order: readonly string[], one: string, other: string): string =>
  order.indexOf(one) > order.indexOf(other) ? one : other;
const earliest = (one: Date | null, other: string | null): Date | null => {
  if (other === null) return one;
  const then = new Date(other);
  return one === null || then < one ? then : one;
};

/**
 * Which sign-in a membership was given to last, if the account still has it.
 * Otherwise none: a sign-in that reaches only what it was given does not reach
 * that, so this never opens anything.
 */
async function bindingOf(tx: Tx, userId: string, signInId: string | null): Promise<string | null> {
  if (signInId === null) return null;
  const link = await tx.identityLink.findFirst({
    where: { id: signInId, userId },
    select: { id: true },
  });
  return link?.id ?? null;
}

/** Accounts, memberships and roles. */
export async function reduceAccess(
  tx: Tx,
  changes: Changes,
  actor: Actor,
  now: Date,
): Promise<{ readonly reduced: number; readonly rolesWithheld: number }> {
  const note = noting(tx, actor, now);
  for (const { subject: id, detail } of changes.last('account')) {
    const state = detail?.account_state ?? '';
    if (state !== 'suspended' && state !== 'deactivated') continue;
    const { count } = await tx.user.updateMany({
      where: { id, accountState: { notIn: [state, 'deactivated'] } },
      data: { accountState: state },
    });
    if (count > 0) await note('user', id, { accountState: state });
  }
  for (const { subject: id, detail } of changes.last('organisation_membership')) {
    const row = await tx.organisationMembership.findUnique({ where: { id } });
    if (row === null) continue;
    const said = detail?.state ?? 'revoked';
    const state = NOT_USABLE.includes(said) && row.state !== 'revoked' ? said : row.state;
    const identityLinkId =
      detail === null
        ? row.identityLinkId
        : await bindingOf(tx, row.userId, detail.identity_link_id);
    if (state === row.state && identityLinkId === row.identityLinkId) continue;
    await tx.organisationMembership.update({
      where: { id },
      data: { state, identityLinkId, updatedAt: now },
    });
    await note('organisation_membership', id, { state, signIn: identityLinkId ?? 'none' });
  }
  for (const { subject: id, detail } of changes.last('workspace_membership')) {
    const row = await tx.workspaceMembership.findUnique({ where: { id } });
    if (row === null) {
      if (detail !== null) await closeWorkspace(tx, id, detail, note, now);
      continue;
    }
    const said = detail?.state ?? 'revoked';
    const state = NOT_USABLE.includes(said) && row.state !== 'revoked' ? said : row.state;
    const expiresAt = earliest(row.expiresAt, detail?.expires_at ?? null);
    const identityLinkId =
      detail === null
        ? row.identityLinkId
        : await bindingOf(tx, row.userId, detail.identity_link_id);
    if (
      state === row.state &&
      expiresAt?.getTime() === row.expiresAt?.getTime() &&
      identityLinkId === row.identityLinkId
    ) {
      continue;
    }
    await tx.workspaceMembership.update({
      where: { id },
      data: { state, expiresAt, identityLinkId, updatedAt: now },
    });
    await note('workspace_membership', id, { state, signIn: identityLinkId ?? 'none' });
  }
  let rolesWithheld = 0;
  for (const { subject: id, detail } of changes.last('role')) {
    const row = await tx.roleAssignment.findUnique({ where: { id } });
    if (row === null || row.role === detail?.role) continue;
    const role = detail === null ? null : lesserRole(row.role, detail.role, row.scopeType);
    if (role === row.role) continue;
    if (role !== null) {
      await tx.roleAssignment.update({ where: { id }, data: { role, updatedAt: now } });
      await note('role_assignment', id, { role });
      continue;
    }
    await tx.roleAssignment.delete({ where: { id } });
    if (detail !== null) rolesWithheld += 1;
    await note('role_assignment', id, {
      role: 'none',
      userId: row.userId,
      // Both, for whoever decides which of them it should be.
      ...(detail === null ? {} : { withheld: 'review', restored: row.role, recorded: detail.role }),
    });
  }
  return { reduced: note.count(), rolesWithheld };
}

/**
 * A membership made after the backup that ended, or was to end. Without it, a
 * colleague would have again what they inherit from the organisation. Suspended
 * also where it had not ended yet: an administrator can lift that.
 */
async function closeWorkspace(
  tx: Tx,
  id: string,
  detail: Detail<'workspace_membership'>,
  note: Note,
  now: Date,
): Promise<void> {
  const { workspace_id: workspaceId, user_id: userId } = detail;
  if (!NOT_USABLE.includes(detail.state) && detail.expires_at === null) return;
  const inherits = await tx.workspace.count({
    where: { id: workspaceId, organisation: { memberships: { some: { userId } } } },
  });
  const other = await tx.workspaceMembership.count({ where: { workspaceId, userId } });
  if (inherits === 0 || other > 0) return;
  const state = NOT_USABLE.includes(detail.state) ? detail.state : 'suspended';
  await tx.workspaceMembership.create({
    data: {
      ...{ id, workspaceId, userId, state, createdAt: now, updatedAt: now },
      affiliationType: detail.affiliation_type,
      expiresAt: earliest(null, detail.expires_at),
      identityLinkId: await bindingOf(tx, userId, detail.identity_link_id),
    },
  });
  await note('workspace_membership', id, { state, made: 'after_the_backup' });
}

/** Programs, holds, consent and knowledge. Returns how many were restricted again. */
export async function restrictAgain(
  tx: Tx,
  changes: Changes,
  actor: Actor,
  now: Date,
): Promise<number> {
  const note = noting(tx, actor, now);
  for (const { subject: id, detail } of changes.last('workspace')) {
    const row = await tx.workspace.findUnique({ where: { id } });
    if (row === null || detail === null) continue;
    const status = stricter(WORKSPACE_STATUSES, detail.status, row.status);
    if (status === row.status || !['closed', 'archived'].includes(status)) continue;
    await tx.workspace.update({ where: { id }, data: { status, version: { increment: 1 } } });
    await note('workspace', id, { status });
  }
  const hold = { where: { retentionHoldReason: null }, data: { retentionHoldReason: HOLD } };
  for (const { subject: id, detail } of changes.last('session_hold')) {
    if (detail?.retention_hold_reason !== true) continue;
    const { count } = await tx.coDesignSession.updateMany({
      ...hold,
      where: { ...hold.where, id },
    });
    if (count > 0) await note('co_design_session', id, { hold: 'placed' });
  }
  for (const { subject: id, detail } of changes.last('record_hold')) {
    if (detail?.retention_hold_reason !== true) continue;
    const { count } = await tx.record.updateMany({ ...hold, where: { ...hold.where, id } });
    if (count > 0) await note('record', id, { hold: 'placed' });
  }
  await withdrawConsent(tx, changes, note, now);
  await restrictKnowledge(tx, changes, note);
  return note.count();
}

async function withdrawConsent(tx: Tx, changes: Changes, note: Note, now: Date): Promise<void> {
  for (const { subject: id, at: when, detail } of changes.last('consent')) {
    const row = await tx.participantConsentRecord.findUnique({ where: { id } });
    if (row === null || detail === null || row.withdrawnAt !== null) continue;
    // What they said instead is lost, so nothing may be taken as agreed.
    const replaced = detail.superseded_by_record_id !== null && row.supersededByRecordId === null;
    const withdrawnAt =
      detail.withdrawn_at !== null ? new Date(detail.withdrawn_at) : replaced ? when : null;
    const expiresAt = earliest(row.expiresAt, detail.expires_at);
    if (withdrawnAt === null && expiresAt?.getTime() === row.expiresAt?.getTime()) continue;
    await tx.participantConsentRecord.update({
      where: { id },
      data: { withdrawnAt, expiresAt, updatedAt: now, version: { increment: 1 } },
    });
    if (withdrawnAt !== null) {
      await tx.sessionParticipant.update({
        where: { id: row.participantId },
        data: { consentStatusSummary: 'withdrawn' },
      });
    }
    await note('participant_consent_record', id, {
      consent: withdrawnAt === null ? 'ends_sooner' : replaced ? 'replaced' : 'withdrawn',
    });
  }
  for (const { subject: id, detail } of changes.last('participant')) {
    const row = await tx.sessionParticipant.findUnique({ where: { id } });
    if (row === null || detail === null) continue;
    // The name they chose instead is lost too, so none is shown.
    const hidden =
      ATTRIBUTION_OF_MODE.indexOf(detail.identity_mode) >
      ATTRIBUTION_OF_MODE.indexOf(row.identityMode);
    const data = {
      withdrawnAt: earliest(row.withdrawnAt, detail.withdrawn_at),
      identityVisibility: stricter(VISIBILITY, detail.identity_visibility, row.identityVisibility),
      ...(hidden
        ? { identityMode: 'anonymous', displayName: ANONYMOUS_DISPLAY_NAME, preferredName: null }
        : {}),
    };
    if (
      !hidden &&
      data.withdrawnAt?.getTime() === row.withdrawnAt?.getTime() &&
      data.identityVisibility === row.identityVisibility
    ) {
      continue;
    }
    await tx.sessionParticipant.update({
      where: { id },
      data: { ...data, updatedAt: now, version: { increment: 1 } },
    });
    await note('session_participant', id, { hidden: String(hidden) });
  }
  for (const { subject: id, detail } of changes.last('evidence')) {
    const row = await tx.evidence.findUnique({ where: { id } });
    if (row === null || detail === null) continue;
    const data = {
      withdrawnAt: earliest(row.withdrawnAt, detail.withdrawn_at),
      attributionMode: ATTRIBUTION.includes(row.attributionMode)
        ? stricter(
            ATTRIBUTION,
            // Without a source at all. That it had one is what must not show.
            ATTRIBUTION.includes(detail.attribution_mode) ? detail.attribution_mode : 'anonymous',
            row.attributionMode,
          )
        : row.attributionMode,
      identityVisibility: stricter(VISIBILITY, detail.identity_visibility, row.identityVisibility),
    };
    if (
      data.withdrawnAt?.getTime() === row.withdrawnAt?.getTime() &&
      data.attributionMode === row.attributionMode &&
      data.identityVisibility === row.identityVisibility
    ) {
      continue;
    }
    await tx.evidence.update({
      where: { id },
      data: { ...data, updatedAt: now, version: { increment: 1 } },
    });
    await note('evidence', id, { withdrawn: String(data.withdrawnAt !== null) });
  }
}
const ATTRIBUTION_OF_MODE = ['named', 'pseudonymous', 'anonymous'];
const VISIBILITY = ['visible_to_all_participants', 'facilitators_only'];

async function restrictKnowledge(tx: Tx, changes: Changes, note: Note): Promise<void> {
  for (const { subject: id, detail } of changes.last('knowledge_entity')) {
    const row = await tx.knowledgeEntity.findUnique({ where: { id } });
    if (row === null || detail === null) continue;
    const communityRestrictionId = row.communityRestrictionId ?? detail.community_restriction_id;
    const sensitivityClass = stricter(
      SENSITIVITY_CLASSES,
      detail.sensitivity_class,
      row.sensitivityClass,
    );
    if (
      communityRestrictionId === row.communityRestrictionId &&
      sensitivityClass === row.sensitivityClass
    ) {
      continue;
    }
    await tx.knowledgeEntity.update({
      where: { id },
      data: { communityRestrictionId, sensitivityClass, version: { increment: 1 } },
    });
    await note('knowledge_entity', id, { sensitivityClass });
  }
  for (const { subject: id, detail } of changes.last('knowledge_domain')) {
    const row = await tx.knowledgeDomain.findUnique({ where: { id } });
    if (row === null || detail === null) continue;
    const has = DETAIL.knowledge_domain.shape.validation_policy.parse(row.validationPolicy);
    const said = detail.validation_policy;
    const validationPolicy = {
      requiresReviewerValidation: has.requiresReviewerValidation || said.requiresReviewerValidation,
      requiresCommunityValidation:
        has.requiresCommunityValidation || said.requiresCommunityValidation,
      permitsExternalPublication: has.permitsExternalPublication && said.permitsExternalPublication,
    };
    const defaultSensitivity = stricter(
      SENSITIVITY_CLASSES,
      detail.default_sensitivity,
      row.defaultSensitivity,
    );
    await tx.knowledgeDomain.update({
      where: { id },
      data: { validationPolicy, defaultSensitivity, version: { increment: 1 } },
    });
    await note('knowledge_domain', id, { defaultSensitivity });
  }
  for (const { subject: id, detail } of changes.last('knowledge_assertion')) {
    const row = await tx.knowledgeAssertion.findUnique({ where: { id } });
    if (row === null || detail === null) continue;
    const tag = 'community_restricted';
    const tagged = detail.perspective_tags.includes(tag) && !row.perspectiveTags.includes(tag);
    await tx.knowledgeAssertion.update({
      where: { id },
      data: {
        retractedAt: earliest(row.retractedAt, detail.retracted_at),
        quarantinedAt: earliest(row.quarantinedAt, detail.quarantined_at),
        sensitivityClass: stricter(
          SENSITIVITY_CLASSES,
          detail.sensitivity_class,
          row.sensitivityClass,
        ),
        perspectiveTags: tagged ? [...row.perspectiveTags, tag] : row.perspectiveTags,
        version: { increment: 1 },
      },
    });
    await note('knowledge_assertion', id, { retracted: String(detail.retracted_at !== null) });
  }
}

interface Note {
  (type: AuditSubjectType, id: string, what: Record<string, string>): Promise<void>;
  count(): number;
}

/** One action for all of it: nobody decided this now, and it must not look as if they had. */
function noting(tx: Tx, actor: Actor, now: Date): Note {
  let count = 0;
  const note = async (type: AuditSubjectType, id: string, what: Record<string, string>) => {
    count += 1;
    const metadata = { ...what, reason: REASON };
    const event = { action: 'security_change.reapplied', actor, metadata } as const;
    await appendAuditEvent(tx, type, id, event, now);
  };
  return Object.assign(note, { count: () => count });
}
