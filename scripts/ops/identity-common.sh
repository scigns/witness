#!/usr/bin/env bash
# For backup.sh, restore.sh, identity-backup.sh and identity-restore.sh: how to
# reach the two databases. With ONLY_WITNESS set, only Witness's own.
#
# With WITNESS_COMPOSE set, through the pilot's PostgreSQL container, as
# scripts/pilot/backup.sh does. Otherwise directly, with DATABASE_URL for
# Witness's own database and WITNESS_IDENTITY_ADMIN_DATABASE_URL for Keycloak's.

env_file_value() {
  awk -F= -v key="$1" '$1 == key { value = substr($0, index($0, "=") + 1) } END { print value }' \
    "${WITNESS_ENV_FILE:-.env}"
}

# One setting: from the environment, or else from the deployment's own file.
setting() {
  if [[ -n "${!1:-}" ]]; then
    printf '%s' "${!1}"
  elif [[ -n "${WITNESS_COMPOSE:-}" ]]; then
    env_file_value "$1"
  fi
}

# What psql accepts: it does not know Prisma's own options.
plain_url() { printf '%s' "${1%%\?*}"; }

if [[ -n "${WITNESS_COMPOSE:-}" ]]; then
  # shellcheck disable=SC2034 # Used by the scripts that source this.
  PG=(docker compose --env-file "${WITNESS_ENV_FILE:-.env}"
    -f deployments/cloud-managed/docker-compose.pilot.yml exec -T postgres)
  POSTGRES_ROLE="$(setting POSTGRES_USER)"
  PROVIDER_NAME="$(setting KEYCLOAK_DB)"
  PROVIDER_NAME="${PROVIDER_NAME:-keycloak}"
  WITNESS=(-U "$POSTGRES_ROLE" -d "$(setting POSTGRES_DB)")
  PROVIDER=(-U "$POSTGRES_ROLE" -d "$PROVIDER_NAME")
  # shellcheck disable=SC2034
  SERVER=(-U "$POSTGRES_ROLE" -d postgres)
else
  # shellcheck disable=SC2034
  PG=()
  WITNESS=(-d "$(plain_url "${DATABASE_URL:?must be set}")")
  if [[ -z "${ONLY_WITNESS:-}" ]]; then
    PROVIDER_URL="$(plain_url "${WITNESS_IDENTITY_ADMIN_DATABASE_URL:?must be set}")"
    PROVIDER_NAME="${PROVIDER_URL##*/}"
    PROVIDER=(-d "$PROVIDER_URL")
    # shellcheck disable=SC2034
    SERVER=(-d "${PROVIDER_URL%/*}/postgres")
  fi
fi

# Reads its statements from stdin, so that nothing is quoted twice. `name=value`
# arguments are for :'name' in them.
ask() {
  local -a given=()
  local where="$1" one
  shift
  for one in "$@"; do given+=(-v "$one"); done
  local -n database="$where"
  "${PG[@]}" psql -XAtq -v ON_ERROR_STOP=1 "${database[@]}" ${given[@]+"${given[@]}"}
}
