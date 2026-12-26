-- A second sign-in that people add to their own account, what each sign-in may
-- reach, and where Witness writes to them. Additive, but an API from before this
-- ignores what a sign-in may reach, and cannot read an account whose address
-- has been removed. Roll forward: docs/operations/SECOND_SIGN_IN_MIGRATION.md.

ALTER TABLE "identity_link"
    ADD COLUMN "email" VARCHAR(320),
    ADD COLUMN "email_confirmed" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "personal" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "institutional" BOOLEAN NOT NULL DEFAULT false,
    ADD CONSTRAINT "identity_link_is_not_both" CHECK (NOT ("personal" AND "institutional"));
-- The API has always lowered them. If two accounts then have the same address
-- this fails and changes nothing: see the check before migrating in that plan.
UPDATE "witness_user" SET "email" = lower("email") WHERE "email" <> lower("email");
-- Until now a sign-in could only be linked by this address, verified.
UPDATE "identity_link" l SET "email" = u."email" FROM "witness_user" u WHERE u."id" = l."user_id";

ALTER TABLE "witness_user"
    ALTER COLUMN "email" DROP NOT NULL,
    ADD COLUMN "notification_email" VARCHAR(320);

-- Whose each address is. Kept by triggers, so that it holds whichever code
-- writes and however close together: an address is one account's, or nobody's.
CREATE TABLE "account_address" (
    "address" VARCHAR(320) NOT NULL,
    "user_id" UUID NOT NULL,

    CONSTRAINT "account_address_pkey" PRIMARY KEY ("address"),
    CONSTRAINT "account_address_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "witness_user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "account_address_user_id_idx" ON "account_address"("user_id");
INSERT INTO "account_address" ("address", "user_id")
    SELECT "email", "id" FROM "witness_user";

CREATE FUNCTION "account_address_has_one_owner"() RETURNS trigger AS $$
DECLARE
  "before" text; "before_owner" uuid;
  "after" text; "after_owner" uuid;
  "holder" uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    "before" := lower(OLD."email");
    "before_owner" := (to_jsonb(OLD) ->> CASE TG_TABLE_NAME WHEN 'witness_user' THEN 'id' ELSE 'user_id' END)::uuid;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    "after" := lower(NEW."email");
    "after_owner" := (to_jsonb(NEW) ->> CASE TG_TABLE_NAME WHEN 'witness_user' THEN 'id' ELSE 'user_id' END)::uuid;
  END IF;

  IF "before" IS NOT NULL AND ("before", "before_owner") IS DISTINCT FROM ("after", "after_owner") THEN
    DELETE FROM "account_address" a
    WHERE a."address" = "before" AND a."user_id" = "before_owner"
      AND NOT EXISTS (SELECT 1 FROM "witness_user" u WHERE u."id" = "before_owner" AND lower(u."email") = "before")
      AND NOT EXISTS (SELECT 1 FROM "identity_link" l WHERE l."user_id" = "before_owner" AND lower(l."email") = "before");
  END IF;

  IF "after" IS NOT NULL THEN
    LOOP
      INSERT INTO "account_address" ("address", "user_id") VALUES ("after", "after_owner") ON CONFLICT DO NOTHING;
      -- Waits for whoever is giving the address up, and then tries again.
      SELECT a."user_id" INTO "holder" FROM "account_address" a WHERE a."address" = "after" FOR SHARE;
      EXIT WHEN FOUND;
    END LOOP;
    IF "holder" <> "after_owner" THEN
      RAISE EXCEPTION 'That address belongs to another account.'
        USING ERRCODE = 'unique_violation', CONSTRAINT = 'account_address_pkey',
              DETAIL = 'Key (address) already exists.';
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "account_address_has_one_owner" AFTER INSERT OR DELETE OR UPDATE OF "email", "id" ON "witness_user"
  FOR EACH ROW EXECUTE FUNCTION "account_address_has_one_owner"();
CREATE TRIGGER "account_address_has_one_owner" AFTER INSERT OR DELETE OR UPDATE OF "email", "user_id" ON "identity_link"
  FOR EACH ROW EXECUTE FUNCTION "account_address_has_one_owner"();

-- Addresses that their owner took off an account. Nothing is sent to them
-- until then, and that date passing gives nobody anything back.
CREATE TABLE "removed_address" (
    "address_hash" VARCHAR(64) NOT NULL,
    "removed_at" TIMESTAMPTZ(6) NOT NULL,
    "quarantined_until" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "removed_address_pkey" PRIMARY KEY ("address_hash")
);

-- Work addresses an account has had and has no longer, so that a personal one
-- can still be told apart from them.
CREATE TABLE "former_work_address" (
    "user_id" UUID NOT NULL,
    "mailbox_hash" VARCHAR(64) NOT NULL,
    "domain_hash" VARCHAR(64),
    "recorded_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "former_work_address_pkey" PRIMARY KEY ("user_id", "mailbox_hash"),
    CONSTRAINT "former_work_address_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "witness_user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Identities at the provider that were taken off an account. Whoever holds the
-- old password there still proves the same identity, so it never opens an
-- account again: not the one it was on, and not a new one. There is no end date.
CREATE TABLE "retired_identity" (
    "provider" VARCHAR(32) NOT NULL,
    "provider_subject" VARCHAR(255) NOT NULL,
    "retired_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retired_identity_pkey" PRIMARY KEY ("provider", "provider_subject")
);

CREATE FUNCTION "identity_link_retires"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "retired_identity" ("provider", "provider_subject")
  VALUES (OLD."provider", OLD."provider_subject") ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "identity_link_retires" AFTER DELETE ON "identity_link"
  FOR EACH ROW EXECUTE FUNCTION "identity_link_retires"();

CREATE FUNCTION "identity_link_is_not_retired"() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "retired_identity" r
    WHERE r."provider" = NEW."provider" AND r."provider_subject" = NEW."provider_subject"
  ) THEN
    RAISE EXCEPTION 'That identity was removed from an account.'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'retired_identity_pkey',
            DETAIL = 'Key (provider, provider_subject) already exists.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "identity_link_is_not_retired" BEFORE INSERT OR UPDATE OF "provider", "provider_subject" ON "identity_link"
  FOR EACH ROW EXECUTE FUNCTION "identity_link_is_not_retired"();

-- Sessions from before this have neither, so they reach nothing private.
ALTER TABLE "auth_session"
    ADD COLUMN "identity_link_id" UUID,
    ADD COLUMN "authenticated_at" TIMESTAMPTZ(6),
    ADD CONSTRAINT "auth_session_identity_link_id_fkey" FOREIGN KEY ("identity_link_id") REFERENCES "identity_link"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "auth_session_identity_link_id_idx" ON "auth_session"("identity_link_id");

ALTER TABLE "auth_login_attempt"
    ADD COLUMN "linking_personal" BOOLEAN,
    ADD COLUMN "linking_session_id" UUID,
    ADD CONSTRAINT "auth_login_attempt_linking_session_id_fkey" FOREIGN KEY ("linking_session_id") REFERENCES "auth_session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Which sign-in a membership was given to. So far each account has had one.
ALTER TABLE "organisation_membership"
    ADD COLUMN "identity_link_id" UUID,
    ADD CONSTRAINT "organisation_membership_identity_link_id_fkey" FOREIGN KEY ("identity_link_id") REFERENCES "identity_link"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "organisation_membership_identity_link_id_idx" ON "organisation_membership"("identity_link_id");
UPDATE "organisation_membership" m SET "identity_link_id" = l."id" FROM "identity_link" l WHERE l."user_id" = m."user_id";

ALTER TABLE "workspace_membership"
    ADD COLUMN "identity_link_id" UUID,
    ADD CONSTRAINT "workspace_membership_identity_link_id_fkey" FOREIGN KEY ("identity_link_id") REFERENCES "identity_link"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "workspace_membership_identity_link_id_idx" ON "workspace_membership"("identity_link_id");
UPDATE "workspace_membership" m SET "identity_link_id" = l."id" FROM "identity_link" l WHERE l."user_id" = m."user_id";

-- A sign-in that an organisation provided stays a work one for good, also once
-- the membership has ended. One already personal when invited stays personal.
CREATE FUNCTION "membership_makes_sign_in_institutional"() RETURNS trigger AS $$
DECLARE "org" uuid;
BEGIN
  IF NEW."identity_link_id" IS NULL THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'organisation_membership' THEN
    "org" := (to_jsonb(NEW) ->> 'organisation_id')::uuid;
  ELSE
    SELECT w."organisation_id" INTO "org" FROM "workspace" w
    WHERE w."id" = (to_jsonb(NEW) ->> 'workspace_id')::uuid;
  END IF;
  UPDATE "identity_link" l SET "institutional" = true
  WHERE l."id" = NEW."identity_link_id" AND NOT l."personal" AND NOT l."institutional"
    AND EXISTS (SELECT 1 FROM "organisation" o WHERE o."id" = "org" AND o."personal_owner_id" IS NULL);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "membership_makes_sign_in_institutional" AFTER INSERT OR UPDATE OF "identity_link_id" ON "organisation_membership"
  FOR EACH ROW EXECUTE FUNCTION "membership_makes_sign_in_institutional"();
CREATE TRIGGER "membership_makes_sign_in_institutional" AFTER INSERT OR UPDATE OF "identity_link_id" ON "workspace_membership"
  FOR EACH ROW EXECUTE FUNCTION "membership_makes_sign_in_institutional"();

UPDATE "identity_link" l SET "institutional" = true
WHERE EXISTS (
    SELECT 1 FROM "organisation_membership" m JOIN "organisation" o ON o."id" = m."organisation_id"
    WHERE m."identity_link_id" = l."id" AND o."personal_owner_id" IS NULL)
  OR EXISTS (
    SELECT 1 FROM "workspace_membership" m JOIN "workspace" w ON w."id" = m."workspace_id"
      JOIN "organisation" o ON o."id" = w."organisation_id"
    WHERE m."identity_link_id" = l."id" AND o."personal_owner_id" IS NULL)
  OR EXISTS (SELECT 1 FROM "workspace_invitation" i WHERE lower(i."invited_email") = l."email")
  OR EXISTS (SELECT 1 FROM "invitation_notification" n WHERE lower(n."recipient_email") = l."email");
