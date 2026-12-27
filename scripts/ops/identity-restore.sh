#!/usr/bin/env bash
set -euo pipefail
#
# Puts a backup of the identity provider back, closed: Keycloak itself cannot
# connect to it until recover-identity.js has reconciled it with Witness's own
# database, which has to be the current one by then, or recovered.
#
#   scripts/ops/identity-restore.sh <backup.dump.cms> <private-key.pem>
#
# The database that was there keeps its data under another name, and nobody can
# connect to it. Needs an administrator's rights on the server. This is a
# production recovery step when it is run in production: it needs the founder's
# authorisation (docs/operations/IDENTITY_PROVIDER_RECOVERY.md).

ARCHIVE="${1:?usage: $0 <backup.dump.cms> <private-key.pem>}"
KEY="${2:?usage: $0 <backup.dump.cms> <private-key.pem>}"
# shellcheck source=scripts/ops/identity-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/identity-common.sh"
OWNER="$(setting KEYCLOAK_DB_USER)"
[[ -n "$OWNER" ]] || { echo "KEYCLOAK_DB_USER must be set" >&2; exit 1; }
[[ -r "$ARCHIVE" && -r "$KEY" ]] || { echo "The backup or the key cannot be read" >&2; exit 1; }

# Exactly what was written down when it was taken, or nothing: a file from
# somebody else could hold accounts of theirs.
# A copy, so that what is restored is what was looked at.
umask 077
WORK="$(mktemp -d)"
forget_copy() {
  rm -f -- "${WORK:?}/backup"
  rmdir -- "${WORK:?}"
}
trap forget_copy EXIT
cp -- "$ARCHIVE" "$WORK/backup"
SHA256="$(sha256sum "$WORK/backup" | cut -d' ' -f1)"
KNOWN="$(ask WITNESS sha256="$SHA256" <<<"SELECT coalesce(certificate_sha256, 'unknown') FROM identity_backup WHERE sha256 = :'sha256'")"
if [[ -z "$KNOWN" ]]; then
  echo "Witness's own database knows of no such backup. Either the file was changed, or that" >&2
  echo "database has to be recovered first (recover-database.js)." >&2
  exit 1
fi
# Before its enrolment, nothing followed what happened there. Until then such a one
# is all there is, and can still be put back and then enrolled. Afterwards only one
# from while the provider was held for that enrolment will do, as nothing changed in
# between. That is written in the copy itself, so it is looked at once it is there.
LATE="$(ask WITNESS sha256="$SHA256" <<<"
  SELECT coalesce(b.taken_at < (SELECT min((body::jsonb ->> 'at')::timestamptz) FROM security_journal
    WHERE body::jsonb ->> 'kind' = 'identity_provider' AND body::jsonb -> 'detail' ->> 'binding' IS NOT NULL), false)
  FROM identity_backup b WHERE sha256 = :'sha256' LIMIT 1")"
[[ -n "$LATE" ]] || { echo "Witness's own database could not be asked about this backup." >&2; exit 1; }
echo "On record. It is encrypted for certificate ${KNOWN}."

BEFORE="${PROVIDER_NAME}_before_$(date -u +%Y%m%d%H%M%S)"
MOVED=""
MADE=""
undo() {
  local status=$?
  forget_copy
  if [[ "$status" -ne 0 && -n "$MADE" ]]; then
    ask SERVER name="$PROVIDER_NAME" <<<'DROP DATABASE IF EXISTS :"name" WITH (FORCE)' || true
  fi
  if [[ "$status" -ne 0 && -n "$MOVED" ]]; then
    ask SERVER name="$PROVIDER_NAME" before="$BEFORE" <<<'
      ALTER DATABASE :"before" ALLOW_CONNECTIONS true;
      ALTER DATABASE :"before" RENAME TO :"name";' || true
    echo "Not restored. The database that was there is as it was." >&2
  fi
  exit "$status"
}
trap undo EXIT

if [[ "$(ask SERVER name="$PROVIDER_NAME" <<<"SELECT count(*) FROM pg_database WHERE datname = :'name'")" == 1 ]]; then
  # Refused while anybody is connected, Keycloak above all.
  ask SERVER name="$PROVIDER_NAME" before="$BEFORE" <<<'ALTER DATABASE :"name" RENAME TO :"before"' || {
    echo "Stop Keycloak and the API first." >&2
    exit 1
  }
  MOVED=1
  ask SERVER before="$BEFORE" <<<'ALTER DATABASE :"before" ALLOW_CONNECTIONS false'
fi

ask SERVER name="$PROVIDER_NAME" owner="$OWNER" <<<'CREATE DATABASE :"name" OWNER :"owner"'
MADE=1
ask SERVER name="$PROVIDER_NAME" owner="$OWNER" <<<'REVOKE CONNECT ON DATABASE :"name" FROM PUBLIC, :"owner"'
# Nothing is kept of one that cannot be decrypted to its end: see undo. Through psql
# for the reason that restore.sh gives.
decrypt_backup "$KEY" "$WORK/backup" |
  "${PG[@]}" pg_restore --file=- |
  sed '1,40{/^SET transaction_timeout = 0;$/d}' |
  "${PG[@]}" psql -Xq -o /dev/null -v ON_ERROR_STOP=1 --single-transaction "${PROVIDER[@]}"

if [[ "$LATE" == t ]]; then
  HOLD=""
  if [[ "$(ask PROVIDER <<<"SELECT to_regclass('witness_identity.hold') IS NOT NULL")" == t ]]; then
    HOLD="$(ask PROVIDER <<<"SELECT hold || ' ' || coalesce(backup_id::text, '') FROM witness_identity.hold")"
  fi
  # That very backup, from under the hold that the enrolment was done under.
  HELD="$(ask WITNESS sha256="$SHA256" hold="${HOLD% *}" id="${HOLD#* }" <<<"
    SELECT EXISTS (SELECT 1 FROM identity_backup WHERE sha256 = :'sha256' AND id::text = :'id')
      AND EXISTS (SELECT 1 FROM security_journal WHERE body::jsonb ->> 'kind' = 'identity_provider'
                  AND body::jsonb -> 'detail' ->> 'binding' = :'hold')")"
  if [[ "$HELD" != t ]]; then
    echo "This one is from before the identity provider was enrolled, and it was not held then, so" >&2
    echo "nothing can tell what is missing from it. Use one from after." >&2
    exit 1
  fi
fi

echo "Restored, and closed. Now run recover-identity.js, before Keycloak is started."
[[ -z "$MOVED" ]] || echo "What was there before is kept, closed, as ${BEFORE}."
