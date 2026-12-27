/**
 * What a restored Keycloak must no longer do, applied to its database while it
 * is stopped, in one transaction.
 *
 * Its backup is from before some passwords were replaced, sessions ended and
 * identities were closed, and Keycloak does not tell anybody of the first two.
 * So nothing that opened it then opens it now. Accounts, their ids and what
 * they are linked to stay as they are. Everyone chooses a new password, by a
 * link to an address that Witness and the backup agree on.
 */

import type { Evidence, Known, Link } from './settlement.js';
import { SECOND_FACTOR_TYPES, type ProviderDb } from './provider-schema.js';
import { destinationHash } from '../infrastructure/addresses.helper.js';
import { EvidenceRefusedError } from '../security-journal/segment.js';

export interface ExpectedClient {
  readonly clientId: string;
  /** Empty for a public one. */
  readonly secret: string;
  readonly redirectUri: string;
  readonly webOrigin: string;
}

/** Those Keycloak makes in every realm. Any other than these and Witness's own is switched off. */
const BUILT_IN = [
  ...['account', 'account-console', 'admin-cli', 'broker'],
  ...['realm-management', 'security-admin-console'],
];
/** What every realm made from an earlier release's file started with, for testing. */
const TEST_ACCOUNTS = ['witness-dev-tester', 'witness-dev-unknown'];

interface Identity {
  readonly id: string;
  readonly email: string | null;
  readonly enabled: boolean;
}

/** Ways in that Witness knows nothing of, and so could not close. */
export async function requireOnlyItsOwnSignIns(tx: ProviderDb): Promise<void> {
  const [{ found }] = await tx.$queryRaw<[{ found: boolean }]>`
    SELECT EXISTS (SELECT 1 FROM public.identity_provider)
        OR EXISTS (SELECT 1 FROM public.user_federation_provider)
        OR EXISTS (SELECT 1 FROM public.component
                   WHERE "provider_type" = 'org.keycloak.storage.UserStorageProvider') AS "found"`;
  if (found) {
    throw new EvidenceRefusedError(
      'That Keycloak signs people in through another provider or directory as well. What was ' +
        'revoked there cannot be told, so this cannot settle it.',
    );
  }
}

/** Anybody who read the source knows their names. */
export async function requireNoTestAccounts(tx: ProviderDb, realmId: string): Promise<void> {
  const found = await tx.$queryRaw<{ username: string }[]>`
    SELECT "username" FROM public.user_entity
    WHERE "realm_id" = ${realmId} AND "username" = ANY (${TEST_ACCOUNTS}) ORDER BY 1`;
  if (found.length > 0) {
    const names = found.map(({ username }) => username).join(', ');
    throw new EvidenceRefusedError(
      `That Keycloak has accounts that are only for testing (${names}). Delete them first.`,
    );
  }
}

/** Why this one may not be used any more, or null. */
export function reasonToClose(
  { id, email }: Identity,
  link: Link | undefined,
  known: Known | undefined,
  retired: ReadonlySet<string>,
): 'retired' | 'revoked' | 'unheard' | 'address' | null {
  if (retired.has(id)) return 'retired';
  // Witness hears of each one within seconds, so nothing can be said of this.
  if (known === undefined) return 'unheard';
  if (known.removed || !known.enabled) return 'revoked';
  // Whoever has that mailbox now could be somebody else than its owner then.
  const now = email === null ? null : destinationHash(id, email);
  if (now !== known.addressHash) return 'address';
  if (link !== undefined && (email === null || link.email !== email.toLowerCase()))
    return 'address';
  return null;
}

interface Factor {
  readonly id: string;
  readonly type: string;
  /** As Witness knows it: see `witness_identity.factor`. */
  readonly name: string;
}

/**
 * What a copy's second factors are worth now. Those that Witness does not know
 * were taken away since. Where one kind that is asked for has none left, it was
 * set up or replaced since, and nobody but its owner could tell whose the new
 * one would be: a mailbox alone must not open what needed more than that.
 */
export function settleFactors(
  there: readonly Factor[],
  known: Pick<Known, 'secondFactors'>,
): { readonly revoked: readonly string[]; readonly lost: boolean } {
  const current = there.filter(({ name }) => known.secondFactors.includes(name));
  const kinds = new Set(known.secondFactors.map((name) => name.split(':')[0]));
  return {
    revoked: there.filter((one) => !current.includes(one)).map(({ id }) => id),
    lost: [...kinds].some((kind) => !current.some(({ type }) => type === kind)),
  };
}

export interface Reconciled {
  readonly identities: number;
  /** Removed from a Witness account at some time. */
  readonly retired: number;
  /** Disabled or deleted at the provider after the backup. */
  readonly revoked: number;
  /** Their address is not the one Witness knows, so nobody could reset them safely. */
  readonly addressesInDoubt: number;
  /** In the backup, and never heard of by Witness. */
  readonly unheard: number;
  /** Closed, because the backup lacks the second factor they have. */
  readonly secondFactorsMissing: number;
  /** Second factors that were taken away after the backup. */
  readonly secondFactorsRevoked: number;
  /** Closed, because an address or second factor was changing when the host was lost. */
  readonly unsettled: number;
  /** The rules for signing in are not known to be the last ones, so the realm is switched off. */
  readonly signInRulesDiffer: boolean;
  readonly credentialsSetAside: number;
}

/** For a copy that may be older than what happened last. */
export async function reconcileRestored(
  tx: ProviderDb,
  realmId: string,
  client: ExpectedClient,
  evidence: Evidence,
): Promise<Reconciled> {
  const identities = await tx.$queryRaw<Identity[]>`
    SELECT "id", "email", "enabled" FROM public.user_entity
    WHERE "realm_id" = ${realmId} AND "service_account_client_link" IS NULL`;
  const closed = { retired: [], revoked: [], unheard: [], address: [] } as Record<
    NonNullable<ReturnType<typeof reasonToClose>>,
    string[]
  >;
  for (const one of identities) {
    const { links, known, retired } = evidence;
    const reason = reasonToClose(one, links.get(one.id), known.get(one.id), retired);
    if (reason !== null) closed[reason].push(one.id);
  }
  const factors = await settleSecondFactors(tx, identities, closed, evidence);
  const credentialsSetAside = await tx.$executeRaw`
    DELETE FROM public.credential WHERE "type" IS NULL OR NOT "type" = ANY (${SECOND_FACTOR_TYPES})`;
  await close(tx, Object.values(closed).flat());
  await tx.$executeRaw`
    UPDATE public.user_entity SET "not_before" = extract(epoch FROM clock_timestamp())::int`;
  await endSessions(tx);
  await askForSecondFactors(tx);
  const signInRulesDiffer = await settleRules(tx, realmId, evidence);
  await takeRights(tx, realmId);
  await replaceKeys(tx);
  await settleClients(tx, realmId, client);
  return {
    identities: identities.length,
    retired: closed.retired.length,
    revoked: closed.revoked.length,
    addressesInDoubt: closed.address.length,
    unheard: closed.unheard.length,
    ...factors,
    credentialsSetAside,
    signInRulesDiffer,
  };
}

/** For the copy that was in use until the end, where only Witness's own database was recovered. */
export async function reconcileCurrent(
  tx: ProviderDb,
  realmId: string,
  { retired }: Evidence,
): Promise<Reconciled> {
  const identities = await tx.$queryRaw<Identity[]>`
    SELECT "id", "email", "enabled" FROM public.user_entity
    WHERE "realm_id" = ${realmId} AND "service_account_client_link" IS NULL`;
  const gone = identities.filter(({ id }) => retired.has(id)).map(({ id }) => id);
  await close(tx, gone);
  await endSessions(tx);
  return {
    ...{ identities: identities.length, retired: gone.length },
    ...{ revoked: 0, addressesInDoubt: 0, credentialsSetAside: 0, unheard: 0 },
    ...{ secondFactorsMissing: 0, secondFactorsRevoked: 0, unsettled: 0, signInRulesDiffer: false },
  };
}

/**
 * For good, and without its address: whoever has that now can register it as
 * somebody new, with another id, and inherits nothing.
 */
async function close(tx: ProviderDb, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.$executeRaw`DELETE FROM public.credential WHERE "user_id" = ANY (${ids})`;
  await tx.$executeRaw`DELETE FROM public.user_required_action WHERE "user_id" = ANY (${ids})`;
  await tx.$executeRaw`
    UPDATE public.user_entity
    SET "enabled" = false, "email" = NULL, "email_constraint" = "id", "email_verified" = false,
        "username" = 'closed-' || "id"
    WHERE "id" = ANY (${ids})`;
}

/** For all that stay open. Those that are closed lose every credential anyway. */
async function settleSecondFactors(
  tx: ProviderDb,
  identities: readonly Identity[],
  closed: Readonly<Record<string, readonly string[]>>,
  { known }: Evidence,
): Promise<Pick<Reconciled, 'secondFactorsMissing' | 'secondFactorsRevoked' | 'unsettled'>> {
  const all = await tx.$queryRaw<(Factor & { readonly userId: string })[]>`
    SELECT "id", "type", "user_id" AS "userId",
           witness_identity.factor("type", "id", "secret_data") AS "name"
    FROM public.credential WHERE "type" = ANY (${SECOND_FACTOR_TYPES})`;
  const byUser = new Map<string, Factor[]>();
  for (const one of all) byUser.set(one.userId, [...(byUser.get(one.userId) ?? []), one]);

  const gone = new Set(Object.values(closed).flat());
  const [revoked, lost, required]: [string[], string[], string[]] = [[], [], []];
  const unsettled: string[] = [];
  for (const { id } of identities) {
    const now = known.get(id);
    if (now === undefined || gone.has(id)) continue;
    if (now.unsettled) {
      unsettled.push(id);
      continue;
    }
    const settled = settleFactors(byUser.get(id) ?? [], now);
    revoked.push(...settled.revoked);
    if (settled.lost) lost.push(id);
    else if (now.secondFactorRequired) required.push(id);
  }
  await tx.$executeRaw`DELETE FROM public.credential WHERE "id" = ANY (${revoked})`;
  // They keep their address, so that nobody else takes that, and may be opened again by a person.
  const locked = [...lost, ...unsettled];
  await tx.$executeRaw`DELETE FROM public.credential WHERE "user_id" = ANY (${locked})`;
  await tx.$executeRaw`UPDATE public.user_entity SET "enabled" = false WHERE "id" = ANY (${locked})`;
  await tx.$executeRaw`
    INSERT INTO public.user_required_action ("user_id", "required_action")
    SELECT unnest(${required}::text[]), 'CONFIGURE_TOTP' ON CONFLICT DO NOTHING`;
  return {
    secondFactorsMissing: lost.length,
    secondFactorsRevoked: revoked.length,
    unsettled: unsettled.length,
  };
}

/**
 * Witness knows that the rules were changed since, or were about to be, but not
 * how. So nobody gets in, nor chooses a password, until an administrator of
 * Keycloak has put them right and switches the realm on. And everybody needs a
 * second factor then.
 */
async function settleRules(tx: ProviderDb, realmId: string, { rules }: Evidence): Promise<boolean> {
  const [{ here }] = await tx.$queryRaw<[{ here: string }]>`
    SELECT witness_identity.rules() AS "here"`;
  if (here === rules) return false;
  await tx.$executeRaw`UPDATE public.realm SET "enabled" = false WHERE "id" = ${realmId}`;
  await tx.$executeRaw`
    UPDATE public.required_action_provider SET "enabled" = true, "default_action" = true
    WHERE "realm_id" = ${realmId} AND "alias" = 'CONFIGURE_TOTP'`;
  await tx.$executeRaw`
    INSERT INTO public.user_required_action ("user_id", "required_action")
    SELECT u."id", 'CONFIGURE_TOTP' FROM public.user_entity u
    WHERE u."realm_id" = ${realmId} AND u."enabled"
      AND NOT EXISTS (SELECT 1 FROM public.credential c WHERE c."user_id" = u."id" AND c."type" = 'otp')
    ON CONFLICT DO NOTHING`;
  return true;
}

/** Keycloak keeps them here, the ones of signed-in browsers too, and would go on with them. */
async function endSessions(tx: ProviderDb): Promise<void> {
  await tx.$executeRaw`DELETE FROM public.offline_client_session`;
  await tx.$executeRaw`DELETE FROM public.offline_user_session`;
  await tx.$executeRaw`
    UPDATE public.realm SET "not_before" = extract(epoch FROM clock_timestamp())::int`;
}

/**
 * As Keycloak comes, whoever follows a reset link is let in and sets up another
 * second factor. Here they are asked for the one they have. Keycloak must not be
 * running: it would go on with what it has in memory.
 */
export async function askForSecondFactors(tx: ProviderDb): Promise<void> {
  await tx.$executeRaw`
    UPDATE public.authentication_execution SET "authenticator" = 'auth-otp-form', "auth_config" = NULL
    WHERE "authenticator" = 'reset-otp'`;
}

/**
 * Who administered Keycloak then may not be who does now. They are all switched
 * off, and somebody with access to the host makes a new administrator.
 */
async function takeRights(tx: ProviderDb, realmId: string): Promise<void> {
  await tx.$executeRaw`UPDATE public.user_entity SET "enabled" = false WHERE "realm_id" <> ${realmId}`;
  await tx.$executeRaw`DELETE FROM public.user_group_membership`;
  await tx.$executeRaw`
    DELETE FROM public.user_role_mapping m USING public.user_entity u
    JOIN public.realm r ON r."id" = u."realm_id"
    WHERE u."id" = m."user_id" AND m."role_id" IS DISTINCT FROM r."default_role"`;
}

/**
 * Links in emails, browsers that are remembered and tokens are all signed with
 * these. Keycloak makes new ones when it finds none.
 */
async function replaceKeys(tx: ProviderDb): Promise<void> {
  await tx.$executeRaw`
    DELETE FROM public.component_config WHERE "component_id" IN (
      SELECT "id" FROM public.component WHERE "provider_type" = 'org.keycloak.keys.KeyProvider')`;
  await tx.$executeRaw`
    DELETE FROM public.component WHERE "provider_type" = 'org.keycloak.keys.KeyProvider'`;
  await tx.$executeRaw`DELETE FROM public.client_initial_access`;
}

/** Witness's own as it is configured now, and none that it does not know. */
async function settleClients(
  tx: ProviderDb,
  realmId: string,
  { clientId, secret, redirectUri, webOrigin }: ExpectedClient,
): Promise<void> {
  const [own] = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM public.client WHERE "realm_id" = ${realmId} AND "client_id" = ${clientId}`;
  if (own === undefined) {
    throw new EvidenceRefusedError(`That Keycloak has no client '${clientId}'.`);
  }
  await tx.$executeRaw`
    UPDATE public.client SET "enabled" = false
    WHERE "realm_id" = ${realmId} AND "id" <> ${own.id} AND NOT "client_id" = ANY (${BUILT_IN})`;
  await tx.$executeRaw`
    UPDATE public.client SET "registration_token" = NULL,
      "secret" = CASE WHEN "secret" IS NULL THEN NULL ELSE gen_random_uuid()::text END`;
  await tx.$executeRaw`
    UPDATE public.client SET "enabled" = true, "public_client" = ${secret === ''},
      "secret" = ${secret === '' ? null : secret}, "standard_flow_enabled" = true,
      "implicit_flow_enabled" = false, "direct_access_grants_enabled" = false,
      "service_accounts_enabled" = false, "bearer_only" = false
    WHERE "id" = ${own.id}`;
  for (const [table, value] of [
    ['redirect_uris', redirectUri],
    ['web_origins', webOrigin],
  ] as const) {
    await tx.$executeRawUnsafe(`DELETE FROM public.${table} WHERE "client_id" = $1`, own.id);
    await tx.$executeRawUnsafe(
      `INSERT INTO public.${table} ("client_id", "value") VALUES ($1, $2)`,
      ...[own.id, value],
    );
  }
  for (const [name, value] of [
    ['pkce.code.challenge.method', 'S256'],
    ['post.logout.redirect.uris', `${webOrigin}/*`],
  ] as const) {
    await tx.$executeRaw`
      INSERT INTO public.client_attributes ("client_id", "name", "value")
      VALUES (${own.id}, ${name}, ${value})
      ON CONFLICT ("client_id", "name") DO UPDATE SET "value" = excluded."value"`;
  }
  await tx.$executeRaw`
    UPDATE public.realm SET "verify_email" = true, "reset_password_allowed" = true,
      "duplicate_emails_allowed" = false
    WHERE "id" = ${realmId}`;
}
