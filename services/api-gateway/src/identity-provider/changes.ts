/**
 * What happened at the identity provider, taken from its database into
 * Witness's own, whose journal goes to the security archive.
 */

import type { Prisma, PrismaClient } from '@prisma/client';

import { RULES_ID, type ProviderDb } from './provider-schema.js';

type Tx = Prisma.TransactionClient;

/** What an identity is now, or the rules for signing in. */
interface Change {
  readonly sequences: bigint[];
  readonly id: string;
  readonly enabled: boolean;
  readonly removed: boolean;
  readonly address_hash: string | null;
  readonly second_factors: string[];
  readonly second_factor_required: boolean;
  readonly rules: string | null;
  readonly at: Date;
}

/**
 * Returns what may be forgotten there once the archive has it. The lock keeps
 * another instance from writing down later what it read earlier.
 */
export async function takeChanges(tx: Tx, provider: ProviderDb): Promise<bigint[]> {
  await tx.$queryRaw`SELECT 1 FROM "identity_provider_state" WHERE "id" = 1 FOR UPDATE`;
  const changes = await provider.$queryRaw<Change[]>`SELECT * FROM witness_identity.changes()`;
  for (const { id, enabled, removed, rules, at, ...rest } of changes) {
    if (id === RULES_ID) {
      await tx.identityProviderState.updateMany({
        where: { id: 1, OR: [{ rules: null }, { NOT: { rules } }] },
        data: { rules },
      });
      continue;
    }
    const now = {
      ...{ enabled, removed, addressHash: rest.address_hash },
      secondFactors: rest.second_factors,
      secondFactorRequired: rest.second_factor_required,
      unsettled: false,
    };
    const known = await tx.providerIdentity.findUnique({ where: { id } });
    if (known === null || Object.entries(now).some(([key, value]) => differs(known, key, value))) {
      const data = { ...now, changedAt: at };
      await tx.providerIdentity.upsert({ where: { id }, create: { id, ...data }, update: data });
    }
    if (!enabled) await endSessionsOf(tx, id);
  }
  return changes.flatMap(({ sequences }) => sequences);
}

const differs = (known: object, key: string, value: unknown) =>
  JSON.stringify((known as Record<string, unknown>)[key]) !== JSON.stringify(value);

export async function forgetChanges(provider: ProviderDb, sequences: bigint[]): Promise<void> {
  await provider.$queryRaw`SELECT witness_identity.forget(${sequences}::bigint[])::text`;
}

/** All there are, for the commands that nobody signs in before. `ship` throws if it cannot. */
export async function takeAllChanges(
  db: PrismaClient,
  provider: ProviderDb,
  ship: () => Promise<void>,
): Promise<void> {
  for (;;) {
    const taken = await db.$transaction((tx) => takeChanges(tx, provider), { timeout: 60_000 });
    if (taken.length === 0) return;
    await ship();
    await forgetChanges(provider, taken);
  }
}

/** Closed here before it is there. An identity nobody signed in with is written down as well. */
export async function recordClosed(tx: Tx, id: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "identity_provider_state" WHERE "id" = 1 FOR UPDATE`;
  const data = { enabled: false, changedAt: new Date() };
  await tx.providerIdentity.upsert({
    where: { id },
    create: { id, removed: false, ...data },
    update: data,
  });
  await endSessionsOf(tx, id);
}

/**
 * Its address, its second factors or the rules are about to change, and until
 * the outcome is heard nobody can tell what they are. If this is the last that
 * the archive gets, a recovery locks the identity, or everybody for the rules.
 */
export async function recordChanging(tx: Tx, provider: ProviderDb, id: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "identity_provider_state" WHERE "id" = 1 FOR UPDATE`;
  await provider.$queryRaw`SELECT witness_identity.expect(${id})::text`;
  if (id === RULES_ID) {
    await tx.identityProviderState.update({ where: { id: 1 }, data: { rules: null } });
    return;
  }
  const data = { unsettled: true, changedAt: new Date() };
  await tx.providerIdentity.upsert({
    where: { id },
    create: { id, enabled: true, removed: false, ...data },
    update: data,
  });
}

/** Those that began with this identity. Others of the same account are not touched. */
async function endSessionsOf(tx: Tx, providerSubject: string): Promise<void> {
  await tx.authSession.deleteMany({
    where: { identityLink: { provider: PROVIDER, providerSubject } },
  });
}

export const PROVIDER = 'keycloak';

/** Whether the provider closed it, by the last that was heard. */
export async function isClosedThere(
  db: Pick<Tx, 'providerIdentity'>,
  link: { readonly provider: string; readonly providerSubject: string } | null,
): Promise<boolean> {
  if (link === null || link.provider !== PROVIDER) return false;
  const found = await db.providerIdentity.findUnique({
    where: { id: link.providerSubject },
    select: { enabled: true },
  });
  return found !== null && !found.enabled;
}
