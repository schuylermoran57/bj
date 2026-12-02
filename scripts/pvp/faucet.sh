#!/usr/bin/env bash
# Mint 100,000 MockUSDC (100000000000 units) on local Anvil to passed addresses or default test accounts.
set -euo pipefail
source "$(cd "$(dirname "$0")/.." && pwd)/rps/common.sh"
require_anvil

JSON="$CONTRACTS/broadcast/pvp-local.json"
if [[ ! -f "$JSON" ]]; then
  echo "Missing $JSON. Run npm run pvp:deploy first." >&2
  exit 1
fi

USDC=$(node -e '
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (data.chainId !== 31337) {
  throw new Error(`Expected chainId 31337, got ${data.chainId}`);
}
if (!data.usdc || !data.escrow) {
  throw new Error("Incomplete pvp-local.json");
}
process.stdout.write(data.usdc);
' "$JSON")

code=$(cast code --rpc-url "$RPC" "$USDC" | tr -d '[:space:]')
if [[ -z "$code" || "$code" == "0x" ]]; then
  echo "No contract code at MockUSDC $USDC on $RPC. Run npm run pvp:deploy first." >&2
  exit 1
fi

MINT_AMOUNT="100000000000"

if [[ "$#" -gt 0 ]]; then
  TARGETS=("$@")
else
  TARGETS=(
    "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
    "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
    "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
  )
fi

mint_ok() {
  local to="$1"
  local out err
  err=$(mktemp)
  if ! out=$(cast send --json --rpc-url "$RPC" --private-key "$ALICE_KEY" "$USDC" "mint(address,uint256)" "$to" "$MINT_AMOUNT" 2>"$err"); then
    echo "FAIL mint to $to" >&2
    cat "$err" >&2
    rm -f "$err"
    exit 1
  fi
  rm -f "$err"
  if ! node -e '
const d = JSON.parse(process.argv[1]);
const s = d.status;
if (s !== "0x1" && s !== 1 && s !== "1") {
  process.exit(1);
}
' "$out"; then
    echo "FAIL mint to $to: transaction mined with non-success status" >&2
    exit 1
  fi
}

for addr in "${TARGETS[@]}"; do
  if [[ ! "$addr" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
    echo "Invalid Ethereum address: $addr" >&2
    exit 1
  fi

  before=$(call_uint "$USDC" "balanceOf(address)(uint256)" "$addr")
  mint_ok "$addr"
  after=$(call_uint "$USDC" "balanceOf(address)(uint256)" "$addr")

  node -e '
const before = BigInt(process.argv[1]);
const after = BigInt(process.argv[2]);
const expected = before + BigInt(process.argv[3]);
if (after !== expected) {
  throw new Error(`Balance mismatch: got ${after}, expected ${expected}`);
}
' "$before" "$after" "$MINT_AMOUNT"

  echo "ok  minted $MINT_AMOUNT MockUSDC units (100,000 USDC) to $addr (balance=$after)"
done
