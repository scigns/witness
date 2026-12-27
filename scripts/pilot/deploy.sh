#!/usr/bin/env bash
set -euo pipefail

# Deploys the current checkout to the pilot host: pull approved artifacts -> back up -> rehearse
# restoring that backup -> stop the API -> migrate -> check -> recreate -> health check -> smoke test ->
# back up again and rehearse that one, with an automatic rollback of the running
# containers if the health check fails after recreation. Database migrations
# are never reversed automatically. Release approval requires a rehearsal of
# previous-image compatibility with both the upgraded schema and candidate writes.
#
# Run identically by a human operator on the pilot host or by
# .github/workflows/deploy.yml on the self-hosted runner registered there
# (docs/operations/PILOT_OPERATIONS.md) — this script is the one place the
# steps are defined, per docs/engineering/CI_CD.md's "no logic in YAML" rule.
#
# Required environment: the repo-root .env (see
# deployments/cloud-managed/.env.example) plus WITNESS_PILOT_API_URL and
# WITNESS_PILOT_WEB_URL pointing at the public hostnames.

cd "$(git rev-parse --show-toplevel)"

COMPOSE_FILE="deployments/cloud-managed/docker-compose.pilot.yml"
ENV_FILE="${WITNESS_ENV_FILE:-.env}"
COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")
API_URL="${WITNESS_PILOT_API_URL:?WITNESS_PILOT_API_URL must be set}"
WEB_URL="${WITNESS_PILOT_WEB_URL:?WITNESS_PILOT_WEB_URL must be set}"
HEALTH_TIMEOUT_SECONDS="${WITNESS_DEPLOY_HEALTH_TIMEOUT_SECONDS:-90}"
HISTORY_FILE="deployments/cloud-managed/.deploy-history.log"
COMMIT="$(git rev-parse HEAD)"
VERSION="$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')"

# Fail closed before any host mutation. The release manager records the exact
# reviewed SHA in the existing pilot environment after acceptance gates pass.
if [[ "${WITNESS_APPROVED_RELEASE_SHA:-}" != "$COMMIT" ]]; then
  echo "Release approval is missing or does not match checkout SHA $COMMIT" >&2
  exit 1
fi
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Deployment requires a clean tracked checkout" >&2
  exit 1
fi

RELEASE_MANIFEST="${WITNESS_RELEASE_MANIFEST:?WITNESS_RELEASE_MANIFEST must name approved release evidence}"
CANDIDATE_REFS="$(python3 scripts/release/artifacts.py validate "$RELEASE_MANIFEST")"
CANDIDATE_API_IMAGE="$(printf '%s\n' "$CANDIDATE_REFS" | sed -n '1p')"
CANDIDATE_WEB_IMAGE="$(printf '%s\n' "$CANDIDATE_REFS" | sed -n '2p')"
export WITNESS_API_IMAGE="$CANDIDATE_API_IMAGE"
export WITNESS_WEB_IMAGE="$CANDIDATE_WEB_IMAGE"

export WITNESS_VERSION="$VERSION"
export WITNESS_BUILD_ID="$COMMIT"

identity_database() {
  local name
  name="$(awk -F= '$1 == "KEYCLOAK_DB" { value = $2 } END { print value }' "$ENV_FILE")"
  printf '%s' "${name:-keycloak}"
}
log() { echo "[deploy] $*"; }
record() { echo "$(date -u +%FT%TZ) commit=${COMMIT} result=$1" >>"$HISTORY_FILE"; }

capture_running_image() {
  local service="$1" container image
  container="$("${COMPOSE[@]}" ps -q "$service")"
  [[ -n "$container" && "$container" != *$'\n'* ]] || { log "expected one running $service container" >&2; return 1; }
  image="$(docker inspect --format '{{.Image}}' "$container")"
  [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]] || { log "invalid running image for $service" >&2; return 1; }
  docker image inspect "$image" >/dev/null
  printf '%s' "$image"
}

write_image_override() {
  printf 'services:\n  api:\n    image: "%s"\n  web:\n    image: "%s"\n' "$1" "$2" > "$IMAGE_OVERRIDE"
}

wait_for_health() {
  local expected_build="$1"
  local deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
  while [ "$SECONDS" -lt "$deadline" ]; do
    local status
    status="$(curl -fsS --max-time 5 "${API_URL}/ready" | python3 -c 'import json,sys; r=json.load(sys.stdin); print(r.get("status","error") if r.get("buildId") == sys.argv[1] else "wrong_build")' "$expected_build" 2>/dev/null || echo error)"
    if [ "$status" = "ok" ]; then
      return 0
    fi
    sleep 3
  done
  return 1
}

# One command in the image of the API that IMAGE_OVERRIDE names now.
in_api() { "${RELEASE_COMPOSE[@]}" run --rm -T --no-deps --pull never "$@"; }

# shellcheck disable=SC2016 # Expanded inside the containers only.
drop_rehearsal() {
  "${COMPOSE[@]}" exec -T postgres sh -c \
    'dropdb --if-exists --force -U "$POSTGRES_USER" "$1"' sh "$REHEARSAL_DB" </dev/null
}

# What the security archive does not know of yet: `database`, `identity`, both, or
# nothing. An installation that has the archive already, and is from before its
# identity provider was enrolled as well, lacks only the second.
not_enrolled() {
  # shellcheck disable=SC2016
  "${COMPOSE[@]}" exec -T postgres sh -c \
    'psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT to_regclass('public.security_journal_state') IS NOT NULL AS journal,
  to_regclass('public.identity_provider_state') IS NOT NULL AS provider \gset
\if :journal
  SELECT 'database' FROM security_journal_state WHERE environment IS NULL OR segment = 0;
\else
  \echo database
\endif
\if :provider
  SELECT 'identity' FROM identity_provider_state WHERE binding IS NULL OR NOT settled;
\else
  \echo identity
\endif
SQL
}

# In the container, before it does something to an installation for the first time.
# shellcheck disable=SC2016 # Expanded inside the containers only.
IS_THAT_ONE='[ "$WITNESS_ENVIRONMENT_ID" = "$1" ] || { echo "This is not the environment $1" >&2; exit 1; }
'
# A command for Keycloak's own database, in the same server, with the rights that
# its enrolment needs. `ask_identity <script> [argument…]`
ask_identity() {
  local what="$1"
  shift
  # shellcheck disable=SC2016 # Expanded inside the container only.
  in_api api sh -euc '
    WITNESS_IDENTITY_ADMIN_DATABASE_URL="$(node -e "const u = new URL(process.env.DATABASE_URL); u.pathname = process.argv[1]; u.search = \"\"; console.log(u.href)" "$1")"
    export WITNESS_IDENTITY_ADMIN_DATABASE_URL
    shift
    '"$what" sh "$(identity_database)" "$@" </dev/null
}

# shellcheck disable=SC2016
make_rehearsal() {
  drop_rehearsal && "${COMPOSE[@]}" exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" "$1"' sh \
    "$REHEARSAL_DB" </dev/null
}

# Proves, on a copy, that the backup just taken can be migrated and recovered by
# this release, and that the image to fall back to can serve what the
# migrations leave (docs/operations/DATABASE_RELEASE_GATES.md). The database in
# use is not touched, and the copy is dropped whatever happens.
# shellcheck disable=SC2016 # Expanded inside the container only.
ON_COPY='
  DATABASE_URL="$(node -e "const u = new URL(process.env.DATABASE_URL); u.pathname = process.argv[1]; console.log(u.href)" "$1")"
  export DATABASE_URL
'
# shellcheck disable=SC2016
recover_copy() {
  in_api api sh -euc "$ON_COPY"'
    node node_modules/prisma/build/index.js migrate deploy
    node dist/operations/rehearse-recovery.js
  ' sh "$REHEARSAL_DB" </dev/null
}

rehearse_restoration() {
  recover_copy || return 1
  write_image_override "$RECOVERY_API_IMAGE" "$RECOVERY_WEB_IMAGE"
  if ! in_api api sh -euc "$ON_COPY"'node dist/operations/check-database.js --migrations' \
    sh "$REHEARSAL_DB" </dev/null; then
    log "the recovery image cannot serve the migrated database; approve a recovery manifest with the same migrations" >&2
    return 1
  fi
  write_image_override "$CANDIDATE_API_ID" "$CANDIDATE_WEB_ID"
  drop_rehearsal
}

# The database as this release left it, backed up, and that very backup restored
# and recovered on a copy. The one from before the migration stays as well.
backup_after_migration() {
  local to="$EVIDENCE_DIR/migrated"
  REHEARSING=1
  make_rehearsal || return 1
  WITNESS_BACKUP_ALSO_INTO="$REHEARSAL_DB" WITNESS_BACKUP_WITHOUT_FILES=1 bash scripts/pilot/backup.sh "$to" || return 1
  bash scripts/ops/backup-status.sh "$to" 1 || return 1
  recover_copy || return 1
  drop_rehearsal || return 1
  REHEARSING=""
  echo "migrated_restoration=rehearsed" >>"$EVIDENCE_DIR/manifest.txt"
}

# shellcheck disable=SC2016 # Expanded inside the containers only.
enrol() {
  local last='last() { node -p "JSON.parse(require(\"fs\").readFileSync(\"$1\")).lastActivity"; }'
  if [[ "$NOT_ENROLLED" == *database* ]]; then
    in_api api sh -euc "$IS_THAT_ONE$last"'
      node dist/operations/enrol-database.js --describe >/tmp/enrolment.json
      node dist/operations/enrol-database.js --in-use "$(last /tmp/enrolment.json)"
    ' sh "$WITNESS_FIRST_ENROLMENT" </dev/null || return 1
  fi
  [[ "$NOT_ENROLLED" == *identity* ]] || return 0
  if [[ "$NOT_ENROLLED" == *database* ]]; then
    # The one from before the migration is from before anything could be on record.
    WITNESS_BACKUP_CONFIRM_LATER=1 WITNESS_BACKUP_WITHOUT_FILES=1 \
      bash scripts/pilot/backup.sh "$EVIDENCE_DIR/held" || return 1
  fi
  ask_identity "$IS_THAT_ONE$last"'
    node dist/operations/enrol-identity.js --describe >/tmp/identity.json
    node dist/operations/enrol-identity.js --in-use "$(last /tmp/identity.json)"
  ' "$WITNESS_FIRST_ENROLMENT"
}

rollback() {
  log "health check failed — restoring the rehearsed compatible API/web artifacts"
  write_image_override "$RECOVERY_API_IMAGE" "$RECOVERY_WEB_IMAGE"
  export WITNESS_BUILD_ID="$RECOVERY_BUILD"
  export WITNESS_VERSION="$RECOVERY_VERSION"
  if ! "${RELEASE_COMPOSE[@]}" up -d --no-deps --no-build --force-recreate api web; then
    log "ROLLBACK RECREATION FAILED. Human recovery required."
    record "rollback_failed"
    exit 1
  fi
  if wait_for_health "$RECOVERY_BUILD"; then
    log "rollback succeeded — service recovered on the approved recovery artifacts. The failed deploy was NOT applied. Investigate before retrying."
    record "rolled_back"
  else
    log "ROLLBACK ALSO FAILED HEALTH CHECK. Manual intervention required — see docs/operations/PILOT_OPERATIONS.md."
    record "rollback_failed"
  fi
  exit 1
}

log "capturing current healthy build identity"
PREVIOUS_IDENTITY="$(curl -fsS --max-time 10 "${API_URL}/ready")"
PREVIOUS_BUILD="$(printf '%s' "$PREVIOUS_IDENTITY" | python3 -c 'import json,sys; r=json.load(sys.stdin); assert r["status"] == "ok"; print(r["buildId"])')"
PREVIOUS_VERSION="$(printf '%s' "$PREVIOUS_IDENTITY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
[[ "$PREVIOUS_BUILD" =~ ^[0-9a-f]{40}$ ]] || { log "previous deployed SHA is invalid; rollback cannot be verified"; exit 1; }

log "capturing exact running rollback images"
PREVIOUS_API_IMAGE="$(capture_running_image api)"
PREVIOUS_WEB_IMAGE="$(capture_running_image web)"
RECOVERY_BUILD="$PREVIOUS_BUILD"
RECOVERY_VERSION="$PREVIOUS_VERSION"
RECOVERY_API_IMAGE="$PREVIOUS_API_IMAGE"
RECOVERY_WEB_IMAGE="$PREVIOUS_WEB_IMAGE"
# The running legacy images may require database restore. A separately
# published compatible artifact is allowed only with its own provenance,
# exact digest approvals, identical data model and candidate-specific drill.
if [[ -n "${WITNESS_ROLLBACK_MANIFEST:-}" ]]; then
  RECOVERY_REFS="$(python3 scripts/release/artifacts.py validate-recovery "$WITNESS_ROLLBACK_MANIFEST")"
  RECOVERY_API_REF="$(printf '%s\n' "$RECOVERY_REFS" | sed -n '1p')"
  RECOVERY_WEB_REF="$(printf '%s\n' "$RECOVERY_REFS" | sed -n '2p')"
  docker pull --platform linux/amd64 "$RECOVERY_API_REF"
  docker pull --platform linux/amd64 "$RECOVERY_WEB_REF"
  RECOVERY_IDS="$(python3 scripts/release/artifacts.py inspect-recovery "$WITNESS_ROLLBACK_MANIFEST")"
  RECOVERY_API_IMAGE="$(printf '%s\n' "$RECOVERY_IDS" | sed -n '1p')"
  RECOVERY_WEB_IMAGE="$(printf '%s\n' "$RECOVERY_IDS" | sed -n '2p')"
  RECOVERY_BUILD="$WITNESS_APPROVED_ROLLBACK_SHA"
  RECOVERY_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$WITNESS_ROLLBACK_MANIFEST")"
fi
# A healthy previous image is not necessarily compatible with the upgraded
# schema or new writes. Approval is specific to this candidate/image pair and
# must follow a successful rollback rehearsal; never infer it from /ready.
if [[ "${WITNESS_APPROVED_ROLLBACK_RELEASE_SHA:-}" != "$COMMIT" || \
      "${WITNESS_APPROVED_ROLLBACK_API_IMAGE:-}" != "$RECOVERY_API_IMAGE" || \
      "${WITNESS_APPROVED_ROLLBACK_WEB_IMAGE:-}" != "$RECOVERY_WEB_IMAGE" ]]; then
  log "rollback compatibility approval missing for candidate and running images; refusing pull/migration/deployment" >&2
  exit 1
fi
EVIDENCE_DIR="${WITNESS_DEPLOY_EVIDENCE_DIR:-$HOME/witness-backups/releases/$COMMIT}"
mkdir -p "$EVIDENCE_DIR"
chmod 700 "$EVIDENCE_DIR"
umask 077
IMAGE_OVERRIDE="$(mktemp)"
REHEARSAL_DB="witness_rehearsal"
REHEARSING=""
HOLDING=""
clean_up() {
  # Nothing was migrated, so nobody has to wait any longer. It uses the image override.
  if [[ -n "$HOLDING" ]]; then
    write_image_override "$CANDIDATE_API_ID" "$CANDIDATE_WEB_ID"
    ask_identity 'node dist/operations/hold-identity.js --abandon' ||
      log "KEYCLOAK STILL REFUSES EVERY CHANGE. Nobody can register or choose a password. See docs/operations/IDENTITY_PROVIDER_RECOVERY.md, \"The hold\"" >&2
  fi
  rm -f -- "$IMAGE_OVERRIDE"
  if [[ -n "$REHEARSING" ]] && ! drop_rehearsal; then
    log "database $REHEARSAL_DB is a full copy of the system of record; drop it by hand" >&2
  fi
}
trap clean_up EXIT
RELEASE_COMPOSE=("${COMPOSE[@]}" -f "$IMAGE_OVERRIDE")
log "pulling approved immutable API and web artifacts (never build locally)"
docker pull --platform linux/amd64 "$CANDIDATE_API_IMAGE"
docker pull --platform linux/amd64 "$CANDIDATE_WEB_IMAGE"
CANDIDATE_IDS="$(python3 scripts/release/artifacts.py inspect "$RELEASE_MANIFEST")"
CANDIDATE_API_ID="$(printf '%s\n' "$CANDIDATE_IDS" | sed -n '1p')"
CANDIDATE_WEB_ID="$(printf '%s\n' "$CANDIDATE_IDS" | sed -n '2p')"
write_image_override "$CANDIDATE_API_ID" "$CANDIDATE_WEB_ID"
cp "$RELEASE_MANIFEST" "$EVIDENCE_DIR/release-manifest.json"
if [[ -n "${WITNESS_ROLLBACK_MANIFEST:-}" ]]; then
  cp "$WITNESS_ROLLBACK_MANIFEST" "$EVIDENCE_DIR/recovery-manifest.json"
fi
printf 'recovery_sha=%s\nrecovery_api_image=%s\nrecovery_web_image=%s\n' \
  "$RECOVERY_BUILD" "$RECOVERY_API_IMAGE" "$RECOVERY_WEB_IMAGE" > "$EVIDENCE_DIR/recovery.txt"
sha256sum "$EVIDENCE_DIR/release-manifest.json" > "$EVIDENCE_DIR/release-manifest.sha256"
"${COMPOSE[@]}" config --format json | python3 scripts/release/artifacts.py deployment-config "$RELEASE_MANIFEST"
printf 'candidate_sha=%s\nprevious_sha=%s\nprevious_version=%s\nprevious_api_image=%s\nprevious_web_image=%s\ncandidate_api_image=%s\ncandidate_web_image=%s\napi_registry_ref=%s\nweb_registry_ref=%s\n' \
  "$COMMIT" "$PREVIOUS_BUILD" "$PREVIOUS_VERSION" "$PREVIOUS_API_IMAGE" "$PREVIOUS_WEB_IMAGE" "$CANDIDATE_API_ID" "$CANDIDATE_WEB_ID" "$CANDIDATE_API_IMAGE" "$CANDIDATE_WEB_IMAGE" > "$EVIDENCE_DIR/manifest.txt"

# Preserve rollback preflight evidence without storing environment secrets.
"${COMPOSE[@]}" config --format json | python3 -c 'import json,sys; c=json.load(sys.stdin); [(s.update(environment={k:"[REDACTED]" for k in s.get("environment",{})})) for s in c.get("services",{}).values()]; json.dump(c,sys.stdout,indent=2)' > "$EVIDENCE_DIR/compose.redacted.json"
# shellcheck disable=SC2016 # Expand database identity inside the container only.
"${COMPOSE[@]}" exec -T postgres sh -c 'psql -X -A -t -F "|" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT migration_name,checksum,finished_at,rolled_back_at FROM _prisma_migrations ORDER BY migration_name"' > "$EVIDENCE_DIR/migrations.before.txt"
cp services/api-gateway/prisma/schema.prisma "$EVIDENCE_DIR/candidate-schema.prisma"
find services/api-gateway/prisma/migrations -name migration.sql -exec sha256sum {} + > "$EVIDENCE_DIR/candidate-migrations.sha256"

NOT_ENROLLED="$(not_enrolled)"
if [[ -n "$NOT_ENROLLED" && -z "${WITNESS_FIRST_ENROLMENT:-}" ]]; then
  log "the security archive does not know of this installation's ${NOT_ENROLLED//$'\n'/ and }. Set WITNESS_FIRST_ENROLMENT to the name of this environment (docs/operations/DATABASE_RELEASE_GATES.md). Nothing in production has changed." >&2
  record "not_enrolled"
  exit 1
fi

# Until its enrolment nobody hears of what changes at the identity provider. So from
# before the backup that an upgrade depends on, nothing changes there, until backups
# from after the enrolment were verified. People go on signing in meanwhile.
if [[ "$NOT_ENROLLED" == *identity* ]]; then
  log "holding the identity provider as it is: until this release is verified nobody can register, or change a password, an address or a second factor"
  HOLDING=1
  if ! ask_identity "$IS_THAT_ONE"'node dist/operations/hold-identity.js' "$WITNESS_FIRST_ENROLMENT"; then
    log "the identity provider could not be held; refusing to migrate. Nothing in production has changed." >&2
    record "hold_failed"
    exit 1
  fi
fi

log "taking immediate Witness and identity database backups, encrypted, and sending them off this host"
# Nobody here can decrypt a backup. So the same dump goes into the copy that the
# rehearsal uses, while it is being encrypted.
REHEARSING=1
export WITNESS_BACKUP_IMAGE="$CANDIDATE_API_ID"
if ! { make_rehearsal && WITNESS_BACKUP_ALSO_INTO="$REHEARSAL_DB" WITNESS_BACKUP_WITHOUT_FILES=1 bash scripts/pilot/backup.sh "$EVIDENCE_DIR" &&
  bash scripts/ops/backup-status.sh "$EVIDENCE_DIR" 1; }; then
  log "the backup failed; refusing to migrate. Nothing in production has changed." >&2
  record "backup_failed"
  exit 1
fi
# Object recovery is a release gate required before WITNESS_APPROVED_RELEASE_SHA
# is recorded. These dumps do not protect R2.

log "rehearsing the restoration of this backup"
if ! rehearse_restoration; then
  log "the rehearsal failed; refusing to migrate. Nothing in production has changed." >&2
  record "rehearsal_failed"
  exit 1
fi
REHEARSING=""
echo "restoration=rehearsed" >>"$EVIDENCE_DIR/manifest.txt"

# From here no API may write until one that matches the database serves it.
log "stopping the API"
"${RELEASE_COMPOSE[@]}" stop api

log "applying database migrations (forward-only)"
# Whatever comes of it, the hold stays: see "The hold" in IDENTITY_PROVIDER_RECOVERY.md.
HOLDING=""
if ! in_api api node node_modules/prisma/build/index.js migrate deploy; then
  log "the migration failed. The API stays stopped: do not start the previous one. See docs/operations/DATABASE_RELEASE_GATES.md" >&2
  record "migration_failed"
  exit 1
fi
# Only the first release with a security archive, or the first that enrols the
# identity provider as well, and only when this environment is named for it. This
# script saw the API answer on this very database moments ago, which is what says
# that it is the one in use and not a copy.
if [[ -n "$NOT_ENROLLED" ]]; then
  log "enrolling the ${NOT_ENROLLED//$'\n'/ and } with the security archive as ${WITNESS_FIRST_ENROLMENT}"
  if ! enrol; then
    log "enrolment failed. The API stays stopped, and the identity provider held. See docs/operations/DATABASE_RELEASE_GATES.md" >&2
    record "enrolment_failed"
    exit 1
  fi
  # Before anybody is served: what was taken before is no longer enough for what
  # was enrolled only now.
  log "taking the first backup that can be recovered after this"
  # The API is stopped, so nothing else tells the archive about it.
  if ! { WITNESS_BACKUP_CONFIRM_LATER=1 backup_after_migration &&
    in_api api node dist/operations/ship-journal.js </dev/null; }; then
    log "that backup failed. The API stays stopped. See docs/operations/BACKUP_LIFECYCLE.md" >&2
    record "backup_failed"
    exit 1
  fi
fi
if ! in_api api node dist/operations/check-database.js; then
  log "the database may not be served as it is. The API stays stopped. See docs/operations/DATABASE_RELEASE_GATES.md" >&2
  record "database_refused"
  exit 1
fi

log "recreating api and web containers from the recorded image IDs"
write_image_override "$CANDIDATE_API_ID" "$CANDIDATE_WEB_ID"
"${RELEASE_COMPOSE[@]}" up -d --no-deps --no-build --force-recreate api web || rollback

log "waiting for health (up to ${HEALTH_TIMEOUT_SECONDS}s)"
wait_for_health "$COMMIT" || rollback

log "running smoke checks against ${API_URL} and ${WEB_URL}"
curl -fsS --max-time 10 "${API_URL}/ready" >/dev/null || rollback
if ! curl -fsS --max-time 10 "${WEB_URL}/api/build-identity" | python3 -c 'import json,sys; assert json.load(sys.stdin)["buildId"] == sys.argv[1]' "$COMMIT"; then
  log "web artifact identity does not match approved SHA"
  rollback
fi
curl -fsS --max-time 10 -o /dev/null -w '' "${WEB_URL}/" || rollback

if [[ -z "$NOT_ENROLLED" ]]; then
  log "backing up the migrated database, and rehearsing the restoration of that"
  if ! backup_after_migration; then
    log "THE RELEASE IS SERVED, AND ITS BACKUP FAILED. The one from before it, in $EVIDENCE_DIR, can still be recovered with this release. Find out why, and run scripts/pilot/backup.sh." >&2
    record "success_without_backup"
    exit 1
  fi
fi

log "deploy succeeded"
record "success"
log "both backups are uploaded, and verified by nobody yet. Keep $EVIDENCE_DIR and what there was before until this succeeds:"
if [[ "$NOT_ENROLLED" == *identity* ]]; then
  log "  WITNESS_COMPOSE=1 bash scripts/ops/release-identity.sh $EVIDENCE_DIR"
  log "UNTIL THEN NOBODY CAN REGISTER, or change a password, an address or a second factor at the identity provider."
else
  log "  WITNESS_COMPOSE=1 bash scripts/ops/confirm-backups.sh $EVIDENCE_DIR"
fi
