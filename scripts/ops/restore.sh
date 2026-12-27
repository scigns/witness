#!/usr/bin/env bash
set -euo pipefail
#
# Restores Witness's own database from an encrypted backup that backup.sh wrote,
# with the private key brought for this and taken away again afterwards.
#
# First it asks the security archive whether it has this very file on record.
# Until it says so nothing is decrypted, nothing of the backup is run, and no
# database is looked at. Whoever has the public certificate can make a file that
# the key opens, and it could hold any statement at all. There is no way to go on
# without. It needs a checkpoint of the archive that is newer than the backup, and
# the credentials for a recovery, given for this and never kept on the host:
# WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID and _SECRET_ACCESS_KEY.
#
# Refuses to run against a database that already has Witness tables unless
# WITNESS_RESTORE_CONFIRM is set to the exact database name. Restoring over a
# live instance is a data-loss event, and the guard against it should not be a
# habit of care.
#
#   DATABASE_URL=... scripts/ops/restore.sh <witness-….dump.cms> <private-key.pem>
#   WITNESS_COMPOSE=1 scripts/ops/restore.sh <witness-….dump.cms> <private-key.pem>
#   scripts/ops/restore.sh --list
#
# The last says which backups are on record, and for which certificate each is
# encrypted (docs/operations/BACKUP_LIFECYCLE.md says how old keys are kept). A
# key that is kept encrypted asks for its passphrase, or takes it from the file
# WITNESS_BACKUP_KEY_PASSPHRASE_FILE.
#
# This is a production recovery step when it is run in production: it needs the
# founder's authorisation (docs/operations/DATABASE_RELEASE_GATES.md).

USAGE="usage: $0 --list | <backup.dump.cms> <private-key.pem>"
ARCHIVE="${1:?$USAGE}"
# shellcheck disable=SC2034 # Used by api_command.
STORE_GIVES="WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID WITNESS_SECURITY_ARCHIVE_RECOVERY_SECRET_ACCESS_KEY"
# shellcheck source=scripts/ops/backup-store-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/backup-store-common.sh"
if [[ "$ARCHIVE" == --list ]]; then
  api_command backup-check authenticate-backup --list </dev/null
  exit
fi
KEY="${2:?$USAGE}"
# shellcheck disable=SC2034 # Used by identity-common.sh.
ONLY_WITNESS=1
# shellcheck source=scripts/ops/identity-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/identity-common.sh"
[[ -r "$ARCHIVE" && -r "$KEY" ]] || { echo "The backup or the key cannot be read" >&2; exit 2; }

# A copy that nobody else can reach, still encrypted, so that what is restored
# below is what was authenticated here.
umask 077
WORK="$(mktemp -d)"
clean_up() {
  rm -f -- "${WORK:?}/backup"
  rmdir -- "${WORK:?}"
}
trap clean_up EXIT
cp -- "$ARCHIVE" "$WORK/backup"
SHA256="$(sha256sum "$WORK/backup" | cut -d' ' -f1)"
if [[ -f "${ARCHIVE}.sha256" ]] && [[ "$(cut -d' ' -f1 "${ARCHIVE}.sha256")" != "$SHA256" ]]; then
  echo "${ARCHIVE} is damaged: it is not what its checksum was made of." >&2
  exit 1
fi
RECORD="$(api_command backup-check authenticate-backup witness "$SHA256" </dev/null)" || {
  echo "Not restored. Nothing was decrypted, and no database was touched." >&2
  exit 1
}
read -r TAKEN_AT _ RECORDED CERTIFICATE_ID <<<"$RECORD"
[[ "$RECORDED" == "$SHA256" ]] || { echo "The archive's answer is about something else" >&2; exit 1; }
echo "On record in the security archive: taken at ${TAKEN_AT}, encrypted for certificate ${CERTIFICATE_ID}."

TARGET_DB="$(ask WITNESS <<<'SELECT current_database()')"
EXISTING="$(ask WITNESS <<<"SELECT to_regclass('public.audit_event') IS NOT NULL")"

if [[ "$EXISTING" != f && "${WITNESS_RESTORE_CONFIRM:-}" != "$TARGET_DB" ]]; then
  cat >&2 <<MESSAGE
Refusing to restore: '${TARGET_DB}' already contains Witness tables.

This would overwrite institutional memory that people consented to have kept.
If that is genuinely what you intend — a recovery drill, or a restore after a
verified loss — re-run with:

  WITNESS_RESTORE_CONFIRM=${TARGET_DB} $0 ${ARCHIVE} <private-key.pem>
MESSAGE
  exit 1
fi

# An API that kept its connection would serve the restored copy as it is.
# One that has just closed, this script's own included, may take a moment to go.
for _ in 1 2 3 4 5; do
  OTHERS="$(ask WITNESS <<<"SELECT count(*) FROM pg_stat_activity
    WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()")"
  [[ "$OTHERS" == 0 ]] && break
  sleep 1
done
if [[ "$OTHERS" != 0 ]]; then
  echo "Refusing to restore: ${OTHERS} connection(s) to '${TARGET_DB}' are still connected." >&2
  echo "Stop the API and everything else that uses it first." >&2
  exit 1
fi

echo "Restoring ${ARCHIVE} into '${TARGET_DB}'…"

# --clean --if-exists so a re-restore is idempotent; --no-owner because the
# application role is not a superuser; one transaction, committed only once the
# whole backup was decrypted and read, so a failure leaves the database as it was.
# As SQL through psql, because pg_restore 17 and later begin with a setting that
# PostgreSQL 16 does not know, and so could restore nothing there. It is only
# ever in the first lines, before any data.
#
# Which file it was goes with it, for recover-database.js to check once more. A
# schema from before backups were recorded has nowhere to keep it.
{
  echo 'BEGIN;'
  decrypt_backup "$KEY" "$WORK/backup" |
    "${PG[@]}" pg_restore --clean --if-exists --no-owner --file=- |
    sed '1,40{/^SET transaction_timeout = 0;$/d}' ||
    # Said here, because nothing stops by itself in what is followed by `||` below.
    # An altered backup shows only at its end: without COMMIT nothing of it is kept.
    exit 1
  # The dump leaves the search path empty.
  echo "SELECT to_regclass('public.restored_backup') IS NOT NULL AS kept \\gset"
  echo '\if :kept'
  echo 'DELETE FROM public.restored_backup;'
  echo "INSERT INTO public.restored_backup (sha256) VALUES ('${SHA256}');"
  echo '\endif'
  echo 'COMMIT;'
} | "${PG[@]}" psql -Xq -o /dev/null -v ON_ERROR_STOP=1 "${WITNESS[@]}" || {
  echo "Not restored. The database is as it was. If the key did not open the backup, it needs" >&2
  echo "the one that belongs to certificate ${CERTIFICATE_ID}." >&2
  exit 1
}

echo
echo "Restored, and not yet safe to serve: access that ended since the backup is"
echo "back, and so is content that was erased. Nothing serves it before it is recovered."
echo "In this order (docs/operations/DATABASE_RELEASE_GATES.md):"
echo "  1. pnpm migrate                  — the schema is the one this release is for"
echo "  2. recover-database.js           — with the archive's last checkpoint, made after the service stopped"
echo "  3. recover-files.sh --check      — its stored files are there as well"
echo "  4. curl -fsS \"\$WITNESS_API_URL/ready\"   — the application can reach it"
echo "  5. rebuild the knowledge graph, if there is one"
echo "  6. sign in and open one session  — the data is really there"
