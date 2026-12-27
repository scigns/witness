-- Encrypted backups of Witness's own database, and where each one was sent
-- (docs/operations/BACKUP_LIFECYCLE.md).

-- One that is not here, or in the security archive, is not recovered: anybody
-- who has the certificate could have made it.
CREATE TABLE "witness_backup" (
    "id" UUID NOT NULL,
    -- Of the encrypted file.
    "sha256" CHAR(64) NOT NULL,
    "taken_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    -- Of the certificate it is encrypted for: whose key opens it, however often
    -- the certificate was replaced since. SHA-256 of its DER.
    "certificate_sha256" CHAR(64),

    CONSTRAINT "witness_backup_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "identity_backup" ADD COLUMN "certificate_sha256" CHAR(64);

-- Made again below, once the rows that the journal has already are in.
DROP TRIGGER "journal_identity_backup" ON "identity_backup";

-- Those that were taken just before this migration, by a script that is newer than
-- the schema it found, are in the journal only (scripts/ops/identity-common.sh).
INSERT INTO "witness_backup" ("id", "sha256", "taken_at", "certificate_sha256")
SELECT (entry ->> 'subject')::uuid, entry -> 'detail' ->> 'sha256',
       (entry -> 'detail' ->> 'taken_at')::timestamptz, entry -> 'detail' ->> 'certificate_sha256'
FROM (SELECT "body"::jsonb AS entry FROM "security_journal") journal
WHERE entry ->> 'kind' = 'witness_backup'
ON CONFLICT DO NOTHING;
INSERT INTO "identity_backup" ("id", "sha256", "taken_at", "certificate_sha256")
SELECT (entry ->> 'subject')::uuid, entry -> 'detail' ->> 'sha256',
       (entry -> 'detail' ->> 'taken_at')::timestamptz, entry -> 'detail' ->> 'certificate_sha256'
FROM (SELECT "body"::jsonb AS entry FROM "security_journal") journal
WHERE entry ->> 'kind' = 'identity_backup' AND entry -> 'detail' ->> 'certificate_sha256' IS NOT NULL
ON CONFLICT ("id") DO UPDATE SET "certificate_sha256" = EXCLUDED."certificate_sha256";

CREATE CONSTRAINT TRIGGER "journal_witness_backup" AFTER INSERT ON "witness_backup"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('witness_backup', 'sha256', 'taken_at', 'certificate_sha256');
CREATE CONSTRAINT TRIGGER "journal_identity_backup" AFTER INSERT ON "identity_backup"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('identity_backup', 'sha256', 'taken_at', 'certificate_sha256');

-- Which backup this database was restored from. Written by restore.sh, and
-- removed once the database is recovered.
CREATE TABLE "restored_backup" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "sha256" CHAR(64) NOT NULL,

    CONSTRAINT "restored_backup_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "restored_backup_is_one" CHECK ("id" = 1)
);

-- What was sent off this host. One backup may be kept for more than one period, as
-- a copy for each. `uploaded_at` says only that the store took it. `verified_at` is
-- from a receipt of somebody outside production, who read it to its end.
CREATE TABLE "stored_backup" (
    "sha256" CHAR(64) NOT NULL,
    "period" VARCHAR(16) NOT NULL,
    "system" VARCHAR(16) NOT NULL,
    "taken_at" TIMESTAMPTZ(6) NOT NULL,
    "uploaded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "verified_at" TIMESTAMPTZ(6),

    CONSTRAINT "stored_backup_pkey" PRIMARY KEY ("sha256", "period"),
    CONSTRAINT "stored_backup_period" CHECK ("period" IN ('daily', 'weekly', 'monthly')),
    CONSTRAINT "stored_backup_system" CHECK ("system" IN ('witness', 'keycloak'))
);
CREATE INDEX "stored_backup_system_period_taken_at_idx" ON "stored_backup"("system", "period", "taken_at");
