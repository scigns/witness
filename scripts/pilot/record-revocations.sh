#!/usr/bin/env bash
set -euo pipefail
#
# Writes down which sign-ins, addresses, memberships and accounts have been
# taken away, as ids and hashes, so that restoring a backup cannot bring them
# back (docs/operations/DATABASE_RELEASE_GATES.md). What is revoked after the
# last record is lost with the database: run this often, from cron, and send
# the result to a place that does not go down with this host.
#
#   scripts/pilot/record-revocations.sh [destination-directory]   # ~/witness-revocations

cd "$(git rev-parse --show-toplevel)"

DESTINATION="${1:-$HOME/witness-revocations}"
COMPOSE=(docker compose --env-file "${WITNESS_ENV_FILE:-.env}"
  -f deployments/cloud-managed/docker-compose.pilot.yml)

mkdir -p "${DESTINATION}"
chmod 700 "${DESTINATION}"
umask 077

RECORD="${DESTINATION}/revocations-$(date -u +%Y%m%dT%H%M%SZ).json"
trap 'rm -f -- "${RECORD}.tmp"' EXIT
"${COMPOSE[@]}" exec -T api node dist/operations/record-revocations.js >"${RECORD}.tmp"
[[ -s "${RECORD}.tmp" ]] || { echo "The record is empty" >&2; exit 1; }
mv -- "${RECORD}.tmp" "${RECORD}"
echo "Wrote ${RECORD}"
