/**
 * What is in the file store and of no record in the database: everything there
 * is, also of organisations that a restored database has never heard of.
 *
 * What a confirmed erasure was to remove is removed now, whether or not this
 * database ever had it: the security journal says so. Nothing else is deleted.
 * It is written down as in quarantine, where a trigger gives no record its name,
 * and is left where it is until a person decides.
 */

import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '@prisma/client';

import type { InventoriedFile, StoragePort } from '../storage/storage.port.js';

const AT_ONCE = 1000;
const ORGANISATION = /^([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\//u;

export interface Inventory {
  /** Of no record, by bucket and name. They are where they were. */
  readonly quarantined: readonly string[];
  /** Of those, how many are of an organisation that is not in this database, or of none. */
  readonly ofUnknownOrganisations: number;
  /** What an erasure was to remove, and was still there. Deleted, unless this only looked. */
  readonly erased: readonly string[];
}

/** Whatever an erasure was to remove, by this database or by the security journal. */
export async function erasedKeys(db: PrismaClient): Promise<Set<string>> {
  const [here, elsewhere] = await Promise.all([
    db.erasureFile.findMany({ select: { storageKey: true } }),
    db.erasedFile.findMany({ select: { storageKey: true } }),
  ]);
  return new Set([...here, ...elsewhere].map(({ storageKey }) => storageKey));
}

export async function takeInventory(
  db: PrismaClient,
  originals: Pick<StoragePort, 'everything' | 'discard'>,
  /** The names of the files that this database has a record of. */
  claimed: ReadonlySet<string>,
  options: { readonly deleteErased: boolean },
  now = new Date(),
): Promise<Inventory> {
  const suspects: InventoriedFile[] = [];
  for await (const file of originals.everything()) {
    if (!file.atHome || !claimed.has(file.key)) suspects.push(file);
  }
  // Only now, so that whatever was uploaded while the store was listed is known.
  const unclaimed: InventoriedFile[] = [];
  for (let from = 0; from < suspects.length; from += AT_ONCE) {
    const page = suspects.slice(from, from + AT_ONCE);
    const spokenFor = await keysInUse(
      db,
      page.map(({ key }) => key),
    );
    unclaimed.push(...page.filter(({ key, atHome }) => !atHome || !spokenFor.has(key)));
  }

  const erasable = await erasedKeys(db);
  const erased = unclaimed.filter(({ key }) => erasable.has(key));
  if (options.deleteErased) {
    for (const file of erased) await originals.discard(file);
    // Also those that were gone before. Not one that a record still has: nobody deleted that.
    const waiting = await db.erasedFile.findMany({ where: { removedAt: null } });
    const gone = waiting.map(({ storageKey }) => storageKey).filter((key) => !claimed.has(key));
    for (let from = 0; from < gone.length; from += AT_ONCE) {
      const where = { storageKey: { in: gone.slice(from, from + AT_ONCE) } };
      await db.erasedFile.updateMany({ where, data: { removedAt: now } });
    }
  }

  const rest = unclaimed.filter(({ key }) => !erasable.has(key));
  const ofUnknownOrganisations = await quarantine(db, rest, now);
  return {
    quarantined: rest.map(nameOf),
    ofUnknownOrganisations,
    erased: erased.map(nameOf),
  };
}

const nameOf = ({ bucket, key }: InventoriedFile) => `${bucket}/${key}`;

/** Of a record, or of an upload that is not finished or that nobody could tell the end of. */
async function keysInUse(db: PrismaClient, keys: readonly string[]): Promise<Set<string>> {
  const where = { storageKey: { in: [...keys] } };
  const select = { storageKey: true } as const;
  const state = { in: ['RESERVED', 'WRITING', 'NEEDS_RECONCILIATION'] };
  // In the order in which an upload goes from one to the other.
  const reserved = await db.storageReservation.findMany({ where: { ...where, state }, select });
  const recorded = await Promise.all([
    db.evidenceAttachment.findMany({ where, select }),
    db.resource.findMany({ where, select }),
  ]);
  return new Set(
    [...reserved, ...recorded.flat()].flatMap(({ storageKey }) =>
      storageKey === null ? [] : [storageKey],
    ),
  );
}

async function quarantine(
  db: PrismaClient,
  files: readonly InventoriedFile[],
  now: Date,
): Promise<number> {
  const known = new Set(
    (await db.organisation.findMany({ select: { id: true } })).map(({ id }) => id),
  );
  let unknown = 0;
  for (let from = 0; from < files.length; from += AT_ONCE) {
    const page = files.slice(from, from + AT_ONCE).map(({ bucket, key, sizeBytes }) => {
      const organisationId = ORGANISATION.exec(key)?.[1] ?? null;
      const organisationKnown = organisationId !== null && known.has(organisationId);
      if (!organisationKnown) unknown += 1;
      return { bucket, storageKey: key, sizeBytes, organisationId, organisationKnown };
    });
    await db.quarantinedFile.createMany({
      data: page.map((one) => ({ id: randomUUID(), ...one, foundAt: now, lastSeenAt: now })),
      skipDuplicates: true,
    });
    await db.quarantinedFile.updateMany({
      where: { OR: page.map(({ bucket, storageKey }) => ({ bucket, storageKey })) },
      data: { lastSeenAt: now },
    });
  }
  return unknown;
}
