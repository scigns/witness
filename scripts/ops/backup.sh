#!/usr/bin/env bash
set -euo pipefail
#
# Backs up Witness's own database, the system of record. It never touches the
# disk unencrypted. Whoever has WITNESS_BACKUP_CERTIFICATE can encrypt; only the
# private key that belongs to it, which is kept off this host, can decrypt.
#
# Only PostgreSQL is backed up, and that is the point of ADR-0011: the graph
# and search projections are rebuildable from the event log. Files kept
# in S3 (copy-files.sh) and the identity provider are separate.
#
# What was written is then recorded in the database, and so in the security
# archive: recover-database.js accepts nothing else. This leaves the backup on
# this host. send-backups.sh sends it off.
#
#   DATABASE_URL=... scripts/ops/backup.sh <destination-directory>
#   WITNESS_COMPOSE=1 scripts/ops/backup.sh <destination-directory>
#
# With WITNESS_BACKUP_ALSO_INTO the very same dump is restored into that empty
# database as well, for the rehearsal in scripts/pilot/deploy.sh. Nobody here
# could decrypt the file to do that.

DESTINATION="${1:?usage: $0 <destination-directory>}"
# shellcheck disable=SC2034 # Used by identity-common.sh.
ONLY_WITNESS=1
# shellcheck source=scripts/ops/identity-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/identity-common.sh"

CERTIFICATE="$(setting WITNESS_BACKUP_CERTIFICATE)"
if [[ -z "$CERTIFICATE" ]] || ! openssl x509 -in "$CERTIFICATE" -noout -checkend 0 >/dev/null 2>&1; then
  echo "WITNESS_BACKUP_CERTIFICATE must be the file of a certificate that is still valid. A" >&2
  echo "backup holds everything anyone said in a session, so none is made without." >&2
  exit 1
fi
if ! openssl x509 -in "$CERTIFICATE" -noout -checkend $((30 * 86400)) >/dev/null; then
  echo "WARNING: the backup certificate runs out within 30 days, and backups stop then." >&2
fi

mkdir -p "$DESTINATION"
chmod 700 "$DESTINATION"
umask 077
ARCHIVE="${DESTINATION}/witness-$(date -u +%Y%m%dT%H%M%SZ).dump.cms"
[[ ! -e "$ARCHIVE" ]] || { echo "$ARCHIVE exists already" >&2; exit 1; }
WORK="$(mktemp -d)"
clean_up() {
  rm -f -- "${ARCHIVE:?}.tmp"
  rm -f -- "${WORK:?}/dump"
  rmdir -- "${WORK:?}"
}
trap clean_up EXIT

# The dump goes two ways at once: to be encrypted, and to be read to its end.
# This establishes that it is readable. Only a restoration proves recovery.
mkfifo "$WORK/dump"
if [[ -n "${WITNESS_BACKUP_ALSO_INTO:-}" ]]; then
  # shellcheck disable=SC2016 # Expanded inside the container only.
  "${PG[@]}" sh -c 'pg_restore --exit-on-error --no-owner -U "$POSTGRES_USER" -d "$1"' \
    sh "$WITNESS_BACKUP_ALSO_INTO" <"$WORK/dump" &
else
  "${PG[@]}" pg_restore --file=/dev/null <"$WORK/dump" &
fi
READER=$!

WRITTEN=1
# --format=custom so a restore can be selective.
# --no-owner so the dump restores under whatever role the target uses; the
# pilot's application role is not a superuser and should not have to be.
"${PG[@]}" pg_dump "${WITNESS[@]}" --format=custom --no-owner </dev/null |
  tee "$WORK/dump" |
  openssl cms -encrypt -binary -stream -aes-256-gcm -outform DER -recip "$CERTIFICATE" \
    >"${ARCHIVE}.tmp" || WRITTEN=""
READ=1
wait "$READER" || READ=""
[[ -n "$WRITTEN" && -n "$READ" && -s "${ARCHIVE}.tmp" ]] || {
  echo "The backup could not be taken whole, so there is none" >&2
  exit 1
}

SHA256="$(sha256sum "${ARCHIVE}.tmp" | cut -d' ' -f1)"
KNOWN="$(ask WITNESS <<<"SELECT to_regclass('witness_backup') IS NOT NULL")"
if [[ "$KNOWN" == t ]]; then
  ask WITNESS sha256="$SHA256" \
    <<<"INSERT INTO witness_backup (id, sha256) VALUES (gen_random_uuid(), :'sha256')"
fi
mv -- "${ARCHIVE}.tmp" "$ARCHIVE"
(cd "$DESTINATION" && printf '%s  %s\n' "$SHA256" "$(basename "$ARCHIVE")" >"$(basename "$ARCHIVE").sha256")

echo "Wrote ${ARCHIVE} ($(du -h "$ARCHIVE" | cut -f1)), encrypted"
echo "Checksum ${ARCHIVE}.sha256"
if [[ "$KNOWN" != t ]]; then
  echo "WARNING: this database is from before backups were recorded, so this one can never be recovered." >&2
fi
