#!/usr/bin/env bash
set -euo pipefail
#
# Sends an encrypted copy of every stored file that has none yet off this host,
# and looks whether the others are still in the file store. Each night it also
# reads some of the files again and compares them to their checksums, so that each
# has its turn within WITNESS_FILE_VERIFY_DAYS, also where it has a good copy.
# Files that are kept in the database, as in the `sovereign` profile, are backed
# up with it, and are read again in the same way.
#
#   DATABASE_URL=... scripts/ops/copy-files.sh
#   WITNESS_COMPOSE=1 scripts/ops/copy-files.sh
#
# It fails unless every file is there, as it was stored, and has a copy. Run it before backup.sh:
# a copy is opened with what the database has about it, and with the private key
# that is kept off this host (docs/operations/STORED_FILE_RECOVERY.md).

# shellcheck disable=SC2034 # Used by identity-common.sh.
ONLY_WITNESS=1
# shellcheck source=scripts/ops/identity-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/identity-common.sh"
# shellcheck source=scripts/ops/backup-store-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/backup-store-common.sh"

if [[ "$(ask WITNESS <<<"SELECT to_regclass('file_copy') IS NOT NULL")" != t ]]; then
  echo "WARNING: this database is from before stored files were copied, so none is." >&2
  exit 0
fi
CERTIFICATE="$(setting WITNESS_BACKUP_CERTIFICATE)"
[[ -r "$CERTIFICATE" ]] || {
  echo "WITNESS_BACKUP_CERTIFICATE must be the file of a certificate" >&2
  exit 1
}
api_command file-copies copy-files <"$CERTIFICATE"
