-- Encrypted backups of Witness's own database, and where each one was sent
-- (docs/operations/BACKUP_LIFECYCLE.md).

-- One that is not here, or in the security archive, is not recovered: anybody
-- who has the certificate could have made it.
CREATE TABLE "witness_backup" (
    "id" UUID NOT NULL,
    -- Of the encrypted file.
    "sha256" CHAR(64) NOT NULL,
    "taken_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "witness_backup_pkey" PRIMARY KEY ("id")
);
CREATE CONSTRAINT TRIGGER "journal_witness_backup" AFTER INSERT ON "witness_backup"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('witness_backup', 'sha256', 'taken_at');

-- Which backup this database was restored from. Written by restore.sh, and
-- removed once the database is recovered.
CREATE TABLE "restored_backup" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "sha256" CHAR(64) NOT NULL,

    CONSTRAINT "restored_backup_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "restored_backup_is_one" CHECK ("id" = 1)
);

-- What the store off this host has confirmed. One backup may be kept for more
-- than one period, as a copy for each.
CREATE TABLE "stored_backup" (
    "sha256" CHAR(64) NOT NULL,
    "period" VARCHAR(16) NOT NULL,
    "system" VARCHAR(16) NOT NULL,
    "taken_at" TIMESTAMPTZ(6) NOT NULL,
    "stored_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "stored_backup_pkey" PRIMARY KEY ("sha256", "period"),
    CONSTRAINT "stored_backup_period" CHECK ("period" IN ('daily', 'weekly', 'monthly')),
    CONSTRAINT "stored_backup_system" CHECK ("system" IN ('witness', 'keycloak'))
);
CREATE INDEX "stored_backup_system_period_taken_at_idx" ON "stored_backup"("system", "period", "taken_at");
