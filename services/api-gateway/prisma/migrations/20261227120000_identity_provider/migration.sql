-- What Witness knows of the identity provider's own database, so that an old
-- copy of that is recognised (docs/operations/IDENTITY_PROVIDER_RECOVERY.md).

-- Which copy it is. Both databases have the same binding, and each time Witness
-- looks both take the next mark. One that was put back has an earlier mark, or
-- another binding, and nobody signs in through it.
CREATE TABLE "identity_provider_state" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    -- Another one after each recovery. NULL until it is enrolled.
    "binding" UUID,
    -- False from when it cannot be relied on until it is reconciled.
    "settled" BOOLEAN NOT NULL DEFAULT false,
    "mark" BIGINT NOT NULL DEFAULT 0,
    -- A hash of the provider's rules for signing in, as last heard. NULL while they
    -- are about to change.
    "rules" CHAR(64),
    -- After a recovery of this database, the last segment that the archive had
    -- before it. Tells whether the provider's was in use until then.
    "recovered_from_segment" BIGINT,

    CONSTRAINT "identity_provider_state_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "identity_provider_state_is_one" CHECK ("id" = 1),
    CONSTRAINT "identity_provider_state_is_bound" CHECK ("binding" IS NOT NULL OR NOT "settled")
);
INSERT INTO "identity_provider_state" DEFAULT VALUES;

-- The last that was heard from the provider about each identity there.
-- `address_hash` is made with the identity's id. NULL is no address.
-- `second_factors` says which ones it has, each as its kind and a hash.
CREATE TABLE "provider_identity" (
    "id" VARCHAR(255) NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "removed" BOOLEAN NOT NULL,
    "address_hash" CHAR(64),
    "second_factors" TEXT[] NOT NULL DEFAULT '{}',
    -- It has to set one up before it is let in.
    "second_factor_required" BOOLEAN NOT NULL DEFAULT false,
    -- Its address or a second factor was about to change, and what came of it was
    -- not heard yet. If it never is, nobody can tell what it has.
    "unsettled" BOOLEAN NOT NULL DEFAULT false,
    "changed_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "provider_identity_pkey" PRIMARY KEY ("id")
);

-- Encrypted backups of the provider. One that is not here is not restored.
CREATE TABLE "identity_backup" (
    "id" UUID NOT NULL,
    -- Of the encrypted file.
    "sha256" CHAR(64) NOT NULL,
    "taken_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "identity_backup_pkey" PRIMARY KEY ("id")
);

CREATE CONSTRAINT TRIGGER "journal_identity_provider" AFTER UPDATE ON "identity_provider_state"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."binding" IS DISTINCT FROM NEW."binding" OR OLD."rules" IS DISTINCT FROM NEW."rules")
  EXECUTE FUNCTION "journal_change"('identity_provider', 'binding', 'rules');
CREATE CONSTRAINT TRIGGER "journal_provider_identity" AFTER INSERT OR UPDATE ON "provider_identity"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('provider_identity', 'enabled', 'removed', 'address_hash',
    'second_factors', 'second_factor_required', 'unsettled', 'changed_at');
CREATE CONSTRAINT TRIGGER "journal_identity_backup" AFTER INSERT ON "identity_backup"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('identity_backup', 'sha256', 'taken_at');
