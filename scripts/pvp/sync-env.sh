#!/usr/bin/env bash
# Write public PvP addresses to .env.local and non-secret worker/CSP config to .env.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
JSON="$ROOT/contracts/broadcast/pvp-local.json"
RPC="${RPC:-http://127.0.0.1:8545}"
ENV_LOCAL="$ROOT/.env.local"
SERVER_ENV="$ROOT/.env"

if [[ ! -f "$JSON" ]]; then
  echo "Missing $JSON. Run npm run pvp:deploy first." >&2
  exit 1
fi

ROOT="$ROOT" JSON="$JSON" RPC="$RPC" ENV_LOCAL="$ENV_LOCAL" SERVER_ENV="$SERVER_ENV" node - <<'NODE'
const fs = require("node:fs");

function upsertEnv(filePath, updates) {
  const existing = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, "utf8").split(/\r?\n/)
    : [];
  const seen = new Set();
  const out = [];

  for (const line of existing) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (match && Object.prototype.hasOwnProperty.call(updates, match[1])) {
      const key = match[1];
      if (!seen.has(key)) {
        out.push(`${key}=${updates[key]}`);
        seen.add(key);
      }
      continue;
    }
    out.push(line);
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) {
      out.push(`${key}=${value}`);
    }
  }

  const trimmed = out.join("\n").replace(/\n+$/, "");
  fs.writeFileSync(filePath, `${trimmed}\n`, "utf8");
}

const data = JSON.parse(fs.readFileSync(process.env.JSON, "utf8"));
if (!data.chainId || !data.usdc || !data.escrow) {
  throw new Error("Invalid pvp-local.json: missing chainId, usdc, or escrow");
}

const rpc = process.env.RPC;
const chainId = String(data.chainId);

const viteVars = {
  VITE_PVP_CHAIN_ID: chainId,
  VITE_PVP_RPC_URL: rpc,
  VITE_PVP_ESCROW_ADDRESS: data.escrow,
  VITE_PVP_USDC_ADDRESS: data.usdc,
};

upsertEnv(process.env.ENV_LOCAL, viteVars);
console.log(`wrote ${process.env.ENV_LOCAL}`);
for (const [key, value] of Object.entries(viteVars)) {
  console.log(`  ${key}=${value}`);
}

const pvpVars = {
  PVP_CHAIN_ID: chainId,
  PVP_RPC_URL: rpc,
  PVP_ESCROW_ADDRESS: data.escrow,
  PVP_USDC_ADDRESS: data.usdc,
};

const serverEnv = process.env.SERVER_ENV;
if (fs.existsSync(serverEnv)) {
  upsertEnv(serverEnv, pvpVars);
  console.log(`updated ${serverEnv} (without PVP_SUBMITTER_KEY)`);
  for (const [key, value] of Object.entries(pvpVars)) {
    console.log(`  ${key}=${value}`);
  }
} else {
  console.log("Left .env alone because it does not exist. Copy .env.example to .env first if needed.");
  console.log("Pass PVP_SUBMITTER_KEY only to the worker / Compose chain service, never to the API.");
}
NODE
