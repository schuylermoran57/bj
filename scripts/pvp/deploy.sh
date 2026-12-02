#!/usr/bin/env bash
# Deploy MockUSDC and PvP Escrow to local Anvil and verify on-chain wiring.
set -euo pipefail
source "$(cd "$(dirname "$0")/.." && pwd)/rps/common.sh"
require_anvil

SECOND=$(wallet "$BOB_KEY")

export PRIVATE_KEY="${PRIVATE_KEY:-$ALICE_KEY}"
export FEE_RECIPIENT="${FEE_RECIPIENT:-$SECOND}"
DEPLOYER=$(wallet "$PRIVATE_KEY")

mkdir -p "$CONTRACTS/broadcast"

(
  cd "$CONTRACTS"
  forge script script/DeployPvp.s.sol:DeployPvp \
    --rpc-url "$RPC" \
    --broadcast \
    --private-key "$PRIVATE_KEY"
)

JSON="$CONTRACTS/broadcast/pvp-local.json"
if [[ ! -f "$JSON" ]]; then
  echo "Missing $JSON after Forge script" >&2
  exit 1
fi

read -r USDC ESCROW FEE_OUT OWNER_OUT < <(node -e '
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (data.chainId !== 31337) {
  throw new Error(`Expected chainId 31337, got ${data.chainId}`);
}
if (!data.usdc || !data.escrow || !data.feeRecipient || !data.owner) {
  throw new Error("Incomplete pvp-local.json");
}
process.stdout.write(`${data.usdc} ${data.escrow} ${data.feeRecipient} ${data.owner}\n`);
' "$JSON")

echo "pvp-local.json usdc=$USDC escrow=$ESCROW"

on_chain_usdc=$(cast call --rpc-url "$RPC" "$ESCROW" "usdc()(address)" | tr -d '[:space:]')
on_chain_fee=$(cast call --rpc-url "$RPC" "$ESCROW" "feeRecipient()(address)" | tr -d '[:space:]')
on_chain_owner=$(cast call --rpc-url "$RPC" "$ESCROW" "owner()(address)" | tr -d '[:space:]')

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

assert_eq "$(lower "$on_chain_usdc")" "$(lower "$USDC")" "escrow usdc address"
assert_eq "$(lower "$on_chain_fee")" "$(lower "$FEE_RECIPIENT")" "escrow feeRecipient"
assert_eq "$(lower "$on_chain_fee")" "$(lower "$FEE_OUT")" "pvp-local.json feeRecipient"
assert_eq "$(lower "$on_chain_owner")" "$(lower "$OWNER_OUT")" "escrow owner"
assert_eq "$(lower "$on_chain_owner")" "$(lower "$DEPLOYER")" "escrow owner is deployer"

echo "PvP deploy passed on $RPC. Next: npm run pvp:env && npm run pvp:faucet"
