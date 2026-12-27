#!/usr/bin/env bash
set -euo pipefail
#
# Compares the stored files to the database, and brings back from their copies
# those that are gone.
#
#   scripts/ops/recover-files.sh --check
#   scripts/ops/recover-files.sh [--replace-altered] <private-key.pem> [older-key.pem…]
#
# The first only looks. The second needs WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID
# and _SECRET_ACCESS_KEY, and the private key, all brought for this and taken away
# again afterwards. A key that has a password is asked for it, and is never
# written anywhere without. With WITNESS_COMPOSE, in the API's image.
#
# A file that is there and is not what was stored is only reported, unless
# --replace-altered says to put the copy in its place: look at it first, because
# the file store may keep no trace of it.
#
# It also looks for files that no record speaks of, in all of the file store, and
# of organisations that this database does not know. Those are put in quarantine:
# nothing in Witness leads to them, and nobody deletes them. Only files that a
# confirmed deletion was to remove, by the security archive, are deleted, and
# only without --check.
#
# It fails unless the recovery of the files is complete. Until then Witness shows
# which are missing, altered or not compared yet, and serves none that differs
# from its record.
#
# This is a production recovery step when it is run in production: it needs the
# founder's authorisation (docs/operations/STORED_FILE_RECOVERY.md).

USAGE="usage: $0 --check | [--replace-altered] <private-key.pem> [older-key.pem…]"
# shellcheck disable=SC2034 # Used by api_command.
STORE_GIVES="WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID WITNESS_BACKUP_STORE_READER_SECRET_ACCESS_KEY"
# shellcheck source=scripts/ops/backup-store-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/backup-store-common.sh"

case "${1:?$USAGE}" in
  --check)
    # Without the reader's credentials, which this has no use for.
    STORE_GIVES="" api_command file-copies recover-files --check </dev/null
    exit
    ;;
  --replace-altered)
    OPTIONS=(--replace-altered)
    shift
    ;;
  *) OPTIONS=() ;;
esac
: "${1:?$USAGE}"
for key in "$@"; do
  [[ -r "$key" ]] || { echo "$key cannot be read" >&2; exit 2; }
done
for key in "$@"; do openssl pkey -in "$key"; done |
  api_command file-copies recover-files ${OPTIONS[@]+"${OPTIONS[@]}"}
