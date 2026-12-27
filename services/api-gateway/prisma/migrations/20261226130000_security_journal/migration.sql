-- What a restored database has to be told (docs/operations/DATABASE_RELEASE_GATES.md).

-- Every change that takes access, consent or content away, in order. Written by
-- the triggers below in the transaction that makes the change, so no code path
-- can make one without the other. Ids, hashes and states only.
CREATE TABLE "security_journal" (
    "sequence" BIGINT NOT NULL,
    "previous_hash" CHAR(64) NOT NULL,
    "hash" CHAR(64) NOT NULL,
    -- JSON, kept as the text that was hashed.
    "body" TEXT NOT NULL,

    CONSTRAINT "security_journal_pkey" PRIMARY KEY ("sequence")
);
CREATE UNIQUE INDEX "security_journal_hash_key" ON "security_journal"("hash");

-- Where the journal is, and how much of it the archive outside this host has.
CREATE TABLE "security_journal_state" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    -- Which installation this is. Set once, by enrolment.
    "environment" VARCHAR(64),
    -- Another one after each recovery.
    "incarnation" UUID,
    "sequence" BIGINT NOT NULL DEFAULT 0,
    "hash" CHAR(64) NOT NULL DEFAULT repeat('0', 64),
    -- The last segment that the archive is known to have.
    "segment" BIGINT NOT NULL DEFAULT 0,
    "segment_hash" CHAR(64) NOT NULL DEFAULT repeat('0', 64),
    "archived_sequence" BIGINT NOT NULL DEFAULT 0,
    -- When it last had everything, by this server's clock.
    "confirmed_at" TIMESTAMPTZ(6),
    -- Since when it has not had everything, or NULL while it does.
    "unconfirmed_since" TIMESTAMPTZ(6),
    -- The next segment, signed, until the archive has it.
    "pending" TEXT,
    -- The archive holds a later history than this database.
    "superseded_at" TIMESTAMPTZ(6),
    -- The graph was built from another state of this database.
    "graph_stale_since" TIMESTAMPTZ(6),

    CONSTRAINT "security_journal_state_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "security_journal_state_is_one" CHECK ("id" = 1)
);
INSERT INTO "security_journal_state" DEFAULT VALUES;

-- Requests that may change something, from before they do until the archive has
-- what they changed. Every API instance goes by it, and a new one after a
-- crash, so that none says that something is done which another one, or
-- the one before, could not have confirmed.
CREATE TABLE "unconfirmed_request" (
    "id" UUID NOT NULL,
    -- Of its method and path.
    "request" CHAR(64) NOT NULL,
    -- How far the journal was before it, and after it. NULL until it has ended.
    "from_sequence" BIGINT NOT NULL,
    "to_sequence" BIGINT,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "unconfirmed_request_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "unconfirmed_request_request_idx" ON "unconfirmed_request"("request");

CREATE FUNCTION "refuse_journal_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The security journal is only ever added to.' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER "security_journal_is_append_only"
  BEFORE UPDATE OR DELETE ON "security_journal"
  FOR EACH ROW EXECUTE FUNCTION "refuse_journal_change"();
CREATE TRIGGER "security_journal_is_not_emptied"
  BEFORE TRUNCATE ON "security_journal"
  FOR EACH STATEMENT EXECUTE FUNCTION "refuse_journal_change"();

-- Arguments: what it is about, then the columns to write down. A column with a
-- question mark holds something a person wrote: only whether it is filled in.
-- `destination_hash` is where Witness writes to an account: never the address,
-- only a hash that is made with the account's id, so that the same address on
-- two accounts does not show. NULL is nowhere.
CREATE FUNCTION "journal_change"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed jsonb := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  detail jsonb := '{}'::jsonb;
  field text;
  state "security_journal_state"%ROWTYPE;
  new_body text;
  new_hash text;
BEGIN
  FOR i IN 1 .. TG_NARGS - 1 LOOP
    IF TG_ARGV[i] = 'destination_hash' THEN
      detail := detail || jsonb_build_object('destination_hash',
        CASE WHEN changed ->> 'notification_withheld_at' IS NULL THEN encode(sha256(convert_to(
          (changed ->> 'id') || ' ' || lower(coalesce(changed ->> 'notification_email', changed ->> 'email')),
          'UTF8')), 'hex') END);
      CONTINUE;
    END IF;
    field := rtrim(TG_ARGV[i], '?');
    detail := detail || jsonb_build_object(field,
      CASE WHEN field = TG_ARGV[i] THEN changed -> field ELSE to_jsonb(changed ->> field IS NOT NULL) END);
  END LOOP;
  -- One at a time, so the numbers have no gaps. These triggers run as the
  -- transaction commits, so this is held for a moment and nothing is locked after it.
  SELECT * INTO state FROM "security_journal_state" WHERE "id" = 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The security journal has no state.';
  END IF;
  new_body := jsonb_build_object(
    'environment', state."environment",
    'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'kind', TG_ARGV[0],
    'subject', changed ->> 'id',
    'removed', TG_OP = 'DELETE',
    'detail', detail)::text;
  new_hash := encode(sha256(convert_to((state."sequence" + 1) || ' ' || state."hash" || ' ' || new_body, 'UTF8')), 'hex');
  INSERT INTO "security_journal" ("sequence", "previous_hash", "hash", "body")
  VALUES (state."sequence" + 1, state."hash", new_hash, new_body);
  UPDATE "security_journal_state" SET "sequence" = state."sequence" + 1, "hash" = new_hash,
    "unconfirmed_since" = coalesce(state."unconfirmed_since", clock_timestamp()) WHERE "id" = 1;
  RETURN NULL;
END $$;

-- Sign-ins and addresses.
CREATE CONSTRAINT TRIGGER "journal_retired_identity" AFTER INSERT ON "retired_identity"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('credential', 'provider', 'provider_subject', 'retired_at');
CREATE CONSTRAINT TRIGGER "journal_removed_address" AFTER INSERT OR UPDATE ON "removed_address"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('address', 'address_hash', 'removed_at', 'quarantined_until');
CREATE CONSTRAINT TRIGGER "journal_former_work_address" AFTER INSERT ON "former_work_address"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('work_address', 'user_id', 'mailbox_hash', 'domain_hash', 'recorded_at');

-- What each sign-in is: an owner's own, an organisation's, or neither yet, and
-- whether its address is vouched for. Its identity at the provider goes with it,
-- or nobody could tell later which one was lost with the database.
CREATE CONSTRAINT TRIGGER "journal_sign_in_added" AFTER INSERT ON "identity_link"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('sign_in', 'user_id', 'provider', 'provider_subject', 'personal', 'institutional', 'email_confirmed');
CREATE CONSTRAINT TRIGGER "journal_sign_in" AFTER UPDATE ON "identity_link"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."user_id" IS DISTINCT FROM NEW."user_id"
     OR OLD."personal" IS DISTINCT FROM NEW."personal"
     OR OLD."institutional" IS DISTINCT FROM NEW."institutional"
     OR OLD."email_confirmed" IS DISTINCT FROM NEW."email_confirmed")
  EXECUTE FUNCTION "journal_change"('sign_in', 'user_id', 'provider', 'provider_subject', 'personal', 'institutional', 'email_confirmed');
CREATE CONSTRAINT TRIGGER "journal_sign_in_gone" AFTER DELETE ON "identity_link"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('sign_in');

-- Set by a recovery, for an account whose own personal sign-in was lost with the
-- database. Its other sign-ins reach no more than they did beside that one.
ALTER TABLE "witness_user" ADD COLUMN "personal_sign_in_lost_at" TIMESTAMPTZ(6);

-- Where Witness writes to an account. A recovery that cannot tell which address
-- its owner chose withholds everything until they choose one again.
ALTER TABLE "witness_user" ADD COLUMN "notification_withheld_at" TIMESTAMPTZ(6);
CREATE CONSTRAINT TRIGGER "journal_notification" AFTER UPDATE ON "witness_user"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (coalesce(OLD."notification_email", OLD."email") IS DISTINCT FROM coalesce(NEW."notification_email", NEW."email")
     OR OLD."notification_withheld_at" IS DISTINCT FROM NEW."notification_withheld_at")
  EXECUTE FUNCTION "journal_change"('notification', 'destination_hash');

-- Accounts, memberships and roles, and which sign-in a membership was given to.
CREATE CONSTRAINT TRIGGER "journal_account" AFTER UPDATE ON "witness_user"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."account_state" IS DISTINCT FROM NEW."account_state")
  EXECUTE FUNCTION "journal_change"('account', 'account_state');
CREATE CONSTRAINT TRIGGER "journal_organisation_membership" AFTER UPDATE ON "organisation_membership"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."state" IS DISTINCT FROM NEW."state"
     OR OLD."identity_link_id" IS DISTINCT FROM NEW."identity_link_id")
  EXECUTE FUNCTION "journal_change"('organisation_membership', 'state', 'identity_link_id');
CREATE CONSTRAINT TRIGGER "journal_organisation_membership_gone" AFTER DELETE ON "organisation_membership"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('organisation_membership');
-- One that restricts somebody closes the workspace to what they inherit from the
-- organisation, so it has to be known even where the backup has none of it.
CREATE CONSTRAINT TRIGGER "journal_workspace_membership_added" AFTER INSERT ON "workspace_membership"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW."expires_at" IS NOT NULL OR NEW."state" IN ('suspended', 'revoked'))
  EXECUTE FUNCTION "journal_change"('workspace_membership', 'workspace_id', 'user_id', 'affiliation_type', 'state', 'expires_at', 'identity_link_id');
CREATE CONSTRAINT TRIGGER "journal_workspace_membership" AFTER UPDATE ON "workspace_membership"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."state" IS DISTINCT FROM NEW."state" OR OLD."expires_at" IS DISTINCT FROM NEW."expires_at"
     OR OLD."identity_link_id" IS DISTINCT FROM NEW."identity_link_id")
  EXECUTE FUNCTION "journal_change"('workspace_membership', 'workspace_id', 'user_id', 'affiliation_type', 'state', 'expires_at', 'identity_link_id');
CREATE CONSTRAINT TRIGGER "journal_workspace_membership_gone" AFTER DELETE ON "workspace_membership"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('workspace_membership');
CREATE CONSTRAINT TRIGGER "journal_role" AFTER UPDATE ON "role_assignment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."role" IS DISTINCT FROM NEW."role")
  EXECUTE FUNCTION "journal_change"('role', 'role');
CREATE CONSTRAINT TRIGGER "journal_role_gone" AFTER DELETE ON "role_assignment"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('role');

-- Restrictions on programs and on deleting.
CREATE CONSTRAINT TRIGGER "journal_workspace" AFTER UPDATE ON "workspace"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."status" IS DISTINCT FROM NEW."status")
  EXECUTE FUNCTION "journal_change"('workspace', 'status');
CREATE CONSTRAINT TRIGGER "journal_session_hold" AFTER UPDATE ON "co_design_session"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD."retention_hold_reason" IS NULL) <> (NEW."retention_hold_reason" IS NULL))
  EXECUTE FUNCTION "journal_change"('session_hold', 'retention_hold_reason?');
CREATE CONSTRAINT TRIGGER "journal_record_hold" AFTER UPDATE ON "record"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN ((OLD."retention_hold_reason" IS NULL) <> (NEW."retention_hold_reason" IS NULL))
  EXECUTE FUNCTION "journal_change"('record_hold', 'retention_hold_reason?');

-- Consent, and what participants have asked for.
CREATE CONSTRAINT TRIGGER "journal_consent" AFTER UPDATE ON "participant_consent_record"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."withdrawn_at" IS DISTINCT FROM NEW."withdrawn_at"
     OR OLD."superseded_by_record_id" IS DISTINCT FROM NEW."superseded_by_record_id"
     OR OLD."expires_at" IS DISTINCT FROM NEW."expires_at")
  EXECUTE FUNCTION "journal_change"('consent', 'withdrawn_at', 'superseded_by_record_id', 'expires_at');
CREATE CONSTRAINT TRIGGER "journal_participant" AFTER UPDATE ON "session_participant"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."withdrawn_at" IS DISTINCT FROM NEW."withdrawn_at"
     OR OLD."identity_mode" IS DISTINCT FROM NEW."identity_mode"
     OR OLD."identity_visibility" IS DISTINCT FROM NEW."identity_visibility")
  EXECUTE FUNCTION "journal_change"('participant', 'withdrawn_at', 'identity_mode', 'identity_visibility');
CREATE CONSTRAINT TRIGGER "journal_evidence" AFTER UPDATE ON "evidence"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."withdrawn_at" IS DISTINCT FROM NEW."withdrawn_at"
     OR OLD."attribution_mode" IS DISTINCT FROM NEW."attribution_mode"
     OR OLD."identity_visibility" IS DISTINCT FROM NEW."identity_visibility")
  EXECUTE FUNCTION "journal_change"('evidence', 'withdrawn_at', 'attribution_mode', 'identity_visibility');

-- Restrictions on knowledge, a community's own included.
CREATE CONSTRAINT TRIGGER "journal_knowledge_entity" AFTER UPDATE ON "knowledge_entity"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."community_restriction_id" IS DISTINCT FROM NEW."community_restriction_id"
     OR OLD."sensitivity_class" IS DISTINCT FROM NEW."sensitivity_class")
  EXECUTE FUNCTION "journal_change"('knowledge_entity', 'community_restriction_id', 'sensitivity_class');
CREATE CONSTRAINT TRIGGER "journal_knowledge_domain" AFTER UPDATE ON "knowledge_domain"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."validation_policy" IS DISTINCT FROM NEW."validation_policy"
     OR OLD."default_sensitivity" IS DISTINCT FROM NEW."default_sensitivity")
  EXECUTE FUNCTION "journal_change"('knowledge_domain', 'validation_policy', 'default_sensitivity');
CREATE CONSTRAINT TRIGGER "journal_knowledge_assertion" AFTER UPDATE ON "knowledge_assertion"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD."retracted_at" IS DISTINCT FROM NEW."retracted_at"
     OR OLD."quarantined_at" IS DISTINCT FROM NEW."quarantined_at"
     OR OLD."sensitivity_class" IS DISTINCT FROM NEW."sensitivity_class"
     OR OLD."perspective_tags" IS DISTINCT FROM NEW."perspective_tags")
  EXECUTE FUNCTION "journal_change"('knowledge_assertion', 'retracted_at', 'quarantined_at', 'sensitivity_class', 'perspective_tags');

-- Deletions somebody confirmed.
CREATE CONSTRAINT TRIGGER "journal_erasure" AFTER INSERT ON "erasure"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION "journal_change"('erasure', 'workspace_id', 'item_type', 'item_id', 'plan_digest', 'confirmed_at');

-- Why nothing may be served from, or done with, this database, or NULL. The API
-- and the graph worker both ask it. Without `max_lag` it leaves out whether the
-- archive has been heard from lately, which is for them to see to once running.
CREATE FUNCTION "witness_access_problem"(expected_environment text, max_lag interval) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  state "security_journal_state"%ROWTYPE;
BEGIN
  SELECT * INTO state FROM "security_journal_state" WHERE "id" = 1;
  IF NOT FOUND THEN RETURN 'no_journal'; END IF;
  IF state."superseded_at" IS NOT NULL THEN RETURN 'superseded'; END IF;
  IF state."environment" IS NULL THEN RETURN 'not_enrolled'; END IF;
  IF state."environment" IS DISTINCT FROM expected_environment THEN RETURN 'other_environment'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "database_seal"
    WHERE "system_identifier" = (SELECT "system_identifier"::text FROM pg_control_system())
      AND "database_oid" = (SELECT "oid"::bigint FROM pg_database WHERE "datname" = current_database())
      AND "table_oid" = '"database_seal"'::regclass::oid::bigint
  ) THEN RETURN 'not_settled'; END IF;
  -- A server's files put back from a snapshot are started again, and what they
  -- say of the archive is from before that.
  IF max_lag IS NOT NULL AND (state."confirmed_at" IS NULL
    OR state."confirmed_at" < greatest(pg_postmaster_start_time(), clock_timestamp() - max_lag))
  THEN RETURN 'not_confirmed'; END IF;
  RETURN NULL;
END $$;
