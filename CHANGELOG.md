# Changelog

All notable changes to Witness are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) as qualified in
[`docs/engineering/RELEASE_STRATEGY.md`](docs/engineering/RELEASE_STRATEGY.md).

Entries are generated from Conventional Commits and curated before release. Anything affecting
**consent, provenance, data sovereignty, security or migration** is called out explicitly in its
own subsection, regardless of size — those changes carry obligations for operators.

---

## [Unreleased]

### Added

- Workspace switcher: one signed-in identity can move between every workspace it belongs to, across
  organisations, and always sees the active workspace, organisation and role.
- Release gates for the database: the API and the graph worker refuse one whose migrations are not
  exactly their own, and any copy that is not the current database, disk snapshots included. Every
  change that takes access, consent or content away is journalled by the database and sent, signed, to
  an archive outside the host. A restored copy is served only after everything in it since the backup
  is applied again, no sign-in or role reaching more than it did. A revocation, withdrawal or erasure
  is said to be done only once the archive has it, whichever API instance is asked. Nothing is sent to
  an address that its owner had replaced since the backup. A recovery needs a checkpoint signed outside
  production. **Operators:** every profile but `development` now needs `WITNESS_ENVIRONMENT_ID`,
  the `WITNESS_SECURITY_ARCHIVE_…` settings, `WITNESS_OPERATOR_ALERT_EMAIL` and an enrolled database,
  and is closed while the archive cannot be reached. Migration `20261226120000_database_seal` renames a column, so an older API signs
  nobody in ([runbook](docs/operations/DATABASE_RELEASE_GATES.md)).
- Backup and recovery of the identity provider. Keycloak's backups are written only encrypted. Nobody
  signs in unless its database is proven to be the current one. A restored copy stays closed until it
  is reconciled with Witness's own database and the security archive: identities that were removed,
  disabled or deleted stay closed, and old passwords, reset links, sessions and second factors open
  nothing. Keycloak disables or deletes an identity only once the security archive has it, and its
  Witness sessions end with it. It changes an address, a second factor or the sign-in rules only once
  the archive knows that it is about to. If the host is lost before the outcome is known, a recovery
  locks that identity, or the whole realm. A reset link never gets past a second factor or replaces it, so whoever
  loses their authenticator needs an administrator. The two test accounts are only in the development
  stack. **Operators:** every profile but `development` now needs `WITNESS_IDENTITY_DATABASE_URL` and an
  enrolled identity provider, backups need `WITNESS_BACKUP_CERTIFICATE`, and only Keycloak 26.0 is
  accepted. An older Keycloak has to have its test accounts deleted first, and
  `WITNESS_REALM_SEED_PASSWORD` is no longer used. Migration `20261227120000_identity_provider` is additive
  ([runbook](docs/operations/IDENTITY_PROVIDER_RECOVERY.md)).
- Encrypted backups off the host. Witness's own backup, like Keycloak's, is now only written encrypted.
  Both are sent to a separate S3-compatible store that production can add to, and not read or delete
  from, and a release stops if they do not arrive. A backup is checked against the security archive
  before any of it is decrypted or run. It counts as verified, and its local copy may be deleted, only
  once somebody outside production has read it and signed for it. Each one is recorded with the
  certificate it was encrypted for. A release backs up again after it has migrated. The operator is told
  when none has left the host for 26 hours, or none was verified for 52.
  **Operators:** `scripts/pilot/backup.sh` and `deploy.sh` now need `WITNESS_BACKUP_CERTIFICATE` and the
  `WITNESS_BACKUP_STORE_…` settings, and `WITNESS_BACKUP_VERIFIER_KEYS` before local copies are ever
  deleted. `restore.sh` needs the private key and the archive's recovery credentials, and unencrypted
  older dumps are refused. An older release cannot recover a database once this one's scripts have
  backed it up. No store is provisioned. Migration `20261227180000_database_backups` is additive
  ([runbook](docs/operations/BACKUP_LIFECYCLE.md)).
- Uploading a recording, document or image to evidence works again. The limit on the parts of a form
  refused every one with "Too many parts", and refused a resource when all of its fields were filled in.
- Backup and recovery of stored files. Files in an S3-compatible file store are copied every night,
  encrypted, to a store that production can only add to. Each copy has a key of its own, which goes
  with the file's record, so a file that was erased does not come back and its copy cannot be opened
  once the database backups from before it have ended. A recovery compares every file to the recovered
  database and brings back those that are gone. **Operators:** where files are not in the database, the
  backup store needs a fourth bucket, `<bucket>-files`, and the nightly backup fails until every file
  has a copy. Migration `20261227210000_file_copies` adds two tables and a column
  ([runbook](docs/operations/STORED_FILE_RECOVERY.md)).
- Corrections to recovery after its review. While the identity provider is enrolled for the first time,
  it refuses every change until backups from after that were verified, so the host can be lost at any
  moment of the upgrade. Stored files are compared to their checksums again within 30 days, also those
  with a good copy, and one that is missing or altered is shown as that and served to nobody. After a
  recovery the whole file store is listed: what was erased is removed, also where the backup never knew
  of it, and whatever else has no record is put in quarantine and kept. Every database backup is
  checked together with the copies of files that it needs. A recovery of files is said to be complete
  only when all of it is. **Operators:** people cannot register or change a password at Keycloak from
  the start of the first upgrade until `scripts/ops/release-identity.sh` succeeds, which needs somebody
  outside production to verify the backups first. `recover-files.sh` now fails until every file is back.
  `WITNESS_FILE_VERIFY_DAYS` and `WITNESS_FILE_VERIFY_LIMIT_MB` are new and optional. An older release
  cannot recover a database once this one has run. Migration `20261228090000_recovery_corrections` is
  additive ([ADR-0037](architecture/decisions/ADR-0037-recovery-from-copies-outside-production.md)).
- Personal workspaces: a signed-in person can create one private workspace of their own, separate from
  every organisation. Migration `20261225090000_personal_workspace` is additive (ADR-0036).
  Help from Witness staff for someone who has lost every sign-in is required and not yet built.
- Personal data export: anyone signed in can download their account, memberships and profiles, and
  everything in their personal workspace, from My profile. Organisations' content is not included.
  What participants gave is included only while they consent to its use (ADR-0036).
- Workspace and institutional export: an administrator can download one workspace, or an organisation
  with every workspace they administer. New actions `workspace:export` and `organisation:export` are
  granted to administrators only, and override neither participant consent nor a restriction on
  knowledge.
- Personal, workspace and institutional exports now hold the history of items since deleted: what was
  deleted, when and by whom. The items themselves are not kept.
- Retention periods: an administrator can set how long a program keeps closed sessions and records, see
  what is past that, and put items on hold. New action `workspace:manage_retention`, administrators
  only. Migration `20261225100000_workspace_retention` is additive.
- Deletion at the end of a retention period, which an administrator confirms for each item. A session
  goes with everything in it, its files and the knowledge drawn only from it, also in the graph. It is
  refused for anything on hold, not yet due, or behind knowledge a community has restricted, and if
  anything has changed since the administrator reviewed it. Files are removed only after the database
  has committed, and are retried until each is checked to be gone; that cannot be rolled back.
  Knowledge that other sessions also support is hidden until a reviewer confirms it again. **What the
  item's audit events said is erased too**: who did what and when is kept, with the original hashes and
  links, but those events no longer match their hashes. They name the erasure in `erasure_id`, which
  has an attestation of its own. The database now refuses any other change to an audit event. New
  action `workspace:erase`. Migration `20261225110000_erasure` is additive. Update the graph worker
  with the API: an older one leaves erased knowledge in the graph. Every API process needs its file
  storage settings, because each of them finishes deletions.
- The owner of a personal workspace can delete any record, or any session that is not open, at any time.
  They can also set a period in My profile that lists old items as a reminder. No administrator can do
  either for them. It erases the same things, and is refused behind community-restricted knowledge.
- A second sign-in: anyone can add another verified address to their account from My profile, say which
  one is personal, choose where Witness writes to them, and remove one they no longer control.
  **Only a personal sign-in opens a personal workspace, its export, deletion and retention, or changes
  the account's settings.** Beside one, a work sign-in reaches only the memberships given to it. With
  only a work sign-in, an existing personal workspace is kept and stays closed until its owner sets up
  a personal one. A sign-in that an organisation provided or invited stays a work one for good, and a
  personal one needs a verified address separate from work: if that changes, what is private closes.
  A removed identity never opens an account again, and its address is invited by nobody for 90 days
  (`WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS`). An address belongs to one account at most. Removing one signs the account out
  everywhere else, ends its recording links and the invitations sent to it, and Witness never writes
  there again, apart from one notice without details. Migration `20261225120000_second_sign_in`:
  **stop the older API first and never return to it**
  ([plan](docs/operations/SECOND_SIGN_IN_MIGRATION.md), ADR-0036).
- Optional last day of access on a workspace membership, set from the program's Manage page.
- Ending an organisation membership first shows what the person answers for. Their sessions can be
  given to a colleague, and an administrator can take over their pending invitations.

### Security and migration

- Mail logs no longer hold the recipient's address, or the mail server's own error text.
- **Item histories identified participants.** Anyone who could read a piece of evidence could learn
  from its history which participant gave it, even when it was anonymous. A participant's history
  named the account behind a pseudonym or a restricted identity, and the reason they withdrew. All
  of this is now left out for readers, and the source of evidence for everyone. A named participant
  kept to facilitators no longer shows their account to readers either. The stored audit history,
  and its hashes, are unchanged. Actors from before accounts were identified are not named either,
  since one may be the participant (R-22).
- **Records were readable across organisations.** `/api/v1/records` accepted any signed-in user with
  a role anywhere. It is replaced by `/api/v1/workspaces/:workspaceId/records`, filtered and
  authorised by workspace (ADR-0035).
- **Knowledge was reachable across organisations.** Knowledge routes authorised only the organisation
  in the URL, so a member of one organisation could name another organisation's workspace beside it.
  They are now authorised for the workspace, which must belong to that organisation. Provenance and
  neighbourhood lookups are limited to that workspace too.
- A suspended, revoked or expired workspace membership now closes that workspace even to someone
  with an organisation role. Only an organisation administrator can restrict another one (ADR-0035).
- Concurrent membership changes can no longer undo a revocation.
- **People can describe themselves differently in each workspace.** A profile holds a name to use
  there, title, department, affiliation, responsibility, qualifications and contact details. Only its
  owner can write it, other workspaces do not see it, it grants no authority, and the account name is
  always shown beside a chosen one. The audit trail records which fields changed, not their contents.
  Administrators see only the name, title, department and affiliation, marked as self-described. The
  profile page says who sees what.
- The workspace home and People pages list only members who can use the workspace now. Suspended,
  revoked, expired and departed members no longer appear there as taking part.
- **Leaving an organisation ends the workspace access that came from it.** External collaborators and
  memberships of other organisations are unaffected. Someone who left can return through a new
  external invitation, with only the role it names. That cannot lift a suspension or a passed end
  date on the workspace membership itself. A capture link
  minted by a signed-in join stops working when that person's access ends. The members list marks memberships that no
  longer give access.
- **Leaving an organisation also withdraws what that person issued for it** (ADR-0035): pending
  invitations, join links nobody else at the organisation answers for, and their own capture links.
  Each has an audit event. Evidence, decisions and history are unchanged.
- While a member is suspended, invitations and join links that depend on them are refused, including
  first sign-in on an organisation invitation. Nothing is cancelled. The same applies while that
  person's account or role would no longer let them issue one.
- **Signing in through one organisation no longer admits someone to another.** An invitation nobody
  can answer for at that moment goes on hold and gives no access until it is taken up. Inviting an
  existing account, for the first time or again, also gives nothing until that person's next sign-in.
- **Retrying a join is checked like a first join.** A repeated request could obtain a new capture link
  after the join link expired, its session closed, or the person's access ended.
- A session can be given only to someone able to run sessions in its workspace. Once its facilitator
  could no longer run it, only an organisation administrator can reassign it.
- Closing a session revokes its join links. Reopening it needs a new link.
- Using a revoked or expired join link now answers with a clear refusal instead of a server error.
- Migration `20261225075000_invitation_accountability` is additive. Organisation invitations sent
  before it have no recorded sender, so they are not cancelled when someone leaves. The preflight
  lists them. **They admit nobody until an organisation administrator takes responsibility for each**
  on the Invitations page, which is audited. People who have already joined, and memberships granted
  directly, are unaffected.
- **Audit actors are identified by an immutable internal reference, not by display name.** Two people
  with the same name shared one audit identity, and a session participant could choose a pseudonym
  that matched a real member. Migration `20261225060000_actor_identity` is additive. Actors recorded
  earlier are left as they are, because whom each one meant cannot be proved; existing audit chains
  are untouched, and a person's next action starts a new actor. The database refuses
  any change to an actor's identity or kind. History, decision, approval and report screens
  now say when a name was matched by name only, typed by the person, used through a participant link,
  or belongs to an AI model or automated job. Completed transcripts and summaries are attributed to
  the model name the adapter reported, which is not proof of the exact model artifact.
- Workspace and organisation lists no longer include places where the caller's membership is
  suspended, revoked or expired.
- Migration `20261225050000_workspace_scoped_records_and_membership_expiry` is additive.

### Operator actions required

- Run `scripts/ops/preflight-workspace-scoping.sql` (read-only) before migrating. It lists records
  that need a workspace, knowledge rows written across organisations, and people who will lose access.
- Records created before this migration have no workspace and are withheld from every user. Decide
  which workspace each belongs to and set `record.workspace_id`. Nothing is deleted or guessed.

---

## [0.4.0] — 2026-09-01 — Controlled Commercial Settlement Release

> **Witness Institutional Pilot — provider-neutral paid activation under explicit operator control.**
>
> This release adds manual settlement for reviewed institutional invoices. It does not add checkout,
> Stripe, provider webhooks or automated evidence of money movement.

### Added

- Organisation-scoped linkage from a pending paid commercial change request to its invoice.
- Platform-operator manual settlement API and minimal internal settlement page.
- Exactly-once payment evidence through organisation-scoped idempotency and reference constraints.
- Transactional transition from verified payment to PAID invoice, APPLIED commercial request, ACTIVE
  subscription and evaluator-visible purchased capabilities.
- Hash-chained `payment.settled`, `invoice.paid` and `subscription.activated` audit events.
- Truthful customer invoice states without an unsupported “Pay now” or card-checkout claim.

### Security and migration

- Settlement requires a verified OIDC session and platform-scoped `payment:settle` authority;
  organisation administrator authority is insufficient.
- Cross-organisation invoice/payment linkage is rejected at application and database boundaries.
- Migration `20260901090000_manual_settlement_activation` is additive. It links invoices to commercial
  intent and adds payment idempotency constraints without changing existing subscription state.
- No payment-provider credentials or new infrastructure configuration are required.

### Operator actions required

- Apply Prisma migrations through the normal deployment workflow.
- Confirm the existing billing profile is complete without printing its values.
- Confirm an explicitly approved platform operator account exists before attempting settlement. Do
  not grant platform authority implicitly as part of deployment.
- Run the synthetic settlement smoke before processing any real institutional receipt.

### Known limitations

- External receipt verification is manual and remains the operator's responsibility.
- Partial payments, overpayments, refunds, reversals, chargebacks and renewal automation are not
  implemented.
- Card checkout, Stripe and provider webhooks are not implemented.
- ADR-0023 remains Proposed; this release does not change tenancy architecture or add PostgreSQL RLS.

## [0.3.0] — 2026-08-23 — Institutional Pilot Release

> **Witness Institutional Pilot Release — client-ready controlled pilot workflows.**
>
> Builds on the 0.2.0 controlled-pilot foundation with a substantially clearer
> facilitator and participant experience, reusable institutional onboarding,
> operational pilot controls and measurable evidence of pilot value.
>
> This remains a pre-1.0 release. Sensitive institutional data is subject to the
> deployment-specific readiness decision in
> `docs/operations/PILOT_1_READINESS.md`; this version number does not by itself
> authorise sensitive data or attachments.

### Added

- Client-ready program and session experience across the main Witness workflow,
  including clearer role-aware navigation, session journey guidance, evidence
  registers, consent views, review surfaces and program administration.
- Reusable institutional starter-profile presentation for regional /
  multi-community consultation, training/classroom work, formal proceedings,
  congregational meetings and general-purpose use without creating separate
  product forks.
- Browser audio recording and participant document/image evidence, with
  `evidence_submission` enforced as a distinct consent category.
- Organisation-level pilot value indicators derived from existing records:
  failed transcription and summary jobs, completed reviews, published reports
  and median session-close-to-report-publication time.
- Structured pilot feedback issue template that explicitly excludes participant
  names, quotations, transcripts and confidential session content.
- Pilot operations material:
  - `PILOT_1_READINESS.md`
  - `PILOT_LAUNCH_CHECKLIST.md`
  - `FACILITATOR_QUICKSTART.md`
  - client rollout profiles and onboarding runbook.

### Changed

- Client-facing terminology now consistently prefers **Program** where the
  underlying domain/API still uses `workspace`.
- Empty states, role descriptions, first-use guidance and administrator wording
  were rewritten around what a real facilitator needs to do next.
- API errors exposed in the web application use plain-language fallbacks rather
  than raw HTTP-oriented messages.
- Session, participant, consent, evidence, review, report and administration
  pages were substantially refined for real pilot operation.
- Sign-in/session handling now bounds and retries the identity session check
  rather than allowing an indefinite wait.

### Fixed

- Non-admin users being incorrectly locked out of their own authorised program
  pages.
- Quick-capture visibility for roles that can never submit evidence.
- Consent amendment and consent-configuration failure paths discovered during
  controlled UAT.
- Dead links and missing export-history feedback in the capture workflow.
- Native file-input and browser-recording usability issues, including mobile
  overflow and clearer browser capability guidance.
- Identity role consistency and centralised friendly authorisation errors.
- Pilot deployment now preserves the runner-managed `.env` across application
  checkouts.

### Consent, provenance and sovereignty

- Consent remains category-specific and fail-closed.
- `evidence_submission` authorises a participant submission; it does not invent
  authority on behalf of people identified inside a submitted artefact.
- Generated transcripts, summaries and suggestions remain drafts until a human
  confirms them.
- Report composition continues to apply consent/redaction at render time rather
  than copying participant-derived content into an uncontrolled second store.
- No external AI provider was enabled by this release; the deployed production
  profile continues to report external inference disabled.
- No claim of legal or regulatory compliance is made by the institutional
  profiles. Formal-proceeding deployments still require the institution to
  establish the applicable lawful basis and governance approvals.

### Operations

- PR #97 was merged to `main` and automatically deployed successfully.
- Production web, API readiness and identity endpoints were healthy after
  deployment.
- PostgreSQL, Keycloak and local Ollama inference reported healthy after
  deployment.
- Controlled-pilot database backups remained scheduled and checksum-valid
  during the release-preparation period.
- Pilot feedback, readiness and facilitator procedures are now reusable rather
  than rediscovered for each institution.

### Known limitations

- Fijian/iTaukei automated transcription is not approved as authoritative;
  human verification or manual transcription is required where textual
  accuracy matters.
- Speaker diarisation remains deferred.
- Neo4j knowledge-graph projection and OpenSearch hybrid/vector search remain
  unconfigured in the current production profile.
- Database-level row-level security is not yet the independent second tenant
  isolation layer; application/repository scoping remains the current
  enforcement layer.
- PDF export remains deferred; HTML, Markdown, JSON and CSV are supported.
- Sensitive institutional attachments remain subject to explicit storage
  protection/recovery and deployment-readiness approval.
- This release does not claim completion of the repository's longer-term Phase
  1–8 architecture roadmap.

## [0.2.0] — 2026-08-16 — Controlled Pilot

> **Witness Controlled Pilot — real institutional use under supervision.**
>
> Authenticated, role- and tenant-scoped, with consent enforcement, local transcription and AI
> summarisation, object storage with per-organisation quota, and report export. Not yet a general
> release: no multi-browser human UAT for the Reviewer/Observer roles, no genuine Fijian/iTaukei
> transcription evidence, and no offline/air-gapped install bundle.

Converts the engineering-complete build into an operationally supportable pilot: a verified
release candidate, a full production flight (login journey, role and tenant regression, backup and
independent restore, rollback procedure), production secret hygiene review, and a pilot support
path via GitHub Issues.

### Added

- Institutional onboarding: create an organisation with a starting profile (SPC, FTA, MOJ, Church),
  a storage quota, and a first administrator, in one step
- Per-organisation usage metering (storage, members, participants, sessions, transcription and AI
  jobs, exports)
- PWA installability (manifest, icons, `apple-mobile-web-app` metadata)
- A severity field (P0–P3) on the bug report template, for pilot-support triage

### Fixed

- Starter consent templates for the SPC/FTA/MOJ/Church profiles were missing the required
  `participation` category, which the domain layer rejects — new organisations created from these
  profiles would have failed to seed a usable starter template
- Report export (HTML, Markdown, CSV) silently omitted the organisation and program name, and
  dropped transcripts and the session summary entirely from three of four export formats — an
  operator exporting a session's record for an institution's own archive was not getting the whole
  record
- `scripts/ops/backup-status.sh` crashed with an unbound-variable error on the production host
  (Linux); it tried the BSD `stat` flag first, which is a different, non-erroring flag on GNU stat

### Operations

- First verified backup → independent restore drill against this release, using the documented
  `scripts/pilot/backup.sh` / `scripts/ops/restore.sh` path
- Rollback procedure confirmed: no schema migration in this release, so rollback is `git checkout`
  the previous known-good commit, rebuild, and recreate the affected containers
- Confirmed no leftover placeholder or example credentials in the production `.env`; tightened
  permissions on the UAT test-account password file

### Known limitations

- Reviewer and Observer role boundaries are proven at the API/authorization-policy level, not yet
  via a live authenticated browser session — passwords are never entered into a browser or an API
  call by the engineering agent, by design
- No genuine Fijian/iTaukei audio has been supplied to verify transcription in that language
- Safari/iPhone and Firefox have not been manually checked

## [0.1.0] — 2026-08-01 — Developer Preview

> **Witness Developer Preview — foundational institutional-memory workflow.**
>
> **Not production-ready.** Requests are not authenticated. Consent is not enforced. There is no AI
> extraction, no transcription and no knowledge graph. Do not put real institutional records in it.

The first release with running software. It proves the architecture end to end on one narrow
workflow rather than approximating the whole product.

### What it does

- **Capture** an institutional record from a named source, with the source type and date required —
  a record without provenance is refused by the domain, not merely discouraged.
- **Store** it in PostgreSQL, the sole system of record (ADR-0004).
- **Display** it, with unaccepted records prominently labelled as candidates rather than record.
- **Show its provenance** — source, when the source occurred, when Witness captured it, and who by.
- **Human review** — submit, confirm, correct, reject, reopen. Corrections are tracked as a distinct
  state from confirmations, because correction rate is how `VISION.md` measures whether extraction is
  trustworthy.
- **Audit trail** — append-only, hash-chained, verified on every read and surfaced in the UI.
- **Health and readiness** — `/health` does no I/O so a database blip cannot cause a restart loop;
  `/ready` reports every dependency, the deployment profile, data residency, build identifier, and an
  explicit list of what this build does not implement.

### Deliberately not implemented

Named here and served by the API at `/ready`, so no one has to guess whether something is broken or
simply unbuilt:

- AI extraction of candidate assertions (Phase 5)
- Transcription and diarisation (Phase 5)
- Knowledge graph projection (Phase 4)
- Consent service — grants, scopes, revocation (Phase 3)
- Keycloak authentication and Casbin authorisation (Phase 2)
- Hybrid search (Phase 6)
- Multi-tenant isolation and row-level security (Phase 3)
- Event-driven projection rebuild (Phase 4)

Nothing in that list is simulated or stubbed to look present.

### Consent, provenance and sovereignty

- **Provenance is structurally required.** `packages/domain` offers no path that constructs a record
  without a source and a capturing actor, and the database columns are NOT NULL.
- **Only a human can accept a record** into institutional memory. The P4 check lives in the domain,
  so it holds for every caller rather than for whichever controller remembered it.
- **Consent is NOT enforced.** `consent_grant_id` exists and is threaded through, but the consent
  service is Phase 3. This is stated rather than implied, and the column becomes NOT NULL then.
- **The sovereign profile refuses to start** with an external model provider configured — including
  when it is supplied through the base URL or API key alone (ADR-0009, ADR-0013).
- **The development profile refuses to run in production**, which is what keeps the permissive
  development authorisation adapter unreachable there.

### Security

- Authorisation is a real boundary with deny-by-default: a route with no declared policy is refused
  rather than allowed, and an unrecognised role grants nothing.
- `AuthorizationPort` is the Phase 2 integration point for Keycloak and Casbin (ADR-0007). The
  development adapter behind it performs **no authentication**, says so in the UI and in its logs,
  and throws at construction outside the development profile.
- No secret appears in configuration served over the network; verified by test.
- Audit content is deliberately excluded from log output — parameter values here are the words people
  said in a meeting.

### Added — engineering

- `packages/domain` — pure domain model, no runtime dependencies, no infrastructure imports.
- `packages/config` — environment validation and deployment-profile enforcement.
- `packages/contracts` — API types and runtime schemas, Apache-2.0.
- `services/api-gateway` — NestJS over Prisma and PostgreSQL.
- `apps/web` — Next.js application.
- Toolchain activated: pnpm workspace, TypeScript project references, ESLint, Prettier, Vitest,
  Turborepo, and the lockfile that switches on the dormant CI code gates.
- 110 tests: 26 domain, 13 configuration, 12 contract, 18 API, 20 invariant, 21 adversarial.

### Added — governance

- ADR-0021 reconciling canonical product scope and architecture (decision D-6).
- `docs/governance/LICENSING.md` documenting the Apache-2.0 boundary and the outstanding D-1 action.
- Ten departments with ownership, authority and prohibited actions.
- Phase execution plan, department assignment board and agent handoff protocol.
- Developer onboarding, executed end to end rather than described.

### Fixed

- `.env.example` was missing `KEYCLOAK_ADMIN_PASSWORD`, which the compose stack marks mandatory —
  every new contributor's first `make dev` would have failed naming a variable the template never
  mentioned. A CI gate now prevents the class.
- Docker Compose resolves `.env` relative to the compose file's directory, so the root `.env` was
  never loaded and `make dev` could not have worked as documented.
- Seven scripts and compose files referenced by the Makefile and `package.json` did not exist.
- `next build` failed on the 404 route when `NODE_ENV=development` leaked from `.env`.

### Removed

- `memory/changelog.md`, which recorded an authentication module, a user module, RBAC, AI services
  and notifications as built. None of it existed.
- `docs/vision.md`, `docs/architecture.md`, `docs/coding-standards.md` and `memory/decisions.md`,
  superseded under ADR-0021 with their content preserved verbatim in its appendix.

### Known limitations

- Requests are not authenticated. The `X-Witness-Dev-User` header is unverified and trivially forged.
- Consent is not enforced.
- Single-tenant only; there is no tenant isolation.
- The audit log is tamper-**evident**, not tamper-proof. An attacker who rewrites the entire chain
  produces a valid one; external anchoring is Phase 7.
- `TD-001` — dependency review is not running. GitHub's Dependency graph is unavailable on this
  repository, so the gate probes and warns rather than pretending to run. Must be closed before
  Phase 2 introduces the first real dependency.
- Append-only enforcement for the audit log is in the repository layer, not yet a database trigger.

### Architecture status

Canonical and unchanged: ADR-0000 through ADR-0021, all accepted. Nothing in this release supersedes
an ADR. **Next phase:** Phase 2 — infrastructure and identity, beginning with closing TD-001.

---

## [Unreleased]

### Added

- Repository scaffold covering the full enterprise structure (`.ai/`, `agents/`, `architecture/`,
  `docs/`, `apps/`, `packages/`, `services/`, `workers/`, `infrastructure/`, `deployments/`,
  `sdk/`, `examples/`, `scripts/`, `templates/`, `.github/`).
- Foundational documentation: `PROJECT_CONTEXT.md`, `VISION.md`, `MISSION.md`, `ROADMAP.md`,
  `STATUS.md`, `GOVERNANCE.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`.
- Architecture baseline: `ARCHITECTURE.md`, `SYSTEM_CONTEXT.md`, `TECH_STACK.md`, `DATA_MODEL.md`,
  `KNOWLEDGE_GRAPH.md`, `EVENT_CATALOGUE.md`, `SECURITY_ARCHITECTURE.md`,
  `DEPLOYMENT_ARCHITECTURE.md`.
- Architecture Decision Records ADR-0000 through ADR-0020.
- Engineering operating system: engineering and product operating models; branch, repository,
  release and documentation strategies; code review, CI/CD, security review, issue and pull
  request workflows; testing strategy; coding standards; AI development workflow.
- Nineteen role charters in `agents/`.
- Governance framework: consent framework, digital sovereignty policy, Indigenous data
  sovereignty protocols, risk register, decision log, technical debt register.
- Open-source dependency evaluation dossier with per-dependency exit strategies.
- CI/CD workflows, issue and pull request templates, CODEOWNERS, Dependabot configuration.
- Scaffolding templates for ADRs, RFCs, services, packages, runbooks and postmortems.

### Notes

- No application code has been released. Witness is pre-implementation; see [`STATUS.md`](STATUS.md).

---

## Release entry format

Each released version uses this shape:

```markdown
## [1.4.0] — 2027-05-14

### ⚠️ Operator action required

Anything requiring an operator to act before or during upgrade.

### 🔐 Security

Security fixes, with CVE identifiers where assigned.

### 🤝 Consent & sovereignty

Changes to consent semantics, data residency, egress behaviour or retention.

### 🧬 Data migration

Schema or projection changes, with rebuild requirements and expected duration.

### Added / Changed / Deprecated / Removed / Fixed

Standard Keep a Changelog sections.

### Contributors

Everyone whose work is in this release.
```

[Unreleased]: https://github.com/scigns/witness/commits/main
