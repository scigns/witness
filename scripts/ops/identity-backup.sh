#!/usr/bin/env bash
set -euo pipefail
#
# Backs up the identity provider: Keycloak's accounts, credentials, the ids that
# Witness knows them by, and its realms, clients and keys. It never touches the
# disk unencrypted. Whoever has WITNESS_BACKUP_CERTIFICATE can encrypt; only the
# private key that belongs to it, which is kept off this host, can decrypt.
#
# What was written is then recorded in Witness's own database, and so in the
# security archive, with the certificate it is encrypted for. identity-restore.sh accepts nothing else.
#
#   scripts/ops/identity-backup.sh <destination-directory>
#
# See identity-common.sh for how it finds the databases, and
# docs/operations/IDENTITY_PROVIDER_RECOVERY.md for the certificate.

DESTINATION="${1:?usage: $0 <destination-directory>}"
# shellcheck source=scripts/ops/identity-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/identity-common.sh"

CERTIFICATE="$(setting WITNESS_BACKUP_CERTIFICATE)"
if [[ -z "$CERTIFICATE" ]] || ! openssl x509 -in "$CERTIFICATE" -noout -checkend 0 >/dev/null 2>&1; then
  echo "WITNESS_BACKUP_CERTIFICATE must be the file of a certificate that is still valid. An" >&2
  echo "identity provider's backup holds everybody's credentials, so none is made without." >&2
  exit 1
fi

mkdir -p "$DESTINATION"
chmod 700 "$DESTINATION"
umask 077
ARCHIVE="${DESTINATION}/keycloak-$(date -u +%Y%m%dT%H%M%SZ).dump.cms"
[[ ! -e "$ARCHIVE" ]] || { echo "$ARCHIVE exists already" >&2; exit 1; }
trap 'rm -f -- "${ARCHIVE}.tmp"' EXIT

ID="$(ask WITNESS <<<'SELECT gen_random_uuid()')"
# In the copy itself, so that it says later which one it is. One from before the
# enrolment can only say so where the provider was held (hold-identity.js).
KIND=""
for one in hold state; do
  if [[ "$(ask PROVIDER <<<"SELECT to_regclass('witness_identity.${one}') IS NOT NULL")" == t ]]; then
    marked="$(ask PROVIDER id="$ID" <<<"UPDATE witness_identity.${one} SET backup_id = :'id' RETURNING 1")"
    [[ -z "$marked" ]] || KIND="$one"
  fi
done

"${PG[@]}" pg_dump "${PROVIDER[@]}" --format=custom --no-privileges </dev/null |
  openssl cms -encrypt -binary -stream -aes-256-gcm -outform DER -recip "$CERTIFICATE" \
    >"${ARCHIVE}.tmp"
[[ -s "${ARCHIVE}.tmp" ]] || { echo "The backup is empty" >&2; exit 1; }

SHA256="$(sha256sum "${ARCHIVE}.tmp" | cut -d' ' -f1)"
CERTIFICATE_ID="$(certificate_id "$CERTIFICATE")"
RECORDED="$(record_backup identity_backup "$ID" "$SHA256" "$CERTIFICATE_ID")"
mv -- "${ARCHIVE}.tmp" "$ARCHIVE"
(cd "$DESTINATION" && printf '%s  %s\n' "$SHA256" "$(basename "$ARCHIVE")" >"$(basename "$ARCHIVE").sha256")

echo "Wrote ${ARCHIVE} ($(du -h "$ARCHIVE" | cut -f1)), encrypted"
echo "Checksum ${ARCHIVE}.sha256"
echo "Encrypted for certificate ${CERTIFICATE_ID}"
warn_unless_recorded "$RECORDED"
case "$KIND" in
  state) ;;
  hold)
    echo "The identity provider is held, and not enrolled yet. This one can be recovered if it is enrolled now, and not if the hold is given up." ;;
  *)
    echo "WARNING: the identity provider is not enrolled yet. Once it is, this one can no longer be recovered." >&2 ;;
esac
