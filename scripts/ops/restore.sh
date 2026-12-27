#!/usr/bin/env bash
set -euo pipefail
#
# Restores Witness's own database from an encrypted backup that backup.sh wrote,
# with the private key brought for this and taken away again afterwards.
#
# Refuses to run against a database that already has Witness tables unless
# WITNESS_RESTORE_CONFIRM is set to the exact database name. Restoring over a
# live instance is a data-loss event, and the guard against it should not be a
# habit of care.
#
#   DATABASE_URL=... scripts/ops/restore.sh <witness-….dump.cms> <private-key.pem>
#   WITNESS_COMPOSE=1 scripts/ops/restore.sh <witness-….dump.cms> <private-key.pem>
#
# This is a production recovery step when it is run in production: it needs the
# founder's authorisation (docs/operations/DATABASE_RELEASE_GATES.md).

ARCHIVE="${1:?usage: $0 <backup.dump.cms> <private-key.pem>}"
KEY="${2:?usage: $0 <backup.dump.cms> <private-key.pem>}"
# shellcheck disable=SC2034 # Used by identity-common.sh.
ONLY_WITNESS=1
# shellcheck source=scripts/ops/identity-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/identity-common.sh"
[[ -r "$ARCHIVE" && -r "$KEY" ]] || { echo "The backup or the key cannot be read" >&2; exit 2; }

SHA256="$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
if [[ -f "${ARCHIVE}.sha256" ]] && [[ "$(cut -d' ' -f1 "${ARCHIVE}.sha256")" != "$SHA256" ]]; then
  echo "${ARCHIVE} is damaged: it is not what its checksum was made of." >&2
  exit 1
fi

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
# Which file it was goes with it. recover-database.js asks the archive for it.
{
  echo 'BEGIN;'
  openssl cms -decrypt -binary -inform DER -inkey "$KEY" -in "$ARCHIVE" |
    "${PG[@]}" pg_restore --clean --if-exists --no-owner --file=- |
    sed '1,40{/^SET transaction_timeout = 0;$/d}' ||
    # Said here, because nothing stops by itself in what is followed by `||` below.
    # An altered backup shows only at its end: without COMMIT nothing of it is kept.
    exit 1
  # The dump leaves the search path empty.
  echo 'DELETE FROM public.restored_backup;'
  echo "INSERT INTO public.restored_backup (sha256) VALUES ('${SHA256}');"
  echo 'COMMIT;'
} | "${PG[@]}" psql -Xq -o /dev/null -v ON_ERROR_STOP=1 "${WITNESS[@]}" || {
  echo "Not restored. The database is as it was." >&2
  exit 1
}

echo
echo "Restored, and not yet safe to serve: access that ended since the backup is"
echo "back, and so is content that was erased. Nothing serves it before it is recovered."
echo "In this order (docs/operations/DATABASE_RELEASE_GATES.md):"
echo "  1. pnpm migrate                  — the schema is the one this release is for"
echo "  2. whoever looks after the security archive makes a last checkpoint of it:"
echo "     checkpoint-archive.js --retention-days <days> --service-stopped"
echo "  3. recover-database.js"
echo "  4. recover-files.sh --check      — its stored files are there as well"
echo "  5. curl -fsS \"\$WITNESS_API_URL/ready\"   — the application can reach it"
echo "  6. rebuild the knowledge graph, if there is one"
echo "  7. sign in and open one session  — the data is really there"
