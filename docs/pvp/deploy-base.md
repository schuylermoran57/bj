# Deploying PvP Blackjack to Base Sepolia & Base

This guide takes PvP Blackjack from local Anvil (`31337`) to **Base Sepolia (`84532`)** (free testnet USDC + ETH) and outlines the checklist for **Base Mainnet (`8453`)**.

## 1. Canonical Network Parameters

| Network | Chain ID | Canonical Circle USDC | Explorer |
| --- | --- | --- | --- |
| Base Sepolia | `84532` | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | https://sepolia.basescan.org |
| Base Mainnet | `8453` | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | https://basescan.org |

> **Never deploy `MockUSDC` on a public network.** `contracts/script/DeployPvpPublic.s.sol` deploys only `Escrow`, refuses chain `31337`, verifies the USDC contract has bytecode and `decimals() == 6`, and accepts a separate `ESCROW_OWNER` (recommended: a Safe multisig) and `FEE_RECIPIENT`.

## 2. Prepare Wallets & Testnet Funds (Base Sepolia)

Use three separate addresses:
1. **Deployer EOA (`DEPLOYER_PRIVATE_KEY`)**: Funded with a small amount of Base Sepolia ETH for contract deployment gas.
2. **Escrow Owner (`ESCROW_OWNER`)**: Controls `pause()` / `unpause()` only (cannot sweep player funds). On mainnet, use a Safe multisig.
3. **Chain Worker Submitter (`PVP_SUBMITTER_KEY`)**: Dedicated low-balance hot wallet funded with small ETH to submit `lockPair()` and `settle()` transactions. **Never pass this key to the API container or `VITE_*` variables.**

Free Base Sepolia faucets:
- Base Sepolia ETH: Coinbase CDP / Alchemy / QuickNode faucets
- Base Sepolia USDC (native EIP-3009): https://faucet.circle.com (choose **Base Sepolia**)

## 3. Dry-Run & Deploy Escrow to Base Sepolia

Dry-run first (no transaction broadcast):

```bash
export BASE_SEPOLIA_RPC_URL="https://sepolia.base.org"   # or your Alchemy/QuickNode HTTPS RPC
export FEE_RECIPIENT="0xYourFeeWallet"
export ESCROW_OWNER="0xYourOwnerOrSafeWallet"

bash scripts/pvp/deploy-base-sepolia.sh --dry-run
```

Broadcast and verify on Basescan:

```bash
export DEPLOYER_PRIVATE_KEY="0x..."
export BASESCAN_API_KEY="your-basescan-key"

bash scripts/pvp/deploy-base-sepolia.sh --broadcast --verify
```

The script writes `contracts/broadcast/pvp-84532.json` (gitignored) with the deployed `escrow` address.

## 4. Configure `.env` for HTTPS Hosting (No `anvil` Service)

Set the following in `.env` on your host (do not commit `.env`):

```dotenv
NODE_ENV=production
COOKIE_SECURE=true
ADMIN_USERNAME=admin
ADMIN_PASSWORD=replace-with-strong-password

# Browser & CSP build-time constants (public only — never put private keys here)
VITE_PVP_CHAIN_ID=84532
VITE_PVP_RPC_URL=https://sepolia.base.org
VITE_PVP_ESCROW_ADDRESS=0xYourDeployedEscrowAddress
VITE_PVP_USDC_ADDRESS=0x036CbD53842c5426634e7929541eC2318f3dCF7e

# Server CSP origin + Worker config
PVP_CHAIN_ID=84532
PVP_RPC_URL=https://sepolia.base.org
PVP_WORKER_RPC_URL=https://base-sepolia.g.alchemy.com/v2/YOUR_KEY
PVP_ESCROW_ADDRESS=0xYourDeployedEscrowAddress
PVP_USDC_ADDRESS=0x036CbD53842c5426634e7929541eC2318f3dCF7e
PVP_SUBMITTER_KEY=0xDedicatedWorkerHotWalletKey
```

Start only `db`, `app`, and `chain` (skip `anvil`), and remove the public `54329:5432` Postgres port mapping before exposing to the internet:

```bash
docker compose up --build -d db app chain
```

Terminate TLS in front of `app` (`port 8080`) using Cloudflare Tunnel, Caddy, or Nginx so iOS Safari and MetaMask/Coinbase Wallet mobile browsers get HTTPS, secure cookies, and native `Share` / clipboard support.

## 5. Pre-Mainnet Checklist (Base `8453`)

- [ ] Independent smart-contract audit of `contracts/src/Escrow.sol` (including ERC-1271 `SignatureChecker`, EIP-3009 authorization flows, and settlement replay gas bounds).
- [ ] `ESCROW_OWNER` set to a multi-party Safe multisig.
- [ ] Submitter hot wallet balance alerts + RPC failover configured.
- [ ] Automated Postgres backups for `freebj_leaderboard`, `freebj_admin`, and `freebj_pvp`.
- [ ] Legal / jurisdictional review completed before enabling real-money wagering.
