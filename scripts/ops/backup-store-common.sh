#!/usr/bin/env bash
# For send-backups.sh, confirm-backups.sh, fetch-backup.sh and restore.sh: how to
# run a command that talks to the store off this host, or to the security archive.
# With WITNESS_COMPOSE set, in the API's image, as the `backup-store` or
# `backup-check` service, which are the only ones that have the credentials.
# Otherwise with the build in this checkout.

BACKUP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [[ -n "${WITNESS_COMPOSE:-}" ]]; then
  BACKUP_COMPOSE=(docker compose --env-file "${WITNESS_ENV_FILE:-.env}"
    -f deployments/cloud-managed/docker-compose.pilot.yml)
  if [[ -z "${WITNESS_BACKUP_IMAGE:-}" ]]; then
    # What is deployed. A host that has nothing yet needs it to be named.
    container="$("${BACKUP_COMPOSE[@]}" ps -aq api)"
    WITNESS_BACKUP_IMAGE="${WITNESS_API_IMAGE:-}"
    [[ -z "$container" ]] || WITNESS_BACKUP_IMAGE="$(docker inspect --format '{{.Image}}' "$container")"
    [[ -n "$WITNESS_BACKUP_IMAGE" ]] || {
      echo "WITNESS_BACKUP_IMAGE must name the API's image: none is deployed here" >&2
      exit 1
    }
  fi
  export WITNESS_BACKUP_IMAGE
fi

# api_command <service> <command> [argument…]. Variables named in STORE_GIVES are passed on.
api_command() {
  local service="$1" command="$2" name
  local -a given=()
  shift 2
  if [[ -z "${WITNESS_COMPOSE:-}" ]]; then
    node "$BACKUP_ROOT/services/api-gateway/dist/operations/${command}.js" "$@"
    return
  fi
  for name in ${STORE_GIVES:-}; do given+=(-e "$name"); done
  "${BACKUP_COMPOSE[@]}" run --rm -T --no-deps ${given[@]+"${given[@]}"} \
    "$service" node "dist/operations/${command}.js" "$@"
}

store_command() { api_command backup-store "$@"; }

encrypted_backups() {
  find "$1" -type f \( -name 'witness-*.dump.cms' -o -name 'keycloak-*.dump.cms' \) "${@:2}" | sort
}

checksum_of() { cut -d' ' -f1 "$1.sha256"; }

# What a file is called in the store, or nothing for one that is not named as a
# backup is, or has no checksum.
stored_name() {
  local base stamp
  base="$(basename "$1" .dump.cms)"
  stamp="${base#*-}"
  # As fetched from the store.
  stamp="${stamp%-????????????????????????????????????????????????????????????????}"
  if [[ -f "$1.sha256" && "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
    printf '%s' "${base%%-*}-${stamp}-$(checksum_of "$1").dump.cms"
  fi
}

# Reads `period/name` lines, and prints those that somebody outside production has
# verified, with the time. In the database, too: that is for the operator alerts.
# It is never what a local copy is deleted by.
verified_among() {
  local -a wanted=()
  local found from one at
  mapfile -t wanted
  for ((from = 0; from < ${#wanted[@]}; from += 100)); do
    found="$(store_command read-receipts "${wanted[@]:from:100}" </dev/null)" || return 1
    [[ -n "$found" ]] || continue
    printf '%s\n' "$found"
    [[ "${RECORDS:-}" == t ]] || continue
    while read -r one at; do
      ask WITNESS name="$one" verified="$at" <<<"
        UPDATE stored_backup SET verified_at = :'verified'
        WHERE verified_at IS NULL AND period = split_part(:'name', '/', 1)
          AND sha256 = left(right(:'name', 73), 64)"
    done <<<"$found"
  done
}
