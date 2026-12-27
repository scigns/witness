/**
 * StoragePort — the integration boundary for an S3-compatible object store
 * (Cloudflare R2 in production; MinIO in the `full` local dev profile — see
 * `infrastructure/docker/docker-compose.yml`), same reasoning as
 * `TranscriptionPort` (a Nest DI token as an abstract class, because an
 * `interface` does not survive compilation and cannot be injected against).
 *
 * `S3StorageAdapter` is the only implementation. It is provided only when
 * `WitnessConfig.objectStorageEnabled` is true — the deployment profile is
 * `hybrid` *and* S3 credentials are configured, the same "profile permits it
 * AND it is actually configured" shape as `externalInferenceEnabled`.
 * Consumers (`EvidenceAttachmentService`, `ResourcesService`) inject it as
 * `@Optional()` and fall back to the pre-existing behaviour — bytes on the
 * row's own `content` column — when it is not provided.
 *
 * That fallback is deliberate, not a stopgap being phased out: ADR-0009
 * forbids the `sovereign` profile from any external call for institutional
 * content, and storing bytes in Postgres is also the documented reasoning
 * for that profile specifically (`packages/config/src/index.ts`'s comment on
 * `WITNESS_MAX_EVIDENCE_ATTACHMENT_MB`) — one system of record, so the
 * existing Postgres backup covers it for free, no second unbacked-up volume
 * to lose. This port exists for the *other* case: a `hybrid`, managed,
 * multi-tenant deployment, where large binary content belongs out of the
 * primary database, isolated per tenant by key prefix (see `objectKey()` in
 * `storage.service.ts`, the one place that builds one) so a 5 GB-per-
 * organisation quota and per-tenant export mean something at the storage
 * layer, not just in application logic. This is what ADR-0004 originally
 * specified ("Object storage (MinIO/S3) holds media and documents...
 * Authoritative: Yes... Backed up: Yes").
 */

export interface StoredObject {
  readonly content: Buffer;
  readonly contentType: string;
}

export interface StoredObjectMetadata {
  readonly key: string;
  readonly sizeBytes: number;
}
export interface StorageInventoryPage {
  readonly objects: readonly StoredObjectMetadata[];
  readonly cursor: string | null;
}

/** Something in the store, wherever it is and whatever it is called. */
export interface InventoriedFile extends StoredObjectMetadata {
  readonly bucket: string;
  /** Whether that bucket is where a file of this name is read from. */
  readonly atHome: boolean;
}

export abstract class StoragePort {
  /**
   * All there is, of any organisation and of none, for the commands that compare
   * the store to a database. The service never asks. Unsupported adapters must fail closed.
   */
  // eslint-disable-next-line require-yield
  async *everything(): AsyncGenerator<InventoriedFile> {
    throw new Error('This storage provider cannot list all that it has.');
  }
  /** Deletes that one, and fails unless it is gone. */
  async discard(_file: InventoriedFile): Promise<void> {
    throw new Error('This storage provider cannot delete what an inventory found.');
  }
  /** Read-only provider verification. Unsupported adapters must fail closed. */
  async verifyNamespace(_prefix: string): Promise<void> {
    throw new Error('This storage provider cannot verify namespace allocation.');
  }
  abstract head(key: string): Promise<StoredObjectMetadata | null>;
  abstract list(prefix: string, cursor?: string): Promise<StorageInventoryPage>;
  abstract put(key: string, content: Buffer, contentType: string): Promise<void>;
  abstract get(key: string): Promise<StoredObject | null>;
  abstract delete(key: string): Promise<void>;
}
