#!/usr/bin/env bash
set -euo pipefail
#
# Sends every encrypted backup below a folder off this host, if it was not sent
# before, and ends old local copies of those that were.
#
#   DATABASE_URL=... scripts/ops/send-backups.sh <directory>
#   WITNESS_COMPOSE=1 scripts/ops/send-backups.sh <directory>
#
# The credentials it uses can only add. How long a copy is kept is decided by the
# bucket it goes to: every backup goes to the daily one, and the first of each
# week, from Sunday, and of each month to that one as well
# (docs/operations/BACKUP_LIFECYCLE.md).
#
# It fails unless everything arrived, and unless the security archive knows of
# it too: a backup that is not on record there can never be recovered.
# WITNESS_BACKUP_CONFIRM_LATER leaves the second to whoever calls this.

DIRECTORY="${1:?usage: $0 <directory>}"
# shellcheck disable=SC2034 # Used by identity-common.sh.
ONLY_WITNESS=1
# shellcheck source=scripts/ops/identity-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/identity-common.sh"
# shellcheck source=scripts/ops/backup-store-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/backup-store-common.sh"

LOCAL_DAYS="$(setting WITNESS_BACKUP_LOCAL_DAYS)"
LOCAL_DAYS="${LOCAL_DAYS:-7}"
# Any longer, and this could be the oldest copy there is.
if [[ ! "$LOCAL_DAYS" =~ ^([1-9]|[12][0-9]|30)$ ]]; then
  echo "WITNESS_BACKUP_LOCAL_DAYS must be from 1 to 30" >&2
  exit 1
fi

RECORDS="$(ask WITNESS <<<"SELECT to_regclass('stored_backup') IS NOT NULL")"

# Where this one still has to go. Without a record of others, only to the daily ones.
periods_due() {
  if [[ "$RECORDS" != t ]]; then
    echo daily
    return
  fi
  ask WITNESS sha256="$1" system="$2" taken="$3" <<<"
    WITH this AS (SELECT :'taken'::timestamptz AT TIME ZONE 'UTC' AS taken),
    kept AS (SELECT period, taken_at AT TIME ZONE 'UTC' AS taken FROM stored_backup WHERE system = :'system')
    SELECT due FROM this, unnest(ARRAY['daily', 'weekly', 'monthly']) due
    WHERE NOT EXISTS (SELECT 1 FROM stored_backup WHERE sha256 = :'sha256' AND period = due)
      AND (due = 'daily'
        OR due = 'weekly' AND NOT EXISTS (SELECT 1 FROM kept WHERE period = due
          AND date_trunc('week', kept.taken + interval '1 day') = date_trunc('week', this.taken + interval '1 day'))
        OR due = 'monthly' AND NOT EXISTS (SELECT 1 FROM kept WHERE period = due
          AND date_trunc('month', kept.taken) = date_trunc('month', this.taken)))"
}

backups() {
  find "$DIRECTORY" -type f \( -name 'witness-*.dump.cms' -o -name 'keycloak-*.dump.cms' \) "$@" | sort
}
checksum_of() { cut -d' ' -f1 "$1.sha256"; }

FAILED=""
while IFS= read -r file; do
  base="$(basename "$file" .dump.cms)"
  system="${base%%-*}"
  stamp="${base#*-}"
  # As fetched from the store.
  stamp="${stamp%-????????????????????????????????????????????????????????????????}"
  if [[ ! -f "$file.sha256" || ! "$stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
    echo "$file has no checksum, or is not named as a backup is. It is not sent." >&2
    FAILED=1
    continue
  fi
  sha256="$(checksum_of "$file")"
  taken="${stamp:0:4}-${stamp:4:2}-${stamp:6:2}T${stamp:9:2}:${stamp:11:2}:${stamp:13:2}Z"
  # Not in the loop's own line, where a failure would pass for nothing to do.
  due="$(periods_due "$sha256" "$system" "$taken")"
  for period in $due; do
    if ! store_command store-backup "$period" "${system}-${stamp}-${sha256}.dump.cms" <"$file" >/dev/null; then
      echo "$file did not reach the $period backups. It is still here, and is sent again next time." >&2
      FAILED=1
      continue
    fi
    if [[ "$RECORDS" == t ]]; then
      ask WITNESS sha256="$sha256" period="$period" system="$system" taken="$taken" <<<"
        INSERT INTO stored_backup (sha256, period, system, taken_at)
        VALUES (:'sha256', :'period', :'system', :'taken') ON CONFLICT DO NOTHING"
    fi
    echo "Sent $(basename "$file") to the $period backups"
  done
done < <(backups)

# Only what is known to be elsewhere.
if [[ "$RECORDS" == t ]]; then
  while IFS= read -r file; do
    [[ -f "$file.sha256" ]] || continue
    kept="$(ask WITNESS sha256="$(checksum_of "$file")" \
      <<<"SELECT count(*) FROM stored_backup WHERE sha256 = :'sha256' AND period = 'daily'")"
    [[ "$kept" == 1 ]] || continue
    rm -f -- "${file:?}" "${file:?}.sha256"
    echo "Removed the local copy $(basename "$file"), which is older than $LOCAL_DAYS days"
  done < <(backups -mtime "+$LOCAL_DAYS")
fi

[[ -z "$FAILED" ]] || exit 1

if [[ "$RECORDS" == t && -z "${WITNESS_BACKUP_CONFIRM_LATER:-}" ]]; then
  if [[ "$(ask WITNESS <<<'SELECT environment IS NOT NULL FROM security_journal_state')" != t ]]; then
    echo "WARNING: this database is not enrolled with the security archive, so its backups can never be recovered." >&2
    exit 0
  fi
  wanted="$(ask WITNESS <<<'SELECT sequence FROM security_journal_state')"
  for _ in $(seq "${WITNESS_BACKUP_CONFIRM_SECONDS:-60}"); do
    [[ "$(ask WITNESS wanted="$wanted" \
      <<<"SELECT archived_sequence >= :'wanted' FROM security_journal_state")" == t ]] && exit 0
    sleep 1
  done
  echo "The backups were sent, but the security archive has no record of them yet. Until it" >&2
  echo "has one they cannot be recovered. It gets it by itself once the API reaches it." >&2
  exit 1
fi
