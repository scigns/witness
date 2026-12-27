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
SHA256="$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
KNOWN="$(ask WITNESS sha256="$SHA256" <<<"SELECT count(*) FROM identity_backup WHERE sha256 = :'sha256'")"
if [[ "$KNOWN" != 1 ]]; then
  echo "Witness's own database knows of no such backup. Either the file was changed, or that" >&2
  echo "database has to be recovered first (recover-database.js)." >&2
  exit 1
fi

BEFORE="${PROVIDER_NAME}_before_$(date -u +%Y%m%d%H%M%S)"
MOVED=""
MADE=""
undo() {
  local status=$?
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
openssl cms -decrypt -binary -inform DER -inkey "$KEY" -in "$ARCHIVE" |
  "${PG[@]}" pg_restore --file=- |
  sed '1,40{/^SET transaction_timeout = 0;$/d}' |
  "${PG[@]}" psql -Xq -o /dev/null -v ON_ERROR_STOP=1 --single-transaction "${PROVIDER[@]}"

echo "Restored, and closed. Now run recover-identity.js, before Keycloak is started."
[[ -z "$MOVED" ]] || echo "What was there before is kept, closed, as ${BEFORE}."
