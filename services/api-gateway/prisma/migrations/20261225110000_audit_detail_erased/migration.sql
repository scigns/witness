-- When an item is erased, what its audit events said about it is erased too.
-- The events stay, with who did what and when, and this says why an event no
-- longer matches the hash made from it. Additive.

ALTER TABLE "audit_event" ADD COLUMN "detail_erased_at" TIMESTAMPTZ(6);
