#!/usr/bin/env bash
# For backup.sh, restore.sh, identity-backup.sh and identity-restore.sh: how to
# reach the two databases, how a backup is written down, and how one is
# decrypted. With ONLY_WITNESS set, only Witness's own.
#
# With WITNESS_COMPOSE set, through the pilot's PostgreSQL container, as
# scripts/pilot/backup.sh does. Otherwise directly, with DATABASE_URL for
# Witness's own database and WITNESS_IDENTITY_ADMIN_DATABASE_URL for Keycloak's.

env_file_value() {
  awk -F= -v key="$1" '$1 == key { value = substr($0, index($0, "=") + 1) } END { print value }' \
    "${WITNESS_ENV_FILE:-.env}"
}

# One setting: from the environment, or else from the deployment's own file.
setting() {
  if [[ -n "${!1:-}" ]]; then
    printf '%s' "${!1}"
  elif [[ -n "${WITNESS_COMPOSE:-}" ]]; then
    env_file_value "$1"
  fi
}

# What psql accepts: it does not know Prisma's own options.
plain_url() { printf '%s' "${1%%\?*}"; }

if [[ -n "${WITNESS_COMPOSE:-}" ]]; then
  # shellcheck disable=SC2034 # Used by the scripts that source this.
  PG=(docker compose --env-file "${WITNESS_ENV_FILE:-.env}"
    -f deployments/cloud-managed/docker-compose.pilot.yml exec -T postgres)
  POSTGRES_ROLE="$(setting POSTGRES_USER)"
  PROVIDER_NAME="$(setting KEYCLOAK_DB)"
  PROVIDER_NAME="${PROVIDER_NAME:-keycloak}"
  WITNESS=(-U "$POSTGRES_ROLE" -d "$(setting POSTGRES_DB)")
  PROVIDER=(-U "$POSTGRES_ROLE" -d "$PROVIDER_NAME")
  # shellcheck disable=SC2034
  SERVER=(-U "$POSTGRES_ROLE" -d postgres)
else
  # shellcheck disable=SC2034
  PG=()
  WITNESS=(-d "$(plain_url "${DATABASE_URL:?must be set}")")
  if [[ -z "${ONLY_WITNESS:-}" ]]; then
    PROVIDER_URL="$(plain_url "${WITNESS_IDENTITY_ADMIN_DATABASE_URL:?must be set}")"
    PROVIDER_NAME="${PROVIDER_URL##*/}"
    PROVIDER=(-d "$PROVIDER_URL")
    # shellcheck disable=SC2034
    SERVER=(-d "${PROVIDER_URL%/*}/postgres")
  fi
fi

# Reads its statements from stdin, so that nothing is quoted twice. `name=value`
# arguments are for :'name' in them.
ask() {
  local -a given=()
  local where="$1" one
  shift
  for one in "$@"; do given+=(-v "$one"); done
  local -n database="$where"
  "${PG[@]}" psql -XAtq -v ON_ERROR_STOP=1 "${database[@]}" ${given[@]+"${given[@]}"}
}

# Which certificate, whatever its file is called by then: the SHA-256 of its DER,
# as `openssl x509 -fingerprint -sha256` has it, in small letters without colons.
certificate_id() {
  openssl x509 -in "$1" -outform DER | sha256sum | cut -d' ' -f1
}

# record_backup <witness_backup|identity_backup> <id> <sha256> <certificate-id>
#
# In the table, whose trigger puts it into the security journal, and so into the
# archive. The backup right before an upgrade meets a schema that has no such
# table yet, or not all of it. It then goes into the journal by the same function
# and in the same words, the API that still runs sends it, and the migration
# fills the table from there. Without it, the one backup that an upgrade that
# goes wrong depends on could not be recovered.
#
# Says `recorded`, or why it can never be recovered: `not_enrolled` with the
# archive, or `too_old` a schema to know of one.
record_backup() {
  ask WITNESS kind="$1" id="$2" sha256="$3" certificate="$4" <<'SQL'
SELECT to_regclass('public.security_journal_state') IS NOT NULL AS journal,
  to_regclass('public.' || :'kind') IS NOT NULL AS known,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
    AND table_name = :'kind' AND column_name = 'certificate_sha256') AS complete,
  clock_timestamp() AS now \gset
\if :journal
  \if :complete
    INSERT INTO :"kind" (id, sha256, taken_at, certificate_sha256)
    VALUES (:'id', :'sha256', :'now', :'certificate');
  \else
    BEGIN;
    \if :known
      INSERT INTO :"kind" (id, sha256, taken_at) VALUES (:'id', :'sha256', :'now');
      -- First what this schema says of it, and then all of it: the last word counts.
      SET CONSTRAINTS ALL IMMEDIATE;
    \endif
    CREATE TEMP TABLE backup_before_upgrade
      (id uuid, sha256 text, taken_at timestamptz, certificate_sha256 text) ON COMMIT DROP;
    CREATE TRIGGER journal AFTER INSERT ON backup_before_upgrade FOR EACH ROW
      EXECUTE FUNCTION journal_change(:'kind', 'sha256', 'taken_at', 'certificate_sha256');
    INSERT INTO backup_before_upgrade VALUES (:'id', :'sha256', :'now', :'certificate');
    COMMIT;
  \endif
  SELECT CASE WHEN environment IS NULL THEN 'not_enrolled' ELSE 'recorded' END
  FROM security_journal_state;
\else
  SELECT 'too_old';
\endif
SQL
}

warn_unless_recorded() {
  case "$1" in
    recorded) ;;
    not_enrolled)
      echo "WARNING: this database is not enrolled with the security archive, so this one can never be recovered." >&2 ;;
    *) echo "WARNING: this database is from before there was a security archive, so this one can never be recovered." >&2 ;;
  esac
}

# decrypt_backup <private-key> <file>, to standard output. A key that is kept
# encrypted needs its passphrase: from WITNESS_BACKUP_KEY_PASSPHRASE_FILE, or
# typed in by whoever keeps it, who is not whoever keeps the key.
decrypt_backup() {
  local -a passphrase=()
  if [[ -n "${WITNESS_BACKUP_KEY_PASSPHRASE_FILE:-}" ]]; then
    passphrase=(-passin "file:${WITNESS_BACKUP_KEY_PASSPHRASE_FILE}")
  fi
  openssl cms -decrypt -binary -inform DER -inkey "$1" ${passphrase[@]+"${passphrase[@]}"} -in "$2"
}
