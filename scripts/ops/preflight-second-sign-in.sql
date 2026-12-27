-- Preflight for migration 20261225120000 (ADR-0036). READ ONLY.
--
--   psql "$DATABASE_URL" -X -f scripts/ops/preflight-second-sign-in.sql
--
-- Run it before the migration and again after. It works on both schemas and
-- prints identifiers and counts only, never names or email addresses. What to
-- do with each result is in docs/operations/SECOND_SIGN_IN_MIGRATION.md.

\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo '== 1. Accounts that share an address (must be none: the migration would refuse)'
SELECT array_agg(id ORDER BY created_at) AS accounts
FROM witness_user WHERE email IS NOT NULL
GROUP BY lower(email) HAVING count(*) > 1;

\echo '== 2. Active accounts with more than one sign-in, before the migration (expect none)'
SELECT user_id, count(*) AS sign_ins
FROM identity_link l
WHERE to_jsonb(l) -> 'personal' IS NULL
GROUP BY user_id HAVING count(*) > 1;

\echo '== 3. Active accounts with no sign-in at all (nobody can open these)'
SELECT id FROM witness_user u
WHERE account_state = 'active' AND NOT EXISTS (SELECT 1 FROM identity_link l WHERE l.user_id = u.id);

\echo '== 4. Personal workspaces, and how many stay closed until a personal sign-in is set up'
SELECT count(*) AS personal_workspaces,
       count(*) FILTER (WHERE NOT EXISTS (
         SELECT 1 FROM identity_link l
         WHERE l.user_id = o.personal_owner_id AND to_jsonb(l) ->> 'personal' = 'true'
       )) AS waiting_for_their_owner
FROM organisation o WHERE personal_owner_id IS NOT NULL;

\echo '== 5. Memberships reached only by a personal sign-in (after the migration)'
SELECT 'organisation' AS of, count(*) FROM organisation_membership m
WHERE to_jsonb(m) ? 'identity_link_id' AND to_jsonb(m) ->> 'identity_link_id' IS NULL
UNION ALL
SELECT 'workspace', count(*) FROM workspace_membership m
WHERE to_jsonb(m) ? 'identity_link_id' AND to_jsonb(m) ->> 'identity_link_id' IS NULL;

ROLLBACK;
