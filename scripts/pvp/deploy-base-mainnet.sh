#!/usr/bin/env bash
# Deploy PvP Escrow to Base Mainnet (chainId 8453) against canonical Circle Base USDC.
# Defaults to dry-run simulation; pass --broadcast to submit on-chain, and --verify to verify on Basescan.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CONTRACTS="$ROOT/contracts"

RPC_URL="${BASE_MAINNET_RPC_URL:-https://mainnet.base.org}"
USDC_ADDRESS="${USDC_ADDRESS:-0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913}"
BROADCAST=0
VERIFY=0

for arg in "$@"; do
  case "$arg" in
    --broadcast) BROADCAST=1 ;;
    --verify) VERIFY=1 ;;
    --dry-run) BROADCAST=0 ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--dry-run | --broadcast] [--verify]" >&2
      exit 1
      ;;
  esac
done

require_env() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    echo "Missing required environment variable: $name" >&2
    exit 1
  fi
}

require_env FEE_RECIPIENT
require_env ESCROW_OWNER
if [[ "$BROADCAST" -eq 1 ]]; then
  require_env DEPLOYER_PRIVATE_KEY
fi
if [[ "$VERIFY" -eq 1 ]]; then
  require_env BASESCAN_API_KEY
fi

chain_id="$(cast chain-id --rpc-url "$RPC_URL" | tr -d '[:space:]')"
if [[ "$chain_id" != "8453" ]]; then
  echo "Expected Base Mainnet chainId 8453 from $RPC_URL, got $chain_id" >&2
  exit 1
fi

export USDC_ADDRESS FEE_RECIPIENT ESCROW_OWNER

ARGS=(
  script/DeployPvpPublic.s.sol:DeployPvpPublic
  --rpc-url "$RPC_URL"
)

if [[ "$BROADCAST" -eq 1 ]]; then
  ARGS+=(--broadcast --private-key "$DEPLOYER_PRIVATE_KEY")
fi

if [[ "$VERIFY" -eq 1 ]]; then
  ARGS+=(--verify --etherscan-api-key "$BASESCAN_API_KEY")
fi

mkdir -p "$CONTRACTS/broadcast"
echo "Running DeployPvpPublic on Base Mainnet (broadcast=$BROADCAST verify=$VERIFY)..."
(
  cd "$CONTRACTS"
  forge script "${ARGS[@]}"
)

if [[ "$BROADCAST" -eq 1 ]]; then
  JSON="$CONTRACTS/broadcast/pvp-8453.json"
  echo "Deployment record written to $JSON"
  cat "$JSON"
  echo ""
fi
