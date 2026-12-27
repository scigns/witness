#!/usr/bin/env bash
set -euo pipefail
#
# After the release that enrolled the identity provider: lets people register, and
# change what is theirs, again. Until then nothing changes there, so that a loss of
# this host could be recovered at any moment (docs/operations/
# IDENTITY_PROVIDER_RECOVERY.md, "The hold").
#
#   WITNESS_COMPOSE=1 scripts/ops/release-identity.sh <evidence-directory> [minutes-to-wait]
#
# It needs what a recovery would: a backup of each database from after the
# enrolment, below that folder, that somebody outside production has read to its
# end and signed for. release-identity.js checks the signatures itself, and that
# Witness knows of everybody at the provider exactly what is there. If anything is
# missing it changes nothing, and can be run again.

USAGE="usage: $0 <evidence-directory> [minutes-to-wait]"
DIRECTORY="${1:?$USAGE}"
HERE="$(dirname "${BASH_SOURCE[0]}")"
bash "$HERE/confirm-backups.sh" "$@"
# shellcheck disable=SC2034 # Used by identity-common.sh.
ONLY_WITNESS=1
# shellcheck source=scripts/ops/identity-common.sh
source "$HERE/identity-common.sh"
# shellcheck source=scripts/ops/backup-store-common.sh
source "$HERE/backup-store-common.sh"

WANTED=()
while IFS= read -r file; do
  WANTED+=("daily/$(stored_name "$file")")
done < <(encrypted_backups "$DIRECTORY")
RECEIPTS="$(store_command read-receipts --signed "${WANTED[@]}" </dev/null)"

if [[ -n "${WITNESS_COMPOSE:-}" ]]; then
  # What is deployed, which is what backup-store-common.sh found.
  export WITNESS_API_IMAGE="$WITNESS_BACKUP_IMAGE"
  WITNESS_BACKUP_VERIFIER_KEYS="$(setting WITNESS_BACKUP_VERIFIER_KEYS)"
  export WITNESS_BACKUP_VERIFIER_KEYS
  # Keycloak's own database, in the same server.
  # shellcheck disable=SC2016 # Expanded inside the container only.
  "${BACKUP_COMPOSE[@]}" run --rm -T --no-deps --pull never -e WITNESS_BACKUP_VERIFIER_KEYS api sh -euc '
    WITNESS_IDENTITY_ADMIN_DATABASE_URL="$(node -e "const u = new URL(process.env.DATABASE_URL); u.pathname = process.argv[1]; u.search = \"\"; console.log(u.href)" "$1")"
    export WITNESS_IDENTITY_ADMIN_DATABASE_URL
    exec node dist/operations/release-identity.js
  ' sh "$PROVIDER_NAME" <<<"$RECEIPTS"
else
  store_command release-identity <<<"$RECEIPTS"
fi
echo "Released. People can register at the identity provider, and change what is theirs there, again."
