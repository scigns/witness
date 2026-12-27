-- Encrypted copies of stored files, off the host and out of the file store
-- (docs/operations/STORED_FILE_RECOVERY.md).

-- What a resource's file is, so that one that was altered or replaced can be
-- told from it. Evidence attachments have always had this. For a file that is in
-- the file store already it is written down when it is first copied.
ALTER TABLE "resource" ADD COLUMN "checksum_sha256" VARCHAR(64);
UPDATE "resource" SET "checksum_sha256" = encode(sha256("content"), 'hex') WHERE "content" IS NOT NULL;

-- One copy, and the only thing that opens it: its own key, wrapped for whoever
-- keeps the backup key. So a copy can be read for as long as a database backup
-- that has this row, and no longer. When the file's record is deleted, by an
-- erasure or in any other way, its keys go with it.
CREATE TABLE "file_copy" (
    "id" UUID NOT NULL,
    "attachment_id" UUID,
    "resource_id" UUID,
    -- Of the copy as it is stored. It is also its name there.
    "sealed_sha256" CHAR(64) NOT NULL,
    "wrapped_key" BYTEA NOT NULL,
    -- SHA-256 of the DER of the certificate that the key is wrapped for.
    "certificate_sha256" CHAR(64) NOT NULL,
    "stored_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "file_copy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "file_copy_of_one" CHECK (num_nonnulls("attachment_id", "resource_id") = 1),
    CONSTRAINT "file_copy_attachment_id_fkey" FOREIGN KEY ("attachment_id")
      REFERENCES "evidence_attachment"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "file_copy_resource_id_fkey" FOREIGN KEY ("resource_id")
      REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "file_copy_sealed_sha256_key" ON "file_copy"("sealed_sha256");
CREATE INDEX "file_copy_attachment_id_idx" ON "file_copy"("attachment_id");
CREATE INDEX "file_copy_resource_id_idx" ON "file_copy"("resource_id");

-- When every stored file last had a copy, so that the operator hears if that
-- stops being so.
CREATE TABLE "file_copy_state" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "all_copied_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "file_copy_state_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "file_copy_state_is_one" CHECK ("id" = 1)
);
