# Pilot Operations

**Status:** Active
**Owner:** Infrastructure Lead with Engineering

The minimum needed to run a controlled internal pilot safely, and nothing more.
This is not an observability platform; it is the set of procedures somebody has
to be able to follow at 2am without reading the source.

For the target-state, full-scale operator experience see
[`DEPLOYMENT_GUIDE.md`](DEPLOYMENT_GUIDE.md). For a live incident see
[`INCIDENT_RESPONSE.md`](INCIDENT_RESPONSE.md).

---

## What is deployed

Five components, on one node:

| Component  | What it is                                              | Exposed                |
| ---------- | ------------------------------------------------------- | ---------------------- |
| `proxy`    | Caddy — terminates TLS, obtains and renews certificates | 80, 443                |
| `web`      | Next.js standalone server                               | via proxy only         |
| `api`      | NestJS API gateway                                      | via proxy only         |
| `keycloak` | The identity provider (ADR-0007)                        | via proxy only         |
| `postgres` | The system of record (ADR-0004)                         | **not exposed at all** |

The database publishes no port. It is reachable only from the compose network.
Publishing 5432 "just for a moment" is how an internal database becomes an
internet-facing one.

## Environment variables

Names only — every value comes from the operator's secret store.
[`deployments/cloud-managed/.env.example`](../../deployments/cloud-managed/.env.example)
is the full list scoped to this deployment, with commentary; these are the
ones it cannot start without:

`WITNESS_DEPLOYMENT_PROFILE`, `NODE_ENV`, `WITNESS_INSTANCE_NAME`,
`WITNESS_DATA_RESIDENCY`, `DATABASE_URL`, `OIDC_ISSUER`, `KEYCLOAK_CLIENT_ID`,
`JWT_AUDIENCE`, `WITNESS_WEB_ORIGIN`, `WITNESS_OIDC_REDIRECT_URI`,
`NEXT_PUBLIC_WITNESS_API_URL`, `NEXT_PUBLIC_WITNESS_PROFILE`,
`WITNESS_WEB_HOST`, `WITNESS_API_HOST`, `WITNESS_OIDC_HOST`,
`OIDC_PUBLIC_URL`, `WITNESS_ACME_EMAIL`, `POSTGRES_PASSWORD`,
`KEYCLOAK_ADMIN`, `KEYCLOAK_ADMIN_PASSWORD`, `KEYCLOAK_DB_USER`,
`KEYCLOAK_DB_PASSWORD`, `WITNESS_ENVIRONMENT_ID`,
`WITNESS_OPERATOR_ALERT_EMAIL` and the `WITNESS_SECURITY_ARCHIVE_…` settings
([release gates](DATABASE_RELEASE_GATES.md#setting-up-the-archive)).

Outside the `development` profile the API **refuses to start** if the OIDC
values are missing, or if `WITNESS_WEB_ORIGIN` / `WITNESS_OIDC_REDIRECT_URI` is
absent, plaintext, or points at loopback. That is deliberate: both have a
localhost default that is right for a developer and silently wrong for a
deployment, and the resulting failure surfaces as something else — a CORS error,
an "invalid redirect_uri" from Keycloak.

## Deployment — server-only controlled operations

Routine developer work requires no production connection or local Docker. All full CI runs on
GitHub-hosted runners; the self-hosted production runner is reserved for approved deployment.
No laptop service is involved after a push. See [remote-first
execution](../engineering/REMOTE_FIRST_EXECUTION.md).

For the current release, legacy automatic deployment remains intentionally disabled. Use only the
repository's authoritative workflow after all release gates pass; do not use ad hoc Compose builds
or migrations from a developer machine or arbitrary checkout. The candidate deployment script pulls
approved GHCR digests and has no API/web build fallback.
See the [artifact pipeline](../release/REGISTRY_ARTIFACT_PIPELINE_2026-10-06.md); it is not
deployed.

`prisma migrate deploy` applies committed migrations and nothing else. Never use
`prisma db push` against a deployed database: it reshapes the schema to match the
current source with no migration history and no review.

Do **not** run `pnpm seed` against a deployed instance. It writes synthetic
fixtures that read like real institutional decisions.

## Continuous deployment

On the deployment server, `make pilot-deploy` (`scripts/pilot/deploy.sh`) performs the approved
sequence, with a [rehearsed restoration](DATABASE_RELEASE_GATES.md#at-every-deployment), plus
a health check and an automatic rollback of the running containers if it
fails — it is the one place the deploy sequence is defined, run identically by
a human or by CI (`docs/engineering/CI_CD.md`'s "no logic in YAML" rule).
Database migrations are forward-only and are **not** rolled back by this
script; a failed migration needs manual attention regardless of container
rollback.

`.github/workflows/deploy.yml` declares a trigger after `CI` passes on
`main`, but is intentionally disabled during the release hold. Exact release/rollback approval
variables must also pass; a successful CI run alone does not authorise deployment. It targets a
**self-hosted** runner rather than reaching out from a
GitHub-hosted one, because the pilot host has no inbound port open — only the
Cloudflare Tunnel — and a polling runner keeps it that way. To activate it on
a host that doesn't have the runner yet:

```bash
# On the pilot host itself, one time:
# 1. GitHub → repo → Settings → Actions → Runners → New self-hosted runner,
#    label it "witness-pilot" in addition to the default "self-hosted" label.
# 2. Follow the displayed ./config.sh command, then install as a service:
./svc.sh install && ./svc.sh start
```

Until a runner is registered, `deploy.yml` simply has nothing to run on and
every push to `main` shows the deploy job queued/skipped — CI and merges are
unaffected either way. Repository variables `WITNESS_PILOT_API_URL` and
`WITNESS_PILOT_WEB_URL` (Settings → Environments → `pilot`) must be set to the
public hostnames before the first automated run.

The reference/pilot deployment this targets is Witness's own demo and trial
environment, operated by us — not a customer's infrastructure. It carries
synthetic data only (see "Environments" in `docs/engineering/CI_CD.md`); real
institutional engagements get their own self-hosted instance.

## First run

Deny-by-default goes all the way down: on a freshly migrated database nobody
holds an `admin` role, so no HTTP request can create the first organisation.
One command, once:

```bash
docker compose … run --rm \
  -e WITNESS_BOOTSTRAP_ORGANISATION_NAME="Your Institution" \
  -e WITNESS_BOOTSTRAP_ADMIN_EMAIL=… -e WITNESS_BOOTSTRAP_ADMIN_NAME="…" \
  api pnpm bootstrap
```

It refuses to run once any organisation exists.

## Onboarding a pilot user

Platform-scoped authority is managed separately; see
[`PLATFORM_ROLE_MANAGEMENT_RUNBOOK.md`](PLATFORM_ROLE_MANAGEMENT_RUNBOOK.md).

Two steps, in this order.

1. Create the person in Keycloak (or federate your directory to it) with a
   **verified** email address.
2. Invite them into the organisation:

```bash
docker compose … run --rm \
  -e WITNESS_INVITE_ORGANISATION="Your Institution" \
  -e WITNESS_INVITE_EMAIL=… -e WITNESS_INVITE_NAME="…" \
  -e WITNESS_INVITE_ROLE=contributor \
  api pnpm invite
```

The Witness account stays inert until that person signs in through the identity
provider with a verified email that matches. An invitation grants nothing to
anyone who cannot already authenticate.

Roles: `admin`, `facilitator`, `contributor`, `reviewer`, `participant`,
`reader`. Adding someone to a _workspace_ is done in the application, on the
workspace page, by an administrator.

## Secrets rotation

`scripts/ops/rotate-secrets.sh <postgres-app|postgres-keycloak|keycloak-admin|all>`
rotates a live credential in place: generates a new value, applies it through
the service's own admin interface (`ALTER ROLE` for the two Postgres roles,
`kcadm.sh` for the Keycloak admin password — an env var change alone does
nothing for an already-initialised instance, since the compose file's
`POSTGRES_PASSWORD`/`KEYCLOAK_ADMIN_PASSWORD` are consumed only on first-time
init), writes the new value into `.env`, restarts whatever consumes it, and
health-checks before returning. It never prints a generated secret. Run one
subcommand at a time and confirm health before the next; each is independent
and the script exits non-zero without overwriting `.env` if a step's health
check fails.

The two test accounts (`witness-dev-tester`, `witness-dev-unknown`) are only in
the development stack. An older installation may still have them: delete them at
Keycloak, or it cannot be [enrolled](IDENTITY_PROVIDER_RECOVERY.md#setting-it-up).

**Not covered by the script** — needs a human with Cloudflare account access:
the tunnel credentials (`deployments/cloud-managed/cloudflared/credentials.json`).
Rotating those means issuing new tunnel credentials from the Cloudflare
dashboard or `cloudflared tunnel token`, which can take the tunnel briefly
offline if sequenced wrong — do it deliberately, not as part of a routine
rotation pass.

Real human accounts (anyone onboarded per the section above) hold their own
password with the identity provider and are unaffected by any of this.

## Backup

Pre-cutover backup, export and rollback controls are documented in
[Phase 3C backup and rollback controls](PHASE3C_BACKUP_AND_ROLLBACK.md).

```bash
make pilot-backup                    # writes to ~/witness-backups by default
BACKUP_DIR=/path scripts/pilot/backup.sh /path
```

`scripts/pilot/backup.sh` first sends copies of [stored files](STORED_FILE_RECOVERY.md) that are not
in the database, and reads some of the files again to see that they are still what was stored.
Then it backs up both databases through their container,
because Postgres has no published port. Each backup is only ever written
encrypted, with a SHA-256 checksum beside it, and is then sent to a store off this
host ([how, and what to do when it fails](BACKUP_LIFECYCLE.md)). It fails without
`WITNESS_BACKUP_CERTIFICATE` and `WITNESS_BACKUP_STORE_…`. Old copies are deleted
only once somebody outside production has verified the one in the store.

Keep any older `witness-*.dump` or `keycloak-*.dump` until
`scripts/ops/confirm-backups.sh` succeeds for the new ones, and delete it then: it
holds everybody's words or credentials, unencrypted, and can no longer be restored
with these scripts. `backup-status.sh` reports it.

Under ADR-0011 the graph and search projections
are rebuildable from the event log; copying them costs storage and buys nothing.

That reasoning does **not** extend to evidence attachments (audio, document
and image bytes): they live in R2/S3-compatible object storage, not
Postgres, and are original source content — not a rebuildable projection.
The Postgres dump carries each attachment's key and SHA-256 checksum, which
lets a restore _verify_ the object storage side still holds the right
bytes; it does not itself contain those bytes. Restoring the dump onto a
fresh instance without also having the original bucket available leaves them
missing, and Witness shows them so, until they were
[brought back](STORED_FILE_RECOVERY.md#bringing-files-back) from their copies.

R2 redundancy does not protect against deletion or overwrite by a compromised credential or
operator. R2 does not implement S3 bucket versioning or S3 Object Lock; see
[Cloudflare's compatibility reference](https://developers.cloudflare.com/r2/api/s3/api/). Do not use
those features as an onboarding prerequisite that an operator cannot execute. Before accepting real
institutional evidence, verify an independent recoverable object copy, its retention and
restricted/encrypted access, and a non-production restore with checksum verification. R2 bucket
locks are a separate retention control and must be reviewed against governance/deletion
requirements; they are not a substitute for a tested backup. Current proof is required in the
[production acceptance gates](../release/PRODUCTION_ACCEPTANCE_2026-10-05.md).

**Schedule it daily**, registered as a standing job on the pilot host's own
crontab. Call the script directly rather than through `make` — a minimal
pilot host has no `make` binary, and cron's own environment is too sparse to
find one on `$PATH` even where it is installed:

```cron
0 3 * * * cd /path/to/witness && /usr/bin/env bash scripts/pilot/backup.sh >>
~/witness-backups/backup.log 2>&1
```

Encrypting it and sending it off the node are part of that script. How long each
copy is kept is [proposed](BACKUP_LIFECYCLE.md), and no store is provisioned yet.

## Backup status

```bash
make pilot-backup-status             # or: scripts/ops/backup-status.sh <dir> [max-age-hours]
```

Reports every backup's age, size and checksum validity, and an overall
`STATUS: OK|STALE|DEGRADED|NONE` — `STALE` if the newest one is older than 25
hours (a daily cadence plus an hour of grace), `DEGRADED` if any checksum
fails to verify. Exit code mirrors status (0 ok, 1 stale/degraded, 2 none
found) so it can be scripted into a health check or alert without parsing
prose.

## Operations status

```bash
make pilot-status                    # or: WITNESS_PILOT_API_URL=... scripts/ops/status.sh
```

One view, aggregating what already exists rather than tracking anything new:
the last automated deploy (`scripts/pilot/deploy.sh`'s history log) and the
currently-checked-out commit, `/ready`'s component health, `docker compose
ps`, a count of failed transcription/summary jobs, and backup status. Reach
for this first when checking whether the pilot is healthy — everything below
in this document is what to do once it says something isn't.

## Restore

```bash
WITNESS_COMPOSE=1 scripts/ops/restore.sh <witness-….dump.cms> <private-key.pem>
```

The script verifies the checksum and then **refuses** to restore over a database
that already holds Witness tables unless `WITNESS_RESTORE_CONFIRM` names that
database exactly. Restoring over a live instance destroys institutional memory
people consented to have kept; the guard against it should not be a habit of
care.

A restored database brings back access, consent and content that were taken away
since, so the API refuses to start on it until it is recovered. Follow
[Database release gates](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration).
It needs the security archive, so set that up and enrol the database before the
first release. An untested backup is a hypothesis — run a restore drill into a
scratch database quarterly.

## Retention

An administrator sets how many months a program keeps closed sessions and records, on its Manage
page. What is older is listed there. Nothing is deleted when the period ends: an administrator deletes
each item, or puts it on hold with a reason, for example while it is under appeal. A program with no
period lists nothing, so set one that meets your statutory obligations.

A personal workspace is not covered by this. Its owner deletes what they choose, when they choose, and
a period they set in My profile only reminds them. What follows applies to those deletions too.

Deleting a session cannot be undone. It removes everything in it, its files, and knowledge drawn only
from it. Knowledge that other sessions also support is hidden, and goes to the review queue until a
reviewer confirms it on the evidence that is left. Who did what and when stays in the audit history,
without what it said. An administrator confirms exactly what they were shown: if anything has changed
since, nothing is deleted and they look again.

The database is cleared first, in one step. Files are removed only after that, and the graph follows
when its worker next runs; erased knowledge is not shown in the meantime. If a file cannot be removed,
Witness tries again, less and less often up to every six hours, and never gives up. The Manage page
lists what is still being removed, and `erasure.completed` appears in the audit history once every file
has been checked to be gone. To see all that is unfinished:

```sql
SELECT id, confirmed_at, attempts, next_attempt_at FROM erasure WHERE completed_at IS NULL;
```

A growing `attempts` means storage is refusing. The API's log says what kind of failure it was, by
erasure id.

**Turn object versioning and object lock off for the uploads bucket**, or make old versions expire.
With either on, storage says a deleted file is gone while keeping an earlier version of it.

These are not reached:

- **Backups.** A backup made earlier still holds the item. After a restore,
  [recovering the database](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration) deletes it
  again before anybody can sign in.
- Copies people have already downloaded.
- The titles of uploads removed before Witness recorded which session an upload was in. The preview
  says how many there are in the program.
- What people wrote elsewhere in their own words, even if it repeats something from the session.

## Data portability (tenant export)

**A full database backup is never an institution's data export. Do not present or distribute one as
such.** It also holds the personal workspaces of the people in that deployment, which belong to them
and not to the institution
([ADR-0036](../../architecture/decisions/ADR-0036-personal-workspaces.md)).

Each person can download their own data from My profile. That copy contains no institution's content.
An organisation's administrator can download the organisation's data from its Overview page, and an
administrator of one workspace can download that workspace from its Manage page. Each download is
recorded in the audit history. The copy leaves out:

- workspaces the administrator has been barred from, which it counts;
- words from participants who have withdrawn, or whose consent does not now cover internal use, and
  anything drawn from them;
- knowledge a community has restricted, or that is marked confidential or restricted, with the
  evidence behind it. An administrator's role overrides neither this nor participant consent;
- personal workspaces;
- items since deleted. Their history is included, and says what was deleted, when and by whom.

The file is not encrypted and holds names and email addresses. Hand it over accordingly.

Backups remain for recovery, by the operator of the deployment. On 2026-08-13 a pilot dump was
restored into an isolated instance sharing nothing with its source, and that instance returned the
restored organisation and program data.

## Rollback

An application-only rollback is allowed only after proving the previous images
work with the upgraded schema **and candidate writes** in isolation. Additive DDL
does not establish application compatibility. The October 2026 candidate permits
null storage quotas and introduces durable reservations; the deployed required-quota
Prisma client rejects a null quota with P2032 and bypasses the reservation protocol.
The exact legacy pair is classified **DATABASE RESTORE REQUIRED**. Do not approve
that image pair for automatic image-only rollback. An isolated restore drill has
recovered its 33-migration schema, real OIDC and workspace/object usability; this
does not authorise replacing the live database or discarding subsequent writes.

The deploy workflow requires `WITNESS_APPROVED_ROLLBACK_RELEASE_SHA` to match the
approved candidate and `WITNESS_APPROVED_ROLLBACK_API_IMAGE` /
`WITNESS_APPROVED_ROLLBACK_WEB_IMAGE` to match the exact rehearsed recovery image IDs.
Set these only after a successful compatibility rehearsal with candidate writes.
For a separately published compatible recovery artifact, also approve its SHA,
publication run and immutable registry references using
`WITNESS_APPROVED_ROLLBACK_SHA`, `WITNESS_APPROVED_ROLLBACK_ARTIFACT_RUN_ID`,
`WITNESS_APPROVED_ROLLBACK_API_REF` and `WITNESS_APPROVED_ROLLBACK_WEB_REF`.
The workflow downloads that manifest, verifies trusted successful publication,
identical schema/migration inventory and public build inputs, pulls exact digests
and verifies packaged identity. It records both the actual pre-deploy running
images and the separately approved recovery pair. Missing/stale approval prevents
backup, migration and recreation. The release hold remains active while recovery
is unproven. This is recovery to a compatible validated artifact, not a claim that
the legacy deployed application is compatible.

For a proven compatible pair, application-only rollback preserves the database:

```bash
docker compose … up -d --no-deps --no-build api web
# Use the recorded override containing approved immutable recovery image IDs.
# Restore WITNESS_BUILD_ID/WITNESS_VERSION to that recovery artifact's identity.
```

If compatibility fails, prepare a compatible recovery artifact or obtain explicit
approval for a checkpoint restore. A checkpoint restore requires a maintenance
window, all writers fenced (including workers), verified DB and independent object
backups, exact previous images/configuration, a retained post-failure DB/object
snapshot, a rehearsed recovery duration and an agreed treatment of writes after the
checkpoint. Restore into an isolated fresh database first; destructive replacement
of production requires separate approval. The DB restore alone cannot recover
deleted/overwritten attachments. Do not run candidate migrations on the restored
old schema before starting the old images. Verify the old ledger, identities,
authentication and an authenticated data read before reopening writes. No such
production recovery is currently authorised; see the
[release reconciliation](../release/PRODUCTION_RECONCILIATION_2026-10-06.md).

## Logs

Outside the development profile the API writes one JSON object per line to
stdout, carrying `timestamp`, `level`, `message`, `context`, `service`,
`version`, `buildId` and `profile`. Read them with the platform's own log
collection — `docker compose logs -f api` during the pilot.

Refused requests are logged at `warn` with the principal, the action and the
reason. Request bodies, session tokens and connection strings are never logged;
the live security smoke test asserts this against the running instance.

## Health

- `GET /health` — liveness. Does no I/O, so a database blip cannot cause a
  restart loop across every replica.
- `GET /ready` — readiness. Checks PostgreSQL and the identity provider, and
  names the capabilities this build does _not_ implement.

Neither exposes a secret. Alert on `/ready` reporting `down`, not on `/health`.

## Incident basics

1. **Is it up?** `curl -fsS https://$WITNESS_API_HOST/ready`. A `down`
   PostgreSQL component with a healthy process means the database, not the app.
2. **Is it authentication?** Sign-in failures with a healthy API usually mean
   Keycloak, its database, or a redirect URI that no longer matches the client.
   `/ready` reports the identity provider as a component for exactly this reason.
3. **Is it a bad release?** Fence writes and use the rehearsed release-specific
   recovery plan. Do not downgrade incompatible images against a migrated database.
4. **Is it data?** Stop writes before restoring. A restore during live use loses
   whatever was written after the dump.

Anything involving personal data, consent or a suspected disclosure follows
[`INCIDENT_RESPONSE.md`](INCIDENT_RESPONSE.md), which is a governance procedure
rather than a technical one.

## Verification you can run against the deployment

```bash
node scripts/pilot/browser-walkthrough.mjs    # the whole workflow, in a browser
node scripts/pilot/accessibility-audit.mjs    # axe plus a keyboard walk
node scripts/pilot/security-smoke.mjs         # auth, authz, privacy, transport
```

Each needs `WITNESS_PILOT_WEB_URL`, `WITNESS_PILOT_API_URL`,
`WITNESS_PILOT_USERNAME` / `WITNESS_PILOT_PASSWORD` and a Chromium path. They
write to the environment they run against — point them at the pilot, never at
an instance holding real deliberation you cannot afford to add test rows to.

## Cloudflare topology

An alternative to the direct topology above, for a host with no public IP and
no open ports. Cloudflare terminates TLS and a Cloudflare Tunnel connector
dials out from the pilot node, so nothing dials in.

```bash
docker compose -f deployments/cloud-managed/docker-compose.pilot.yml \
  --profile cloudflare up -d --build
```

The `proxy` (Caddy) service is not started in this profile and must not be:
it exists to obtain certificates over ACME, and an ACME challenge cannot reach
a host with no inbound ports. `--profile direct` is the other way round.

**Three public hostnames, and only three.** The web application, the API and
Keycloak each get an ingress rule in
[`cloudflared/config.yml`](../../deployments/cloud-managed/cloudflared/config.yml).
PostgreSQL gets none, so it has no public hostname at all — and the catch-all
rule at the bottom refuses anything not explicitly named, so a DNS record
pointed at the tunnel without a matching rule reaches nothing.

**Serving Witness under a path.** When the application lives at
`/witness` on a domain whose `/` belongs to another site, three things follow
and all three are required:

- the frontend is _built_ with `NEXT_PUBLIC_WITNESS_BASE_PATH=/witness`, because
  every asset URL and route carries the prefix and that is decided at build time;
- the API is given `WITNESS_WEB_BASE_URL` including the path, or the OIDC
  callback sends signed-in browsers to the other site's root;
- `WITNESS_WEB_ORIGIN` stays the bare origin. An `Origin` header never has a
  path, so the CORS policy and Keycloak's web origin are unchanged by any of this.

**The path route.** A Cloudflare Worker
([`cloudflare-worker/`](../../deployments/cloud-managed/cloudflare-worker/))
is bound to `pacificdigitalconsultancy.org/witness` and `/witness/*` and
forwards to the tunnel's web hostname. Worker routes are path-scoped: `/` and
every other path on the zone continue to reach the existing origin untouched.
The Worker rewrites nothing, because the application is already built to expect
the prefix.

**Backups are unchanged.** The tunnel carries no database traffic; run
`scripts/ops/backup.sh` on the host as before.
