#!/usr/bin/env bash
# For the scripts that send, fetch or copy something: how to run a command that
# talks to the store off this host. With WITNESS_COMPOSE set, in the API's image,
# as the `backup-store` service, or the one STORE_SERVICE names. No others have
# the credentials.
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

# store_command <command> [argument…]. Variables named in STORE_GIVES are passed on.
store_command() {
  local command="$1" name
  local -a given=()
  shift
  if [[ -z "${WITNESS_COMPOSE:-}" ]]; then
    node "$BACKUP_ROOT/services/api-gateway/dist/operations/${command}.js" "$@"
    return
  fi
  for name in ${STORE_GIVES:-}; do given+=(-e "$name"); done
  "${BACKUP_COMPOSE[@]}" run --rm -T --no-deps ${given[@]+"${given[@]}"} \
    "${STORE_SERVICE:-backup-store}" node "dist/operations/${command}.js" "$@"
}
