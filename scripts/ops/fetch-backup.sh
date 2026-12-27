#!/usr/bin/env bash
set -euo pipefail
#
# Brings an encrypted backup back from the store, for a recovery or a drill.
#
#   scripts/ops/fetch-backup.sh --list
#   scripts/ops/fetch-backup.sh <daily|weekly|monthly> <name> <destination-directory>
#
# Needs WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID and _SECRET_ACCESS_KEY, given
# for this and never kept on the production host. Nothing is left under that
# name unless the whole file is what the name says. With WITNESS_COMPOSE, in the
# API's image.

USAGE="usage: $0 --list | <daily|weekly|monthly> <name> <destination-directory>"
PERIOD="${1:?$USAGE}"
# shellcheck disable=SC2034 # Used by store_command.
STORE_GIVES="WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID WITNESS_BACKUP_STORE_READER_SECRET_ACCESS_KEY"
# shellcheck source=scripts/ops/backup-store-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/backup-store-common.sh"

if [[ "$PERIOD" == --list ]]; then
  store_command fetch-backup --list </dev/null
  exit
fi
NAME="${2:?$USAGE}"
DESTINATION="${3:?$USAGE}"
[[ "$NAME" =~ ^(witness|keycloak)-[0-9]{8}T[0-9]{6}Z-([0-9a-f]{64})\.dump\.cms$ ]] || {
  echo "That is not the name of a backup" >&2
  exit 1
}
SHA256="${BASH_REMATCH[2]}"
mkdir -p "$DESTINATION"
umask 077
PARTIAL="$(mktemp "$DESTINATION/fetching.XXXXXX")"
clean_up() { rm -f -- "${PARTIAL:?}"; }
trap clean_up EXIT
store_command fetch-backup "$PERIOD" "$NAME" </dev/null >"$PARTIAL"
# Again here: it came through a pipe.
[[ "$(sha256sum "$PARTIAL" | cut -d' ' -f1)" == "$SHA256" ]] || {
  echo "It did not arrive whole" >&2
  exit 1
}
mv -- "$PARTIAL" "$DESTINATION/$NAME"
printf '%s  %s\n' "$SHA256" "$NAME" >"$DESTINATION/$NAME.sha256"
echo "$DESTINATION/$NAME"
