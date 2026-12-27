-- People and things for the rehearsal. None of it is about anybody.
-- Every session's token is its account's name, repeated by the script.
BEGIN;
INSERT INTO witness_user (id, display_name, email, account_state, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000000a1', 'Admin', 'admin@agency.example', 'active', now()),
  ('00000000-0000-4000-8000-0000000000a2', 'Ana', 'ana@agency.example', 'active', now()),
  ('00000000-0000-4000-8000-0000000000a3', 'Ben', 'ben@agency.example', 'active', now());
INSERT INTO identity_link
  (id, provider, provider_subject, user_id, linked_at, email, email_confirmed, personal, institutional) VALUES
  ('00000000-0000-4000-8000-0000000000b1', 'keycloak', 'admin-work', '00000000-0000-4000-8000-0000000000a1', now(), 'admin@agency.example', true, false, true),
  ('00000000-0000-4000-8000-0000000000b2', 'keycloak', 'ana-work', '00000000-0000-4000-8000-0000000000a2', now(), 'ana@agency.example', true, false, false),
  ('00000000-0000-4000-8000-0000000000b3', 'keycloak', 'ben-work', '00000000-0000-4000-8000-0000000000a3', now(), 'ben@agency.example', true, false, true),
  ('00000000-0000-4000-8000-0000000000b4', 'keycloak', 'ana-home', '00000000-0000-4000-8000-0000000000a2', now(), 'ana@home.example', true, true, false);
INSERT INTO auth_session (id, session_token_hash, user_id, identity_link_id, authenticated_at, expires_at)
  SELECT gen_random_uuid(), encode(sha256(convert_to(token, 'UTF8')), 'hex'), user_id::uuid, link::uuid, now(), now() + interval '6 hours'
  FROM (VALUES
    ('admin-session', '00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b1'),
    ('ana-work-session', '00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000b2'),
    ('ana-home-session', '00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000b4'),
    ('ben-session', '00000000-0000-4000-8000-0000000000a3', '00000000-0000-4000-8000-0000000000b3')
  ) AS s (token, user_id, link);
INSERT INTO actor (id, kind, display_name, subject) VALUES
  ('00000000-0000-4000-8000-0000000000c1', 'human', 'Admin', 'user:00000000-0000-4000-8000-0000000000a1');

INSERT INTO organisation (id, name) VALUES ('00000000-0000-4000-8000-0000000000d1', 'Rehearsal agency');
INSERT INTO billing_account (id, organisation_id, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000000d2', '00000000-0000-4000-8000-0000000000d1', now());
INSERT INTO subscription (id, organisation_id, billing_account_id, plan_id, status, current_period_start, updated_at) VALUES
  (gen_random_uuid(), '00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000d2',
    '10000000-0000-4000-8000-000000000001', 'FREE', now(), now());
INSERT INTO workspace (id, organisation_id, name, updated_at) VALUES
  ('00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000d1', 'Program', now());
INSERT INTO organisation_membership (id, organisation_id, user_id, state, identity_link_id, updated_at)
  SELECT ('00000000-0000-4000-8000-0000000001' || n)::uuid, '00000000-0000-4000-8000-0000000000d1',
    ('00000000-0000-4000-8000-0000000000' || n)::uuid, 'active',
    ('00000000-0000-4000-8000-0000000000' || replace(n, 'a', 'b'))::uuid, now()
  FROM unnest(ARRAY['a1', 'a2', 'a3']) AS n;
INSERT INTO workspace_membership (id, workspace_id, user_id, state, identity_link_id, updated_at)
  SELECT ('00000000-0000-4000-8000-0000000002' || n)::uuid, '00000000-0000-4000-8000-0000000000e1',
    ('00000000-0000-4000-8000-0000000000' || n)::uuid, 'active',
    ('00000000-0000-4000-8000-0000000000' || replace(n, 'a', 'b'))::uuid, now()
  FROM unnest(ARRAY['a1', 'a2', 'a3']) AS n;
INSERT INTO role_assignment (id, scope_type, organisation_id, workspace_id, user_id, role, updated_at) VALUES
  (gen_random_uuid(), 'organisation', '00000000-0000-4000-8000-0000000000d1', NULL, '00000000-0000-4000-8000-0000000000a1', 'admin', now()),
  (gen_random_uuid(), 'workspace', NULL, '00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000a1', 'admin', now()),
  (gen_random_uuid(), 'workspace', NULL, '00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000a2', 'facilitator', now()),
  (gen_random_uuid(), 'workspace', NULL, '00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000a3', 'facilitator', now());

-- One session stays, and one will be erased.
INSERT INTO co_design_session (id, organisation_id, workspace_id, title, purpose, session_type,
    delivery_mode, primary_facilitator_id, status, closed_at, participant_visibility, updated_at)
  SELECT ('00000000-0000-4000-8000-0000000003' || n)::uuid, '00000000-0000-4000-8000-0000000000d1',
    '00000000-0000-4000-8000-0000000000e1', 'Session ' || n, 'Rehearsal', 'workshop', 'online',
    '00000000-0000-4000-8000-0000000000a1', 'closed', now() - interval '2 years', 'facilitators_only', now()
  FROM unnest(ARRAY['01', '02']) AS n;
INSERT INTO session_participant (id, organisation_id, workspace_id, session_id, display_name,
    participant_type, participation_mode, identity_mode, identity_visibility, invitation_status,
    attendance_status, consent_status_summary, updated_at) VALUES
  ('00000000-0000-4000-8000-000000000401', '00000000-0000-4000-8000-0000000000d1',
    '00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-000000000301', 'Participant',
    'community', 'online', 'named', 'facilitators_only', 'accepted', 'present', 'granted', now());
INSERT INTO consent_template (id, family_id, organisation_id, workspace_id, name, purpose, version,
    status, plain_language_summary, categories, updated_at) VALUES
  ('00000000-0000-4000-8000-000000000501', '00000000-0000-4000-8000-000000000501',
    '00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000e1', 'Consent',
    'Rehearsal', 1, 'active', 'Rehearsal', '[]', now());
INSERT INTO participant_consent_record (id, organisation_id, workspace_id, session_id,
    participant_id, consent_template_id, template_version, category_decisions, capture_method,
    captured_at, updated_at) VALUES
  ('00000000-0000-4000-8000-000000000601', '00000000-0000-4000-8000-0000000000d1',
    '00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-000000000301',
    '00000000-0000-4000-8000-000000000401', '00000000-0000-4000-8000-000000000501', 1, '{}',
    'verbal', now(), now());
INSERT INTO evidence (id, organisation_id, workspace_id, session_id, evidence_type, title, content,
    captured_at, attribution_mode, identity_visibility, updated_at)
  SELECT ('00000000-0000-4000-8000-0000000007' || n)::uuid, '00000000-0000-4000-8000-0000000000d1',
    '00000000-0000-4000-8000-0000000000e1', ('00000000-0000-4000-8000-0000000003' || n)::uuid,
    'quote', 'Evidence', 'What was said in session ' || n, now(), 'unattributed',
    'facilitators_only', now()
  FROM unnest(ARRAY['01', '02']) AS n;

-- Knowledge from each, confirmed, and waiting to go to the graph.
INSERT INTO knowledge_entity (id, organisation_id, workspace_id, entity_type, canonical_label,
    ontology_version, created_by_id)
  SELECT ('00000000-0000-4000-8000-0000000008' || n)::uuid, '00000000-0000-4000-8000-0000000000d1',
    '00000000-0000-4000-8000-0000000000e1', 'concept', 'Concept ' || n, '1',
    '00000000-0000-4000-8000-0000000000c1'
  FROM unnest(ARRAY['01', '02']) AS n;
INSERT INTO knowledge_candidate_assertion (id, organisation_id, workspace_id, assertion_type, payload,
    source_evidence_ids, extraction_method, proposed_by_id, status)
  SELECT ('00000000-0000-4000-8000-0000000009' || n)::uuid, '00000000-0000-4000-8000-0000000000d1',
    '00000000-0000-4000-8000-0000000000e1', 'entity_attribute', '{}',
    ARRAY[('00000000-0000-4000-8000-0000000007' || n)::uuid], 'human',
    '00000000-0000-4000-8000-0000000000c1', 'confirmed'
  FROM unnest(ARRAY['01', '02']) AS n;
INSERT INTO knowledge_provenance_chain (id, candidate_id, source_evidence_ids, extraction_method,
    confirmed_by_actor_id, confirmed_at)
  SELECT ('00000000-0000-4000-8000-000000000a' || n)::uuid, ('00000000-0000-4000-8000-0000000009' || n)::uuid,
    ARRAY[('00000000-0000-4000-8000-0000000007' || n)::uuid], 'human',
    '00000000-0000-4000-8000-0000000000c1', now()
  FROM unnest(ARRAY['01', '02']) AS n;
INSERT INTO knowledge_assertion (id, organisation_id, workspace_id, candidate_id, assertion_type,
    provenance_chain_id, confidence, valid_from, created_by_id)
  SELECT ('00000000-0000-4000-8000-000000000b' || n)::uuid, '00000000-0000-4000-8000-0000000000d1',
    '00000000-0000-4000-8000-0000000000e1', ('00000000-0000-4000-8000-0000000009' || n)::uuid,
    'entity_attribute', ('00000000-0000-4000-8000-000000000a' || n)::uuid, 1, now(),
    '00000000-0000-4000-8000-0000000000c1'
  FROM unnest(ARRAY['01', '02']) AS n;
INSERT INTO knowledge_entity_attribute (id, entity_id, attribute_key, attribute_value, assertion_id,
    valid_from, created_by_id)
  SELECT gen_random_uuid(), ('00000000-0000-4000-8000-0000000008' || n)::uuid, 'note',
    'Known from session ' || n, ('00000000-0000-4000-8000-000000000b' || n)::uuid, now(),
    '00000000-0000-4000-8000-0000000000c1'
  FROM unnest(ARRAY['01', '02']) AS n;
INSERT INTO event_log_entry (id, organisation_id, workspace_id, aggregate_type, aggregate_id,
    event_type, payload, occurred_at)
  SELECT ('00000000-0000-4000-8000-000000000c' || n)::uuid, '00000000-0000-4000-8000-0000000000d1',
    '00000000-0000-4000-8000-0000000000e1', 'knowledge_assertion',
    ('00000000-0000-4000-8000-000000000b' || n)::uuid, 'rehearsal.knowledge.assertion.confirmed.v1',
    '{}', now()
  FROM unnest(ARRAY['01', '02']) AS n;
INSERT INTO outbox (id, event_id, destination, status)
  SELECT gen_random_uuid(), id, 'graph-projector', 'pending' FROM event_log_entry
  WHERE event_type = 'rehearsal.knowledge.assertion.confirmed.v1';
COMMIT;
