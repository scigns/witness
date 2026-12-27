-- Two things that stop an API from serving a database it should not
-- (docs/operations/DATABASE_RELEASE_GATES.md).

-- Says which database this is, in terms a restored copy cannot share. The API
-- refuses to start on one whose seal is missing or was made somewhere else,
-- until what was revoked since the backup is applied and it is sealed again.
CREATE TABLE "database_seal" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "system_identifier" VARCHAR(32) NOT NULL,
    "database_oid" BIGINT NOT NULL,
    "table_oid" BIGINT NOT NULL,
    "sealed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "database_seal_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "database_seal_is_one" CHECK ("id" = 1)
);

-- Only an empty database is known not to be a copy of an older one.
INSERT INTO "database_seal" ("system_identifier", "database_oid", "table_oid")
SELECT (SELECT "system_identifier"::text FROM pg_control_system()),
       (SELECT "oid"::bigint FROM pg_database WHERE "datname" = current_database()),
       '"database_seal"'::regclass::oid::bigint
WHERE NOT EXISTS (SELECT 1 FROM "witness_user");

-- An API from before this neither checks the database nor knows what a sign-in
-- may reach. It looks for the old name, so on this database it signs nobody in.
ALTER TABLE "auth_session" RENAME COLUMN "token_hash" TO "session_token_hash";
ALTER INDEX "auth_session_token_hash_key" RENAME TO "auth_session_session_token_hash_key";
