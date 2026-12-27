#!/usr/bin/env bash
#
# Restore the Witness system of record from a dump written by backup.sh.
#
# Refuses to run against a database that already has Witness tables unless
# WITNESS_RESTORE_CONFIRM is set to the exact database name. Restoring over a
# live instance is a data-loss event, and the guard against it should not be a
# habit of care.
#
#   DATABASE_URL=... scripts/ops/restore.sh /var/backups/witness/witness-….dump
#
set -euo pipefail

ARCHIVE="${1:-}"

if [[ -z "${ARCHIVE}" ]]; then
  echo "usage: DATABASE_URL=... $0 <dump-file>" >&2
  exit 2
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "DATABASE_URL is required." >&2
  exit 2
fi

if [[ ! -f "${ARCHIVE}" ]]; then
  echo "No such dump: ${ARCHIVE}" >&2
  exit 2
fi

if [[ -f "${ARCHIVE}.sha256" ]]; then
  echo "Verifying checksum…"
  (cd "$(dirname "${ARCHIVE}")" && sha256sum --check --status "$(basename "${ARCHIVE}").sha256")
  echo "Checksum matches."
else
  echo "WARNING: no checksum beside ${ARCHIVE}; restoring an unverified dump." >&2
fi

TARGET_DB="$(psql "${DATABASE_URL}" -tAc 'select current_database()')"
EXISTING="$(psql "${DATABASE_URL}" -tAc \
  "select count(*) from information_schema.tables where table_schema='public' and table_name='audit_event'")"

if [[ "${EXISTING}" != "0" && "${WITNESS_RESTORE_CONFIRM:-}" != "${TARGET_DB}" ]]; then
  cat >&2 <<MESSAGE
Refusing to restore: '${TARGET_DB}' already contains Witness tables.

This would overwrite institutional memory that people consented to have kept.
If that is genuinely what you intend — a recovery drill, or a restore after a
verified loss — re-run with:

  WITNESS_RESTORE_CONFIRM=${TARGET_DB} $0 ${ARCHIVE}
MESSAGE
  exit 1
fi

# An API that kept its connection would serve the restored copy as it is.
# One that has just closed, this script's own included, may take a moment to go.
for _ in 1 2 3 4 5; do
  OTHERS="$(psql "${DATABASE_URL}" -tAc "select count(*) from pg_stat_activity
    where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()")"
  [[ "${OTHERS}" == "0" ]] && break
  sleep 1
done
if [[ "${OTHERS}" != "0" ]]; then
  echo "Refusing to restore: ${OTHERS} connection(s) to '${TARGET_DB}' are still connected." >&2
  echo "Stop the API and everything else that uses it first." >&2
  exit 1
fi

echo "Restoring ${ARCHIVE} into '${TARGET_DB}'…"

# --clean --if-exists so a re-restore is idempotent; --no-owner because the
# application role is not a superuser; one transaction, committed only once the
# whole archive was read, so a failure leaves the database as it was.
# As SQL through psql, because pg_restore 17 and later begin with a setting that
# PostgreSQL 16 does not know, and so could restore nothing there. It is only
# ever in the first lines, before any data.
{
  echo 'BEGIN;'
  pg_restore --clean --if-exists --no-owner --file=- "${ARCHIVE}" \
    | sed '1,40{/^SET transaction_timeout = 0;$/d}'
  echo 'COMMIT;'
} | psql "${DATABASE_URL}" --no-psqlrc --quiet --output=/dev/null --set=ON_ERROR_STOP=1

echo
echo "Restored, and not yet safe to serve: access that ended since the backup is"
echo "back, and so is content that was erased. Nothing serves it before it is recovered."
echo "In this order (docs/operations/DATABASE_RELEASE_GATES.md):"
echo "  1. pnpm migrate                  — the schema is the one this release is for"
echo "  2. whoever looks after the security archive makes a last checkpoint of it:"
echo "     checkpoint-archive.js --retention-days <days> --service-stopped"
echo "  3. recover-database.js"
echo "  4. curl -fsS \"\$WITNESS_API_URL/ready\"   — the application can reach it"
echo "  5. rebuild the knowledge graph, if there is one"
echo "  6. sign in and open one session  — the data is really there"
