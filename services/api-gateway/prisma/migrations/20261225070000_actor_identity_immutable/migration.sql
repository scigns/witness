-- An audit actor keeps the identity it was created with.
--
-- The unique index on "subject" stops two actors sharing an identity. It does
-- not stop one actor being given a different one, which would silently
-- re-attribute every audit event that refers to it. This trigger refuses any
-- UPDATE that changes "id", "kind" or "subject", including filling in the NULL
-- subject of an actor recorded before identities existed.
--
-- Writing the same value back is allowed: the atomic upsert in
-- `resolveActor` does that on conflict.
--
-- This guards against application defects and ordinary SQL. A role that owns
-- the table can still disable a trigger; see DATA_MODEL.md, "Audit".

CREATE FUNCTION "actor_identity_is_immutable"() RETURNS trigger AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."subject" IS DISTINCT FROM OLD."subject" THEN
    RAISE EXCEPTION 'The identity of audit actor % cannot be changed.', OLD."id"
      USING ERRCODE = 'integrity_constraint_violation',
            CONSTRAINT = 'actor_identity_is_immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "actor_identity_is_immutable"
  BEFORE UPDATE ON "actor"
  FOR EACH ROW EXECUTE FUNCTION "actor_identity_is_immutable"();
