-- A second sign-in that people add to their own account, and where Witness
-- writes to them. Additive, but an API from before this cannot read an account
-- whose address has been removed: roll forward once anyone has removed one.

ALTER TABLE "identity_link"
    ADD COLUMN "email" VARCHAR(320),
    ADD COLUMN "personal" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "witness_user"
    ALTER COLUMN "email" DROP NOT NULL,
    ADD COLUMN "notification_email" VARCHAR(320),
    ADD CONSTRAINT "witness_user_can_be_written_to" CHECK ("email" IS NOT NULL OR "notification_email" IS NOT NULL);

-- Addresses that their owner took off an account. Nothing is sent to them.
CREATE TABLE "removed_address" (
    "address_hash" VARCHAR(64) NOT NULL,
    "removed_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "removed_address_pkey" PRIMARY KEY ("address_hash")
);

-- Sessions from before this have neither, so they cannot change sign-ins.
ALTER TABLE "auth_session"
    ADD COLUMN "identity_link_id" UUID,
    ADD COLUMN "authenticated_at" TIMESTAMPTZ(6),
    ADD CONSTRAINT "auth_session_identity_link_id_fkey" FOREIGN KEY ("identity_link_id") REFERENCES "identity_link"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "auth_session_identity_link_id_idx" ON "auth_session"("identity_link_id");

ALTER TABLE "auth_login_attempt"
    ADD COLUMN "linking_personal" BOOLEAN,
    ADD COLUMN "linking_user_id" UUID,
    ADD CONSTRAINT "auth_login_attempt_linking_user_id_fkey" FOREIGN KEY ("linking_user_id") REFERENCES "witness_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
