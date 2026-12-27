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
import type { ProviderDb } from './provider-schema.js';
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
/** They open nothing alone. Without them whoever has only the mailbox would get in. */
const SECOND_FACTORS = ['otp', 'webauthn'];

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

/** Why this one may not be used any more, or null. */
export function reasonToClose(
  { id, email }: Identity,
  link: Link | undefined,
  known: Known | undefined,
  retired: ReadonlySet<string>,
): 'retired' | 'revoked' | 'address' | null {
  if (retired.has(id)) return 'retired';
  if (known !== undefined && (known.removed || !known.enabled)) return 'revoked';
  // Whoever has that mailbox now could be somebody else than its owner then.
  if (known !== undefined) {
    const now = email === null ? null : destinationHash(id, email);
    if (now !== known.addressHash) return 'address';
  }
  if (link !== undefined && (email === null || link.email !== email.toLowerCase()))
    return 'address';
  return null;
}

export interface Reconciled {
  readonly identities: number;
  /** Removed from a Witness account at some time. */
  readonly retired: number;
  /** Disabled or deleted at the provider after the backup. */
  readonly revoked: number;
  /** Their address is not the one Witness knows, so nobody could reset them safely. */
  readonly addressesInDoubt: number;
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
  const closed = { retired: [], revoked: [], address: [] } as Record<
    NonNullable<ReturnType<typeof reasonToClose>>,
    string[]
  >;
  for (const one of identities) {
    const { links, known, retired } = evidence;
    const reason = reasonToClose(one, links.get(one.id), known.get(one.id), retired);
    if (reason !== null) closed[reason].push(one.id);
  }
  const credentialsSetAside = await tx.$executeRaw`
    DELETE FROM public.credential WHERE "type" IS NULL OR NOT "type" = ANY (${SECOND_FACTORS})`;
  await close(tx, Object.values(closed).flat());
  await tx.$executeRaw`
    UPDATE public.user_entity SET "not_before" = extract(epoch FROM clock_timestamp())::int`;
  await endSessions(tx);
  await askForSecondFactors(tx);
  await takeRights(tx, realmId);
  await replaceKeys(tx);
  await settleClients(tx, realmId, client);
  return {
    identities: identities.length,
    retired: closed.retired.length,
    revoked: closed.revoked.length,
    addressesInDoubt: closed.address.length,
    credentialsSetAside,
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
    ...{ revoked: 0, addressesInDoubt: 0, credentialsSetAside: 0 },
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

/** Keycloak keeps them here, the ones of signed-in browsers too, and would go on with them. */
async function endSessions(tx: ProviderDb): Promise<void> {
  await tx.$executeRaw`DELETE FROM public.offline_client_session`;
  await tx.$executeRaw`DELETE FROM public.offline_user_session`;
  await tx.$executeRaw`
    UPDATE public.realm SET "not_before" = extract(epoch FROM clock_timestamp())::int`;
}

/**
 * As Keycloak comes, whoever follows a reset link is let in and sets up another
 * second factor. Now that everybody has to, they are asked for the one they have.
 */
async function askForSecondFactors(tx: ProviderDb): Promise<void> {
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
    UPDATE public.realm SET "enabled" = true, "verify_email" = true, "reset_password_allowed" = true,
      "duplicate_emails_allowed" = false
    WHERE "id" = ${realmId}`;
}
