#!/usr/bin/env bash
set -euo pipefail
#
# Backs up the pilot's Witness and Keycloak Postgres databases via
# `docker compose exec`. The database has
# no published port (docker-compose.pilot.yml: "reachable only from this
# compose network") so scripts/ops/backup.sh's own DATABASE_URL-based pg_dump
# cannot reach it from the host directly — this produces the identical output
# shape (witness-<timestamp>.dump + .sha256 beside it) through the container.
# Keycloak's is separate, and only ever encrypted: scripts/ops/identity-backup.sh.
#
#   scripts/pilot/backup.sh [destination-directory]   # defaults to ~/witness-backups

cd "$(git rev-parse --show-toplevel)"

DESTINATION="${1:-$HOME/witness-backups}"
COMPOSE_FILE="deployments/cloud-managed/docker-compose.pilot.yml"
ENV_FILE="${WITNESS_ENV_FILE:-.env}"

env_get() {
  # grep returns 1 when a variable is absent; normalise that into an empty
  # value so set -e does not abort before the explicit validation below.
  awk -F= -v key="$1" '$1 == key { value = substr($0, index($0, "=") + 1) } END { print value }' "$ENV_FILE"
}

mkdir -p "${DESTINATION}"
chmod 700 "${DESTINATION}"
umask 077

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WITNESS_ARCHIVE="${DESTINATION}/witness-${STAMP}.dump"

POSTGRES_USER="$(env_get POSTGRES_USER)"
POSTGRES_DB="$(env_get POSTGRES_DB)"
POSTGRES_PASSWORD="$(env_get POSTGRES_PASSWORD)"

[[ -n "${POSTGRES_USER}" && -n "${POSTGRES_DB}" ]] || { echo "Witness database identity is incomplete" >&2; exit 1; }
[[ -n "${POSTGRES_PASSWORD}" ]] || { echo "Witness database password is incomplete" >&2; exit 1; }

cleanup() {
  rm -f -- "${WITNESS_ARCHIVE}.tmp"
}
trap cleanup EXIT

export PGPASSWORD="${POSTGRES_PASSWORD}"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" exec -T --env PGPASSWORD postgres \
  pg_dump -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" \
  --format=custom --no-owner >"${WITNESS_ARCHIVE}.tmp"

unset PGPASSWORD

# Validate the completed custom-format archive before publishing it. This
# establishes readable dump structure; only an independent restore proves recovery.
[[ -s "${WITNESS_ARCHIVE}.tmp" ]] || { echo "Backup archive is empty" >&2; exit 1; }
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" exec -T postgres \
  pg_restore --list < "${WITNESS_ARCHIVE}.tmp" > /dev/null

mv -- "${WITNESS_ARCHIVE}.tmp" "${WITNESS_ARCHIVE}"
(cd "${DESTINATION}" && sha256sum "$(basename "${WITNESS_ARCHIVE}")" >"$(basename "${WITNESS_ARCHIVE}").sha256")
chmod 600 "${WITNESS_ARCHIVE}" "${WITNESS_ARCHIVE}.sha256"

echo "Wrote ${WITNESS_ARCHIVE} ($(du -h "${WITNESS_ARCHIVE}" | cut -f1))"
echo "Checksum ${WITNESS_ARCHIVE}.sha256"

WITNESS_COMPOSE=1 bash scripts/ops/identity-backup.sh "${DESTINATION}"
