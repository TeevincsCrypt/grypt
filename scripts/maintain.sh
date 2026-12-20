#!/usr/bin/env bash
# Keeps a Grypt account live and its audit trail archived.
#
#   scripts/maintain.sh [days] [network]
#
# 1. extends the TTL of the WASM code, the contract instance and every
#    persistent record (approvers, delegations, usage, receipts, sessions)
#    to at least <days> from now (permissionless; the operator pays rent);
# 2. archives the labelled event timeline to deployments/<network>-timeline.json
#    so history survives the RPC's ~7-day event retention.
set -euo pipefail
DAYS="${1:-100}"
NETWORK="${2:-testnet}"
cd "$(dirname "$0")/.."
node scripts/extend-ttl.js --days "$DAYS" --network "$NETWORK"
node scripts/snapshot-history.js --network "$NETWORK"
