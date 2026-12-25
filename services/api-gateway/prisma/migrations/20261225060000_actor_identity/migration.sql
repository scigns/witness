-- Actors are identified by an immutable internal subject, not a display name.
--
-- Additive. Existing rows keep a NULL subject: they were matched by name, so
-- which person each one meant cannot be proved, and none is guessed here. No
-- audit event is touched, so every existing hash chain still verifies.

ALTER TABLE "actor" ADD COLUMN "subject" VARCHAR(200);

CREATE UNIQUE INDEX "actor_subject_key" ON "actor"("subject");
