-- ADR-0036: a personal workspace lives in a container that belongs to one
-- person. Every table already scopes by organisation, so the container is an
-- organisation row that names its owner; institutions have NULL there.
--
-- Additive. The triggers are what make "nobody else" true whichever code
-- writes: no membership, role, invitation or join link for another person can
-- exist in a personal container, and a container cannot change owner or be
-- turned into an institution, nor a workspace moved in or out of one.

ALTER TABLE "organisation" ADD COLUMN "personal_owner_id" UUID;
ALTER TABLE "organisation" ADD CONSTRAINT "organisation_personal_owner_id_fkey"
  FOREIGN KEY ("personal_owner_id") REFERENCES "witness_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "organisation_personal_owner_id_key" ON "organisation"("personal_owner_id");

CREATE FUNCTION "personal_container_is_fixed"() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'organisation' THEN
    IF NEW."personal_owner_id" IS DISTINCT FROM OLD."personal_owner_id" THEN
      RAISE EXCEPTION 'The owner of a personal workspace cannot be changed.'
        USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'personal_container_is_fixed';
    END IF;
  ELSIF NEW."organisation_id" IS DISTINCT FROM OLD."organisation_id" AND EXISTS (
    SELECT 1 FROM "organisation" o
    WHERE o."id" IN (NEW."organisation_id", OLD."organisation_id") AND o."personal_owner_id" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'A workspace cannot be moved into or out of a personal space.'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'personal_container_is_fixed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "personal_container_is_fixed" BEFORE UPDATE ON "organisation"
  FOR EACH ROW EXECUTE FUNCTION "personal_container_is_fixed"();
CREATE TRIGGER "personal_container_is_fixed" BEFORE UPDATE ON "workspace"
  FOR EACH ROW EXECUTE FUNCTION "personal_container_is_fixed"();

-- Reads the row as JSON because the guarded tables do not share columns. An
-- invitation or join link has no "user_id", so none is ever the owner's.
CREATE FUNCTION "personal_container_has_one_member"() RETURNS trigger AS $$
DECLARE
  "row" jsonb := to_jsonb(NEW);
  "owner" uuid;
BEGIN
  SELECT o."personal_owner_id" INTO "owner" FROM "organisation" o
  WHERE o."id" = COALESCE(
    ("row" ->> 'organisation_id')::uuid,
    (SELECT w."organisation_id" FROM "workspace" w WHERE w."id" = ("row" ->> 'workspace_id')::uuid)
  );
  IF "owner" IS NOT NULL AND ("row" ->> 'user_id')::uuid IS DISTINCT FROM "owner" THEN
    RAISE EXCEPTION 'A personal workspace belongs to one person and cannot be shared.'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'personal_container_has_one_member';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "personal_container_has_one_member" BEFORE INSERT OR UPDATE ON "organisation_membership"
  FOR EACH ROW EXECUTE FUNCTION "personal_container_has_one_member"();
CREATE TRIGGER "personal_container_has_one_member" BEFORE INSERT OR UPDATE ON "workspace_membership"
  FOR EACH ROW EXECUTE FUNCTION "personal_container_has_one_member"();
CREATE TRIGGER "personal_container_has_one_member" BEFORE INSERT OR UPDATE ON "role_assignment"
  FOR EACH ROW EXECUTE FUNCTION "personal_container_has_one_member"();
CREATE TRIGGER "personal_container_has_one_member" BEFORE INSERT OR UPDATE ON "workspace_invitation"
  FOR EACH ROW EXECUTE FUNCTION "personal_container_has_one_member"();
CREATE TRIGGER "personal_container_has_one_member" BEFORE INSERT OR UPDATE ON "session_join_link"
  FOR EACH ROW EXECUTE FUNCTION "personal_container_has_one_member"();
