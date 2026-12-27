#!/usr/bin/env bash
set -euo pipefail
#
# Whether every encrypted backup below a folder was verified by somebody outside
# production, who read it to its end where it is kept. After an upgrade, for one:
# until this succeeds, keep what is here, and what there was before.
#
#   DATABASE_URL=... scripts/ops/confirm-backups.sh <directory> [minutes-to-wait]
#   WITNESS_COMPOSE=1 scripts/ops/confirm-backups.sh <directory> [minutes-to-wait]
#
# It goes by signed receipts (docs/operations/BACKUP_LIFECYCLE.md), and neither by
# what was sent nor by what the store says it has.

USAGE="usage: $0 <directory> [minutes-to-wait]"
DIRECTORY="${1:?$USAGE}"
MINUTES="${2:-0}"
[[ "$MINUTES" =~ ^[0-9]{1,4}$ ]] || { echo "$USAGE" >&2; exit 2; }
# shellcheck disable=SC2034 # Used by identity-common.sh.
ONLY_WITNESS=1
# shellcheck source=scripts/ops/identity-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/identity-common.sh"
# shellcheck source=scripts/ops/backup-store-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/backup-store-common.sh"
# shellcheck disable=SC2034 # Used by verified_among.
RECORDS="$(ask WITNESS <<<"SELECT to_regclass('stored_backup') IS NOT NULL")"

WANTED=""
while IFS= read -r file; do
  name="$(stored_name "$file")"
  [[ -n "$name" ]] || { echo "$file has no checksum, or is not named as a backup is." >&2; exit 1; }
  WANTED+="daily/${name}"$'\n'
done < <(encrypted_backups "$DIRECTORY")
for system in witness keycloak; do
  [[ "$WANTED" == *"daily/${system}-"* ]] || { echo "$DIRECTORY has no backup of $system." >&2; exit 1; }
done

UNTIL=$((SECONDS + MINUTES * 60))
while :; do
  FOUND="$(verified_among <<<"${WANTED%$'\n'}")"
  MISSING=""
  while IFS= read -r one; do
    [[ $'\n'"$FOUND" == *$'\n'"$one "* ]] || MISSING+="  ${one}"$'\n'
  done <<<"${WANTED%$'\n'}"
  if [[ -z "$MISSING" ]]; then
    echo "Verified by somebody outside production:"
    printf '%s\n' "$FOUND"
    exit 0
  fi
  ((SECONDS < UNTIL)) || break
  sleep 15
done
echo "Not verified by anybody outside production yet:" >&2
printf '%s' "$MISSING" >&2
echo "Have inspect-backups.js run where the backups are looked after." >&2
exit 1
