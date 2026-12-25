-- ADR-0035: records belong to a workspace, and a workspace membership may end.
--
-- Additive. Existing records keep a NULL workspace_id: nothing in the old
-- schema says which workspace they came from, so none is guessed here. The API
-- returns only records with a workspace, which withholds those rows without
-- altering or deleting them.

ALTER TABLE "record" ADD COLUMN "workspace_id" UUID;

ALTER TABLE "record" ADD CONSTRAINT "record_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "record_workspace_id_updated_at_idx" ON "record"("workspace_id", "updated_at");

ALTER TABLE "workspace_membership" ADD COLUMN "expires_at" TIMESTAMPTZ(6);
