-- Corrections after the review of the recovery work
-- (docs/operations/STORED_FILE_RECOVERY.md, docs/operations/IDENTITY_PROVIDER_RECOVERY.md).

-- Since when the identity provider refuses every change, because no backup of it
-- from after its enrolment was verified yet. NULL once it was let go again.
ALTER TABLE "identity_provider_state" ADD COLUMN "held_since" TIMESTAMPTZ(6);

-- When the file itself was last read to its end and found to be what was stored,
-- and not only seen to be there. Copying one does that.
ALTER TABLE "file_copy" ADD COLUMN "original_verified_at" TIMESTAMPTZ(6);
UPDATE "file_copy" SET "original_verified_at" = "stored_at";
ALTER TABLE "file_copy" ALTER COLUMN "original_verified_at" SET DEFAULT clock_timestamp(),
  ALTER COLUMN "original_verified_at" SET NOT NULL;

-- A file that is not there or not what was stored. Whoever may see its record is
-- told so, and it is not served. The row goes once the file is whole again.
CREATE TABLE "file_problem" (
    "id" UUID NOT NULL,
    "attachment_id" UUID,
    "resource_id" UUID,
    "problem" VARCHAR(16) NOT NULL,
    "found_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "file_problem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "file_problem_of_one" CHECK (num_nonnulls("attachment_id", "resource_id") = 1),
    CONSTRAINT "file_problem_is_known" CHECK ("problem" IN ('missing', 'altered', 'unverified')),
    CONSTRAINT "file_problem_attachment_id_fkey" FOREIGN KEY ("attachment_id")
      REFERENCES "evidence_attachment"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "file_problem_resource_id_fkey" FOREIGN KEY ("resource_id")
      REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "file_problem_attachment_id_key" ON "file_problem"("attachment_id");
CREATE UNIQUE INDEX "file_problem_resource_id_key" ON "file_problem"("resource_id");

-- Whether the stored files were compared to this database since it was recovered.
-- No row: it never was. Until `completed_at` is there, no recovery is finished.
CREATE TABLE "file_recovery" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "recovered_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "compared_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "file_recovery_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "file_recovery_is_one" CHECK ("id" = 1),
    CONSTRAINT "file_recovery_was_compared" CHECK ("completed_at" IS NULL OR "compared_at" IS NOT NULL)
);

-- What is in the file store and of no record here, whoever it once belonged to.
-- It is left where it is, and nothing may ever be given its name again.
CREATE TABLE "quarantined_file" (
    "id" UUID NOT NULL,
    "bucket" VARCHAR(255) NOT NULL,
    "storage_key" VARCHAR(1024) NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    -- As its name says. Without a reference: this database may not know of it.
    "organisation_id" UUID,
    "organisation_known" BOOLEAN NOT NULL,
    "found_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "quarantined_file_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "quarantined_file_bucket_storage_key_key" ON "quarantined_file"("bucket", "storage_key");
CREATE INDEX "quarantined_file_storage_key_idx" ON "quarantined_file"("storage_key");

-- Files that a confirmed erasure was to remove, as the security journal has them,
-- also where this database never knew of what was erased.
CREATE TABLE "erased_file" (
    "storage_key" VARCHAR(500) NOT NULL,
    "erasure_id" UUID NOT NULL,
    "removed_at" TIMESTAMPTZ(6),

    CONSTRAINT "erased_file_pkey" PRIMARY KEY ("storage_key")
);

CREATE FUNCTION "refuse_unclaimed_file"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "quarantined_file" WHERE "storage_key" = NEW."storage_key")
     OR EXISTS (SELECT 1 FROM "erased_file" WHERE "storage_key" = NEW."storage_key") THEN
    RAISE EXCEPTION 'A file that was erased or is in quarantine cannot be given to a record.'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "evidence_attachment_file_is_free" BEFORE INSERT OR UPDATE OF "storage_key" ON "evidence_attachment"
  FOR EACH ROW WHEN (NEW."storage_key" IS NOT NULL) EXECUTE FUNCTION "refuse_unclaimed_file"();
CREATE TRIGGER "resource_file_is_free" BEFORE INSERT OR UPDATE OF "storage_key" ON "resource"
  FOR EACH ROW WHEN (NEW."storage_key" IS NOT NULL) EXECUTE FUNCTION "refuse_unclaimed_file"();
CREATE TRIGGER "storage_reservation_file_is_free" BEFORE INSERT OR UPDATE OF "storage_key" ON "storage_reservation"
  FOR EACH ROW WHEN (NEW."storage_key" IS NOT NULL) EXECUTE FUNCTION "refuse_unclaimed_file"();

-- Which files an erasure was to remove, so that this can be carried out also
-- where neither the item nor its erasure is in the backup that was restored.
CREATE CONSTRAINT TRIGGER "journal_erasure_file" AFTER INSERT ON "erasure_file"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('erasure_file', 'erasure_id', 'storage_key');
-- Those from before, in the same words.
CREATE TEMP TABLE "erasure_file_before" ("id" uuid, "erasure_id" uuid, "storage_key" text) ON COMMIT DROP;
CREATE TRIGGER "journal" AFTER INSERT ON "erasure_file_before" FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('erasure_file', 'erasure_id', 'storage_key');
INSERT INTO "erasure_file_before" SELECT "id", "erasure_id", "storage_key" FROM "erasure_file" ORDER BY "id";
DROP TABLE "erasure_file_before";
