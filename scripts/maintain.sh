#!/usr/bin/env bash
# Extends the TTL of a Grypt account's contract instance and code entries.
# Permissionless: anyone may pay to keep the account live. Persistent records
# are extended automatically whenever they are used.
#
#   scripts/maintain.sh [ledgers-to-extend] [network]
set -euo pipefail
LEDGERS="${1:-120960}"   # ~7 days
NETWORK="${2:-testnet}"
DEPLOY="$(dirname "$0")/../deployments/${NETWORK}.json"
ID=$(node -e "console.log(require('$DEPLOY').contractId)")
HASH=$(node -e "console.log(require('$DEPLOY').wasmHash)")
KEYSTORE="${GRYPT_KEYSTORE:-$(dirname "$0")/../.grypt/keystore.json}"
SOURCE="${GRYPT_SOURCE:-$(node -e "console.log(require(require('path').resolve('$KEYSTORE')).operator)")}"
stellar contract extend --id "$ID" --ledgers-to-extend "$LEDGERS" --durability persistent --source "$SOURCE" --network "$NETWORK"
stellar contract extend --wasm-hash "$HASH" --ledgers-to-extend "$LEDGERS" --durability persistent --source "$SOURCE" --network "$NETWORK"
