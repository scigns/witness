-- How long a workspace keeps closed sessions and records, and holds on single
-- items. Additive: every workspace starts with no period, so nothing is due.
-- Nothing here deletes anything.

ALTER TABLE "workspace" ADD COLUMN "retention_months" INTEGER;
ALTER TABLE "workspace" ADD CONSTRAINT "workspace_retention_months_check"
  CHECK ("retention_months" BETWEEN 1 AND 1200);

ALTER TABLE "co_design_session" ADD COLUMN "retention_hold_reason" VARCHAR(500);
ALTER TABLE "record" ADD COLUMN "retention_hold_reason" VARCHAR(500);
