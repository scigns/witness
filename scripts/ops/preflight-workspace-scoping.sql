-- Preflight for migration 20261225050000 and ADR-0035. READ ONLY.
--
--   psql "$DATABASE_URL" -X -f scripts/ops/preflight-workspace-scoping.sql
--
-- Run it before the migration (and again after, to see what is left). It works
-- on both schemas and prints identifiers and counts only, never record
-- content, names or email addresses.
--
-- What to do with the result:
--   1. No records listed: nothing needs assigning.
--   2. Records listed: they will be hidden from everyone, not deleted, until
--      someone with authority over them says which workspace each belongs to.
--      The clues below are not proof of ownership. Do not assign from them.
--   3. "Paired with the wrong organisation" must be zero. Anything else means
--      knowledge was written across organisations: stop and investigate.
--   4. "Access that will end" lists people who keep access today only through
--      an organisation role. Confirm that ending it is what was intended.
--
--   5. "Ambiguous historical attribution" lists audit actors that were matched
--      by name. They stay as written and are shown as unverified. Nobody
--      should rewrite them to a guessed person.
--
--   6. "Organisation invitations with nobody recorded as responsible" were sent
--      before that was kept (migration 20261225075000). They still work and are
--      not cancelled when the unknown sender leaves. After the upgrade, an
--      administrator of the organisation reviews each one on its Invitations
--      page and takes responsibility for it, or revokes it on the People page.
--      Both are audited. Never fill in the sender from other clues.
--
-- Rollback: the migration only adds two nullable columns, one index and one
-- foreign key, so the previous release runs on the new schema.

\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;

\echo '== Totals'
SELECT (SELECT count(*) FROM organisation) AS organisations,
       (SELECT count(*) FROM workspace) AS workspaces,
       (SELECT count(*) FROM record) AS records,
       (SELECT count(*) FROM record r WHERE to_jsonb(r) ->> 'workspace_id' IS NULL)
         AS records_needing_assignment;

\echo '== Records needing an authorised workspace assignment'
-- capturer_name_shared: the capturing actor was matched by display name, so
-- when several people share it, the actor cannot say which of them it was.
SELECT r.id AS record_id,
       r.captured_at,
       r.review_state,
       s.kind AS source_kind,
       r.captured_by_id AS actor_id,
       (SELECT count(*) FROM audit_event e
         WHERE e.subject_type = 'record' AND e.subject_id = r.id) AS audit_events,
       (SELECT count(*) FROM witness_user u WHERE u.display_name = a.display_name) > 1
         AS capturer_name_shared
FROM record r
JOIN source s ON s.id = r.source_id
JOIN actor a ON a.id = r.captured_by_id
WHERE to_jsonb(r) ->> 'workspace_id' IS NULL
ORDER BY r.captured_at;

\echo '== Knowledge rows paired with the wrong organisation (must be zero)'
SELECT k.kind, count(*) AS mismatched
FROM (
  SELECT 'domain' AS kind, organisation_id, workspace_id FROM knowledge_domain
  UNION ALL SELECT 'entity', organisation_id, workspace_id FROM knowledge_entity
  UNION ALL SELECT 'relationship', organisation_id, workspace_id FROM knowledge_relationship
  UNION ALL SELECT 'assertion', organisation_id, workspace_id FROM knowledge_assertion
  UNION ALL SELECT 'candidate', organisation_id, workspace_id FROM knowledge_candidate_assertion
  UNION ALL SELECT 'merge log', organisation_id, workspace_id FROM knowledge_entity_merge_log
) k
JOIN workspace w ON w.id = k.workspace_id
WHERE w.organisation_id <> k.organisation_id
GROUP BY k.kind;

\echo '== Access that will end: restricted in a workspace, but holding an organisation role'
SELECT m.workspace_id, m.user_id, m.state, to_jsonb(m) ->> 'expires_at' AS expires_at,
       ra.role AS organisation_role
FROM workspace_membership m
JOIN workspace w ON w.id = m.workspace_id
JOIN organisation_membership om
  ON om.organisation_id = w.organisation_id AND om.user_id = m.user_id
 AND om.state IN ('invited', 'active')
JOIN role_assignment ra
  ON ra.organisation_id = w.organisation_id AND ra.user_id = m.user_id
WHERE m.state IN ('suspended', 'revoked')
   OR (to_jsonb(m) ->> 'expires_at')::timestamptz <= now()
ORDER BY m.workspace_id, m.user_id;

\echo '== Ambiguous historical attribution: human actors with no internal identity'
-- accounts_with_name: 0 is a guest or former name, 1 is likely but unproven,
-- 2 or more cannot be told apart.
SELECT a.id AS actor_id,
       (SELECT count(*) FROM witness_user u WHERE u.display_name = a.display_name)
         AS accounts_with_name,
       (SELECT count(*) FROM audit_event e WHERE e.actor_id = a.id) AS audit_events
FROM actor a
WHERE a.kind = 'human' AND to_jsonb(a) ->> 'subject' IS NULL
ORDER BY accounts_with_name DESC, a.id;

\echo '== Organisation invitations with nobody recorded as responsible'
-- None of these admits anyone until an administrator ratifies it on the
-- Invitations page. People who have already signed in, and memberships made
-- active directly, are not affected and not listed.
SELECT m.organisation_id, m.id AS membership_id, m.created_at AS invited_at,
       m.state AS membership_state, n.id IS NOT NULL AS delivery_recorded
FROM organisation_membership m
JOIN witness_user u ON u.id = m.user_id
LEFT JOIN invitation_notification n ON n.membership_id = m.id
WHERE to_jsonb(n) ->> 'accountable_user_id' IS NULL
  AND (m.state = 'on_hold' OR (u.account_state = 'invited' AND m.state = 'invited'))
ORDER BY m.organisation_id, m.created_at;

ROLLBACK;
