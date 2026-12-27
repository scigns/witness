/**
 * The archive that outlives this host and its database. Whoever runs Witness
 * can add to it and cannot take anything away, so there is nothing here to
 * delete or overwrite with. That it really cannot be done is up to the store:
 * docs/operations/DATABASE_RELEASE_GATES.md says how it has to be set up.
 */

/** What the running service may do. */
export interface ArchiveWriter {
  /** Never replaces: `exists` when there is something of that name already. */
  create(name: string, content: string): Promise<'created' | 'exists'>;
  /** Null when there is none of that name. */
  read(name: string): Promise<string | null>;
}

export interface ArchivedItem {
  readonly name: string;
  /** More than one means that something was written over, or marked as deleted. */
  readonly versions: number;
  /** When it was last written, by the store's own clock. */
  readonly storedAt: Date;
}

/** What only a recovery or an inspection may do, with its own credentials. */
export interface ArchiveReader {
  read(name: string): Promise<string | null>;
  list(prefix: string): Promise<readonly ArchivedItem[]>;
  /**
   * The same, and until when nobody at all can remove or replace it. Null for
   * one that somebody could, or where the store would not say.
   */
  readLocked(
    name: string,
  ): Promise<{ readonly content: string; readonly lockedUntil: Date | null } | null>;
  /** How the store falls short of protecting what is in it. */
  shortcomings(minimumRetentionDays: number): Promise<readonly string[]>;
}
