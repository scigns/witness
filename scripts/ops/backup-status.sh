#!/usr/bin/env bash
set -euo pipefail
#
# Reports on the encrypted backups that backup.sh and identity-backup.sh have left in a destination
# directory: the most recent one's age, size, and checksum validity, and
# every dump's checksum status. Exit code doubles as the health signal (0 ok,
# 1 stale or invalid, 2 none found) so this can feed scripts/ops/status.sh or
# any other operator-visibility tooling without parsing prose.
#
#   scripts/ops/backup-status.sh <backup-directory> [max-age-hours]
#
DESTINATION="${1:-}"
MAX_AGE_HOURS="${2:-25}" # daily cadence + 1h grace

if [[ -z "${DESTINATION}" ]]; then
  echo "usage: $0 <backup-directory> [max-age-hours]" >&2
  exit 2
fi

if [[ ! -d "${DESTINATION}" ]]; then
  echo "STATUS: NONE — ${DESTINATION} does not exist. No backup has ever been taken."
  exit 2
fi

shopt -s nullglob
dumps=("${DESTINATION}"/witness-*.dump.cms "${DESTINATION}"/keycloak-*.dump.cms)
shopt -u nullglob

if [[ ${#dumps[@]} -eq 0 ]]; then
  echo "STATUS: NONE — no backups found in ${DESTINATION}."
  exit 2
fi

overall_exit=0
latest=""
latest_mtime=0

# From before they were encrypted: everybody's words and credentials, readable by whoever has the file.
for system in Witness Keycloak; do
  if compgen -G "${DESTINATION}/${system,,}-*.dump" >/dev/null; then
    overall_exit=1
    echo "STATUS: DEGRADED — ${DESTINATION} holds an unencrypted ${system} backup, which can no longer be recovered."
  fi
done

shopt -s nullglob
witness_dumps=("${DESTINATION}"/witness-*.dump.cms)
keycloak_dumps=("${DESTINATION}"/keycloak-*.dump.cms)
shopt -u nullglob
if [[ ${#witness_dumps[@]} -eq 0 || ${#keycloak_dumps[@]} -eq 0 ]]; then
  overall_exit=1
  echo "STATUS: DEGRADED — both witness and keycloak backup sets are required."
fi

echo "Backups in ${DESTINATION}:"
for dump in "${dumps[@]}"; do
  mtime="$(stat -c %Y "${dump}" 2>/dev/null || stat -f %m "${dump}")"
  size="$(du -h "${dump}" | cut -f1)"
  if [[ -f "${dump}.sha256" ]] && (cd "$(dirname "${dump}")" && sha256sum -c "$(basename "${dump}").sha256" >/dev/null 2>&1); then
    checksum_status="checksum ok"
  else
    checksum_status="CHECKSUM MISSING OR INVALID"
    overall_exit=1
  fi
  echo "  $(basename "${dump}")  ${size}  ${checksum_status}"
  if [[ "${mtime}" -gt "${latest_mtime}" ]]; then
    latest_mtime="${mtime}"
    latest="${dump}"
  fi
done

now="$(date +%s)"
# Each system of record needs its own recent recovery point. A new Witness
# dump must not hide stale Keycloak backups (or the reverse).
for prefix in witness keycloak; do
  newest=0
  for dump in "${dumps[@]}"; do
    [[ "$(basename "$dump")" == "$prefix-"* ]] || continue
    mtime="$(stat -c %Y "$dump" 2>/dev/null || stat -f %m "$dump")"
    if [[ "$mtime" -gt "$newest" ]]; then newest="$mtime"; fi
  done
  if [[ "$newest" -eq 0 || $((now - newest)) -gt $((MAX_AGE_HOURS * 3600)) ]]; then
    echo "STATUS: STALE — $prefix backup set has no recovery point within ${MAX_AGE_HOURS}h."
    overall_exit=1
  fi
done
age_hours=$(( (now - latest_mtime) / 3600 ))

echo
echo "Most recent: $(basename "${latest}") — ${age_hours}h ago"

if [[ "${age_hours}" -gt "${MAX_AGE_HOURS}" ]]; then
  echo "STATUS: STALE — last backup is older than ${MAX_AGE_HOURS}h. Check the schedule is still running."
  overall_exit=1
elif [[ "${overall_exit}" -eq 0 ]]; then
  echo "STATUS: OK"
else
  echo "STATUS: DEGRADED — recent backup exists but at least one dump failed its checksum."
fi

exit "${overall_exit}"
