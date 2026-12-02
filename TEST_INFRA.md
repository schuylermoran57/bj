# PvP Blackjack E2E Test Infrastructure (`TEST_INFRA.md`)

## 1. Overview & Separation Contract

The `e2e/pvp/` suite is an **opaque-box, requirement-driven 4-tier end-to-end test suite** verifying all 17 PvP Blackjack features across every public boundary:
- Game engine exports (`src/game/pvp.ts`, `src/game/keccak.ts`) and shared fixture (`fixtures/pvp/hands.json`)
- Solidity smart contracts (`contracts/src/MockUSDC.sol`, `contracts/src/Escrow.sol`) deployed via Foundry (`DeployPvp.s.sol`) on an isolated Anvil (`31337`) node
- Dedicated Postgres database (`freebj_pvp` + `pvp_user` role alongside `freebj_leaderboard` & `freebj_admin`)
- Hono HTTP API (`src/app.ts`, `/api/health`, `/api/pvp/*`, `/`, `/admin`, `/rps`, `/pvp`)
- Standalone Chain Worker (`dist/chain-worker.mjs`) with advisory lock & log indexing
- Docker/Compose & production build packaging (`Dockerfile`, `docker-compose.yml`, `.env.example`, `readme.md`)
- Browser UI (`/pvp`, `/`, `/admin`, `/rps`) in headless Chromium (Playwright) with injected EIP-1193 providers and iPhone viewports (`390x844`, `375x667`)

### Vitest Isolation Rule
`vitest.config.ts` auto-discovers `**/*.{test,spec}.*`. Per `AGENTS.md`, `npm test` must never spawn Anvil or PvP E2E browser runs. Therefore:
- **Zero files inside `e2e/pvp/` are named `*.test.*` or `*.spec.*`.**
- The E2E suite is executed separately via:
  - `npm run pvp:e2e` / `npx tsx e2e/pvp/run.ts` (all tiers)
  - `npm run pvp:e2e -- --tier=1|2|3|4|all` / `npx tsx e2e/pvp/run.ts --tier=1|2|3|4|all`
  - `npm run pvp:e2e -- --list` / `npx tsx e2e/pvp/run.ts --list`

---

## 2. Feature Inventory & Coverage Matrix (17 Features)

| # | Feature | Tier 1 (Happy) | Tier 2 (Boundary/Error) | Tier 3 (Pairwise) | Tier 4 (Scenarios) |
|---|---------|----------------|-------------------------|-------------------|--------------------|
| 1 | Deterministic 6-deck shoe & deal (`F01`) | 5 | 5 | `T3-01` | `T4-01`, `T4-03` |
| 2 | Two-seat hand engine & rank rules (`F02`) | 5 | 5 | `T3-01`, `T3-07` | `T4-01`, `T4-03` |
| 3 | Shared fixture & unit tests (`F03`) | 5 | 5 | `T3-01` | `T4-03` |
| 4 | `MockUSDC` EIP-3009 support (`F04`) | 5 | 5 | `T3-02`, `T3-03`, `T3-20` | `T4-01`, `T4-10` |
| 5 | `Escrow` FIFO queue & pull payouts (`F05`) | 5 | 5 | `T3-02`, `T3-04`, `T3-05`, `T3-09`, `T3-10` | `T4-01`, `T4-04`, `T4-05`, `T4-06` |
| 6 | `Escrow` direct friend pairing (`F06`) | 5 | 5 | `T3-03`, `T3-04`, `T3-10`, `T3-19` | `T4-02`, `T4-09` |
| 7 | `freebj_pvp` DB, schema & healthcheck (`F07`) | 5 | 5 | `T3-05`, `T3-18` | `T4-08`, `T4-10` |
| 8 | On-chain `Escrow.settle` & `Settle.t.sol` (`F08`) | 5 | 5 | `T3-01`, `T3-08`, `T3-16`, `T3-19` | `T4-01`, `T4-02`, `T4-03` |
| 9 | Wallet session auth & pure-TS crypto (`F09`) | 5 | 5 | `T3-06`, `T3-13` | `T4-01`, `T4-02` |
| 10 | PvP HTTP API & integration tests (`F10`) | 5 | 5 | `T3-04`, `T3-06`, `T3-07`, `T3-08`, `T3-09`, `T3-14`, `T3-18` | `T4-01`, `T4-02`, `T4-05`, `T4-09` |
| 11 | Local Anvil, PvP deploy & faucet (`F11`) | 5 | 5 | `T3-11`, `T3-20` | `T4-10` |
| 12 | Chain worker (`indexer`, `submit`, bundle) (`F12`) | 5 | 5 | `T3-04`, `T3-05`, `T3-08`, `T3-10`, `T3-12`, `T3-15`, `T3-18`, `T3-19` | `T4-01`, `T4-02`, `T4-04`, `T4-06`, `T4-08` |
| 13 | Docker Compose, Dockerfile, env & README (`F13`) | 5 | 5 | `T3-12`, `T3-17` | `T4-08` |
| 14 | `/pvp` Vite entry, CSP & `VITE_PVP_*` (`F14`) | 5 | 5 | `T3-11`, `T3-13`, `T3-17` | `T4-07`, `T4-10` |
| 15 | `/pvp` gameplay & EIP-3009 flow (`F15`) | 5 | 5 | `T3-13`, `T3-15`, `T3-16` | `T4-01`, `T4-03`, `T4-04`, `T4-05`, `T4-06` |
| 16 | `/pvp` direct pairing & iPhone QR/Share UX (`F16`) | 5 | 5 | `T3-14` | `T4-02`, `T4-07`, `T4-09` |
| 17 | Opaque-box E2E & regression isolation (`F17`) | 5 | 5 | `T3-17`, `T3-20` | `T4-10` |
| **Total** | **17 Features** | **85** | **85** | **20** | **10** |

**Total Cases**: **200** across 4 Tiers (exceeding minimums: Tier 1 >= 85, Tier 2 >= 85, Tier 3 >= 17, Tier 4 >= 8).

---

## 3. Port, Process, Broadcast & DB Isolation

| Resource | Strategy | Cleanup Guarantee |
|---|---|---|
| Postgres (`postgres:16-alpine`) | Ephemeral `@testcontainers/postgresql` container initialized with `docker/initdb/01-databases.sh` SQL (`leaderboard_user`, `admin_user`, `pvp_user` + `REVOKE ALL FROM PUBLIC`) | `container.stop()` in `finally` |
| Anvil (Chain `31337`) | Dynamically allocated free localhost TCP port (`net.createServer` port `0` probe) | `SIGTERM` + `SIGKILL` fallback in `finally` |
| Hono API (`createApp`) | `@hono/node-server` bound to `127.0.0.1` on `port: 0` | `server.close()` in `finally` |
| Vite / Static Build | Built with test `VITE_PVP_*` vars; `.env.local` and `.env` backed up if present and restored cleanly | Restored in `finally` & `SIGINT`/`SIGTERM` |
| Broadcast Files | `contracts/broadcast/pvp-local.json` and `contracts/broadcast/local.json` backed up before any script/deploy | Byte-identical restore or unlink if absent in `finally` & `SIGINT`/`SIGTERM` |
| Chain Worker | Child `node dist/chain-worker.mjs` with `PVP_*` pointed at ephemeral Postgres + Anvil (`PVP_WORKER_POLL_MS=200`) | `SIGTERM` + `SIGKILL` in `finally`; captures logs on failure |
| Playwright Browsers | Headless Chromium with isolated `BrowserContext`s per wallet (`Alice`, `Bob`, `Charlie`, `Dan`) & injected EIP-1193 `window.ethereum` bridge | `context.close()` / `browser.close()` in `finally` |

---

## 4. Runner CLI & Pass/Fail Semantics

```bash
# List all 200 cases without booting external daemons
npm run pvp:e2e -- --list
# (equivalent: npx tsx e2e/pvp/run.ts --list)

# Run individual tiers or the full suite
npm run pvp:e2e -- --tier=1
npm run pvp:e2e -- --tier=2
npm run pvp:e2e -- --tier=3
npm run pvp:e2e -- --tier=4
npm run pvp:e2e -- --tier=all

# Optional filters & reporting
npx tsx e2e/pvp/run.ts --tier=1 --feature=6
npx tsx e2e/pvp/run.ts --grep=direct
npx tsx e2e/pvp/run.ts --skip-build
npx tsx e2e/pvp/run.ts --json-report=e2e-report.json
```

### Pass/Fail & Skip Semantics
- Each test prints `[PASS]`, `[FAIL]`, or `[SKIP]` with case ID, tier, feature, duration, and failure diagnostic.
- **Zero silent skips**: All external-daemon sub-suites run genuinely by default and fail loudly on any error. `[SKIP]` occurs **only** when explicitly requested via environment flag (`PVP_E2E_SKIP_DOCKER=1`, `PVP_E2E_SKIP_ANVIL=1`, or `PVP_E2E_SKIP_BROWSER=1`).
- Exit code is `0` **only** when `failed === 0` (and at least 1 test matched when not `--list`).
- Summary table reports per-tier `Passed / Failed / Skipped / Total` counts and coverage threshold check (`T1 >= 85`, `T2 >= 85`, `T3 >= 20`, `T4 >= 10`).

---

## 5. Suite Layout (`e2e/pvp/`)

- `e2e/pvp/run.ts` — CLI entrypoint (`--tier`, `--list`, `--feature`, `--grep`, `--skip-build`, `--json-report`), coverage matrix validator, and guaranteed teardown/broadcast restore
- `e2e/pvp/lib/registry.ts` — Test case registry, `SkipTestError`, and skip-env checks
- `e2e/pvp/lib/assert.ts` — Strict opaque-box assertions, revert error matching, and `pollUntil`
- `e2e/pvp/lib/chain.ts` — Ephemeral Anvil lifecycle, `DeployPvp` + `FileBackup`, EIP-3009 / reveal / action signers, and time travel
- `e2e/pvp/lib/db.ts` — Ephemeral `@testcontainers/postgresql` 3-DB / 3-role initialization (`01-databases.sh` parity)
- `e2e/pvp/lib/http.ts` — Ephemeral Hono server and cookie-aware `CookieHttpClient`
- `e2e/pvp/lib/wallet.ts` — Playwright iPhone contexts, `navigator.share`/clipboard spies, and EIP-1193 `window.ethereum` bridge
- `e2e/pvp/lib/pvp-helpers.ts` — Deterministic outcome search, DB polling helpers, and mobile ergonomics checks
- `e2e/pvp/lib/harness.ts` — Singleton lifecycle coordinator (`ensureDb`, `ensureAnvil`, `ensureDeployed`, `ensureBuiltWeb`, `ensureBuiltWorker`, `ensureHttp`, `ensureBrowser`, `startWorker`, `teardown`)
- `e2e/pvp/tiers/tier1.ts` — 85 Tier 1 happy-path feature coverage tests (`5`/feature × 17)
- `e2e/pvp/tiers/tier2.ts` — 85 Tier 2 boundary & error-path tests (`5`/feature × 17)
- `e2e/pvp/tiers/tier3.ts` — 20 Tier 3 cross-feature pairwise combination tests
- `e2e/pvp/tiers/tier4.ts` — 10 Tier 4 full multi-actor real-world application scenarios

