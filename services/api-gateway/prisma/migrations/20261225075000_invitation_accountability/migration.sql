-- ADR-0035: an invitation is cancelled when the person answering for it leaves
-- the organisation, unless an administrator took it over first.
--
-- Additive. Existing rows stay NULL: for a workspace invitation that means its
-- recorded inviter; for an organisation invitation it means the sender was not
-- recorded, and none is guessed.

ALTER TABLE "workspace_invitation" ADD COLUMN "accountable_user_id" UUID;
ALTER TABLE "workspace_invitation" ADD CONSTRAINT "workspace_invitation_accountable_user_id_fkey"
  FOREIGN KEY ("accountable_user_id") REFERENCES "witness_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "workspace_invitation_inviter_id_status_idx" ON "workspace_invitation"("inviter_id", "status");
CREATE INDEX "workspace_invitation_accountable_user_id_status_idx" ON "workspace_invitation"("accountable_user_id", "status");

ALTER TABLE "invitation_notification" ADD COLUMN "accountable_user_id" UUID;
ALTER TABLE "invitation_notification" ADD CONSTRAINT "invitation_notification_accountable_user_id_fkey"
  FOREIGN KEY ("accountable_user_id") REFERENCES "witness_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "invitation_notification_accountable_user_id_idx" ON "invitation_notification"("accountable_user_id");
