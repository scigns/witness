-- A second sign-in that people add to their own account. Additive.

ALTER TABLE "identity_link" ADD COLUMN "email" VARCHAR(320);

-- Sessions from before this have neither, so they cannot change sign-ins.
ALTER TABLE "auth_session"
    ADD COLUMN "identity_link_id" UUID,
    ADD COLUMN "authenticated_at" TIMESTAMPTZ(6),
    ADD CONSTRAINT "auth_session_identity_link_id_fkey" FOREIGN KEY ("identity_link_id") REFERENCES "identity_link"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "auth_session_identity_link_id_idx" ON "auth_session"("identity_link_id");

ALTER TABLE "auth_login_attempt"
    ADD COLUMN "linking_user_id" UUID,
    ADD CONSTRAINT "auth_login_attempt_linking_user_id_fkey" FOREIGN KEY ("linking_user_id") REFERENCES "witness_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
