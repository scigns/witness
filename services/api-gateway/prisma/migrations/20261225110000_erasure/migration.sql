-- Erasing an item for good, once an administrator has confirmed it. Additive.

-- What was confirmed, kept until every copy outside this database is gone too.
CREATE TABLE "erasure" (
    "id" UUID NOT NULL,
    "organisation_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "item_type" VARCHAR(32) NOT NULL,
    "item_id" UUID NOT NULL,
    "plan_digest" VARCHAR(64) NOT NULL,
    "confirmed_by_id" UUID NOT NULL,
    "confirmed_at" TIMESTAMPTZ(6) NOT NULL,
    "graph_event_id" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "erasure_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "erasure_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "erasure_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "erasure_confirmed_by_id_fkey" FOREIGN KEY ("confirmed_by_id") REFERENCES "actor"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "erasure_item_type_item_id_key" ON "erasure"("item_type", "item_id");
CREATE INDEX "erasure_workspace_id_idx" ON "erasure"("workspace_id");
CREATE INDEX "erasure_completed_at_next_attempt_at_idx" ON "erasure"("completed_at", "next_attempt_at");

CREATE TABLE "erasure_file" (
    "id" UUID NOT NULL,
    "erasure_id" UUID NOT NULL,
    "storage_key" VARCHAR(500) NOT NULL,
    "removed_at" TIMESTAMPTZ(6),

    CONSTRAINT "erasure_file_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "erasure_file_erasure_id_fkey" FOREIGN KEY ("erasure_id") REFERENCES "erasure"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "erasure_file_erasure_id_idx" ON "erasure_file"("erasure_id");

-- Why an audit event no longer says what it said, and so no longer matches the
-- hash made from it.
ALTER TABLE "audit_event" ADD COLUMN "erasure_id" UUID;
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_erasure_id_fkey" FOREIGN KEY ("erasure_id") REFERENCES "erasure"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "audit_event" ADD CONSTRAINT "audit_event_erased_detail_check" CHECK ("erasure_id" IS NULL OR "metadata" = '{}'::jsonb);
CREATE INDEX "audit_event_erasure_id_idx" ON "audit_event"("erasure_id");

-- An audit event is never changed, except that an erasure on record may empty
-- its detail, once. Its identity, hash and link to the event before it stay.
-- The role that owns the table can still disable this.
CREATE FUNCTION "audit_event_only_erased"() RETURNS trigger AS $$
BEGIN
  IF OLD."erasure_id" IS NOT NULL
     OR NEW."erasure_id" IS NULL
     OR (to_jsonb(NEW) - 'metadata' - 'erasure_id') <> (to_jsonb(OLD) - 'metadata' - 'erasure_id')
  THEN
    RAISE EXCEPTION 'An audit event may only lose its detail to a recorded erasure.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "audit_event_only_erased" BEFORE UPDATE ON "audit_event"
  FOR EACH ROW EXECUTE FUNCTION "audit_event_only_erased"();

-- Knowledge that also drew on erased evidence is kept from everyone until a
-- reviewer has confirmed it again on the evidence that is left.
ALTER TABLE "knowledge_assertion" ADD COLUMN "quarantined_at" TIMESTAMPTZ(6);
ALTER TABLE "knowledge_candidate_assertion" ADD COLUMN "evidence_erased_at" TIMESTAMPTZ(6);
