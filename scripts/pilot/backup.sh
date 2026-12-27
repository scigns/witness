#!/usr/bin/env bash
set -euo pipefail
#
# Backs up the pilot's Witness and Keycloak databases, encrypted, and sends both
# off this host. The database has no published port (docker-compose.pilot.yml:
# "reachable only from this compose network"), so all of it goes through the
# containers.
#
# It fails unless both backups were taken, reached the store, and are on record
# in the security archive. What could not be sent stays, and is sent the next
# time (docs/operations/BACKUP_LIFECYCLE.md).
#
#   scripts/pilot/backup.sh [destination-directory]   # defaults to ~/witness-backups

cd "$(git rev-parse --show-toplevel)"

DESTINATION="${1:-$HOME/witness-backups}"
ENV_FILE="${WITNESS_ENV_FILE:-.env}"

for name in POSTGRES_USER POSTGRES_DB; do
  [[ -n "$(awk -F= -v key="$name" '$1 == key { value = substr($0, index($0, "=") + 1) } END { print value }' "$ENV_FILE")" ]] || {
    echo "$name is missing from $ENV_FILE" >&2
    exit 1
  }
done

export WITNESS_COMPOSE=1
bash scripts/ops/backup.sh "$DESTINATION"
bash scripts/ops/identity-backup.sh "$DESTINATION"
bash scripts/ops/send-backups.sh "$DESTINATION"
