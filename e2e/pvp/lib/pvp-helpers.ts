import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import type { Page } from 'playwright';
import {
  encodePacked,
  keccak256,
  toBytes,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TestClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import {
  playPvp,
  type PvpActionInput,
  type PvpPlayResult,
  type PvpResult,
} from '../../../src/game/pvp.ts';
import { assert, pollUntil } from './assert.ts';
import {
  ACCOUNTS,
  findEventArg,
  FULL_ESCROW_ABI,
  FULL_USDC_ABI,
  makeWallet,
  mintUsdc,
  REPO_ROOT,
  signActionChoice,
  signRevealSeed,
} from './chain.ts';

export interface FixtureCase {
  name: string;
  matchId: string;
  sigNewer: Hex;
  sigOlder: Hex;
  actions: PvpActionInput[];
  draw: number[];
  result: PvpResult;
}

export interface HandsFixture {
  version: number;
  cases: FixtureCase[];
}

export function loadHandsFixture(): HandsFixture {
  const path = join(REPO_ROOT, 'fixtures/pvp/hands.json');
  if (!existsSync(path)) {
    throw new Error(`Missing ${path} — run "npx tsx scripts/pvp/gen-hands.ts" to generate fixtures.`);
  }
  return JSON.parse(readFileSync(path, 'utf8')) as HandsFixture;
}

export function deterministicAccount(label: string, index: number): PrivateKeyAccount {
  const key = keccak256(toBytes(`freebj:e2e:${label}:${index}`));
  return privateKeyToAccount(key);
}

export async function findSignersForOutcome(params: {
  label: string;
  chainId: number;
  escrow: Address;
  matchId: number;
  ticketNewer: number;
  ticketOlder: number;
  actions: readonly PvpActionInput[];
  predicate: (played: PvpPlayResult) => boolean;
  olderAccount?: PrivateKeyAccount;
  maxTries?: number;
}): Promise<{
  newerAccount: PrivateKeyAccount;
  olderAccount: PrivateKeyAccount;
  sigNewer: Hex;
  sigOlder: Hex;
  commitNewer: Hex;
  commitOlder: Hex;
  played: PvpPlayResult;
}> {
  const olderAccount = params.olderAccount ?? ACCOUNTS.alice;
  const olderReveal = await signRevealSeed(
    olderAccount,
    params.chainId,
    params.escrow,
    params.ticketOlder,
  );
  const maxTries = params.maxTries ?? 500;

  for (let i = 0; i < maxTries; i += 1) {
    const newerAccount = deterministicAccount(params.label, i);
    if (newerAccount.address.toLowerCase() === olderAccount.address.toLowerCase()) continue;
    const newerReveal = await signRevealSeed(
      newerAccount,
      params.chainId,
      params.escrow,
      params.ticketNewer,
    );
    try {
      const played = playPvp({
        matchId: String(params.matchId),
        sigNewer: newerReveal.signature,
        sigOlder: olderReveal.signature,
        actions: params.actions,
      });
      if (params.predicate(played)) {
        return {
          newerAccount,
          olderAccount,
          sigNewer: newerReveal.signature,
          sigOlder: olderReveal.signature,
          commitNewer: newerReveal.commit,
          commitOlder: olderReveal.commit,
          played,
        };
      }
    } catch {
      // Action sequence invalid for this deal (e.g. dealer natural when actions non-empty); keep searching.
    }
  }
  throw new Error(`Could not find deterministic signers for ${params.label} within ${maxTries} tries`);
}

export async function fundAnvilAccount(params: {
  testClient: TestClient;
  publicClient: PublicClient;
  chain: Chain;
  rpcUrl: string;
  usdc: Address;
  target: Address;
  usdcAmount: bigint;
}): Promise<void> {
  await params.testClient.setBalance({
    address: params.target,
    value: 10n * 10n ** 18n,
  });
  const minter = makeWallet(params.chain, params.rpcUrl, ACCOUNTS.alice);
  await mintUsdc(params.publicClient, minter, params.usdc, params.target, params.usdcAmount);
}

export async function buildSignedActions(params: {
  chainId: number;
  escrow: Address;
  matchId: bigint | number | string;
  sigNewer: Hex;
  sigOlder: Hex;
  newerAccount: PrivateKeyAccount;
  olderAccount: PrivateKeyAccount;
  actions: readonly PvpActionInput[];
}): Promise<{ seat: number; kind: number; sig: Hex }[]> {
  const played = playPvp({
    matchId: String(params.matchId),
    sigNewer: params.sigNewer,
    sigOlder: params.sigOlder,
    actions: params.actions,
  });

  const out: { seat: number; kind: number; sig: Hex }[] = [];
  for (let i = 0; i < params.actions.length; i += 1) {
    const act = params.actions[i]!;
    const vHash = played.visibleHashesBeforeAction[i]!;
    const signer = act.seat === 0 ? params.newerAccount : params.olderAccount;
    const { signature } = await signActionChoice({
      account: signer,
      chainId: params.chainId,
      escrow: params.escrow,
      matchId: params.matchId,
      nonce: i,
      seat: act.seat,
      kind: act.kind,
      visibleCardsHash: vHash,
    });
    out.push({
      seat: act.seat,
      kind: act.kind === 'stand' ? 0 : 1,
      sig: signature,
    });
  }
  return out;
}

export async function waitForTicketInDb(
  pvpPool: pg.Pool,
  ticketId: number,
  expectedStatus?: 'queued' | 'paired' | 'closed',
  timeoutMs = 20_000,
): Promise<{
  id: number;
  wallet: string;
  mode: string;
  invited_wallet: string | null;
  tier_units: string;
  status: string;
  match_id: string | null;
}> {
  return pollUntil(
    async () => {
      const res = await pvpPool.query<{
        id: number;
        wallet: string;
        mode: string;
        invited_wallet: string | null;
        tier_units: string;
        status: string;
        match_id: string | null;
      }>(
        'SELECT id, wallet, mode, invited_wallet, tier_units::text, status, match_id::text FROM tickets WHERE id = $1',
        [ticketId],
      );
      const row = res.rows[0];
      if (!row) return null;
      if (expectedStatus && row.status !== expectedStatus) return null;
      return row;
    },
    { timeoutMs, label: `ticket #${ticketId} status=${expectedStatus ?? 'any'}` },
  );
}

export async function waitForMatchInDb(
  pvpPool: pg.Pool,
  matchId: number,
  expectedStatus?: 'reveal' | 'acting' | 'ready' | 'settled' | 'refunded',
  timeoutMs = 25_000,
): Promise<{
  id: number;
  mode: string;
  status: string;
  ticket_newer: string;
  ticket_older: string;
  wallet_newer: string;
  wallet_older: string;
  result: string | null;
  fee_units: string | null;
  settle_tx: string | null;
}> {
  return pollUntil(
    async () => {
      const res = await pvpPool.query<{
        id: number;
        mode: string;
        status: string;
        ticket_newer: string;
        ticket_older: string;
        wallet_newer: string;
        wallet_older: string;
        result: string | null;
        fee_units: string | null;
        settle_tx: string | null;
      }>(
        `SELECT id, mode, status, ticket_newer::text, ticket_older::text, wallet_newer, wallet_older, result, fee_units::text, settle_tx
         FROM matches WHERE id = $1`,
        [matchId],
      );
      const row = res.rows[0];
      if (!row) return null;
      if (expectedStatus && row.status !== expectedStatus) return null;
      return row;
    },
    { timeoutMs, label: `match #${matchId} status=${expectedStatus ?? 'any'}` },
  );
}

export async function approveAndJoinQueue(params: {
  publicClient: PublicClient;
  walletClient: WalletClient;
  usdc: Address;
  escrow: Address;
  tier: bigint;
  commit: Hex;
}): Promise<{ ticketId: number }> {
  const account = params.walletClient.account;
  if (!account) throw new Error('WalletClient missing account');
  const approveHash = await params.walletClient.writeContract({
    account,
    chain: params.walletClient.chain,
    address: params.usdc,
    abi: FULL_USDC_ABI,
    functionName: 'approve',
    args: [params.escrow, params.tier],
  });
  await params.publicClient.waitForTransactionReceipt({ hash: approveHash });

  const joinHash = await params.walletClient.writeContract({
    account,
    chain: params.walletClient.chain,
    address: params.escrow,
    abi: FULL_ESCROW_ABI,
    functionName: 'join',
    args: [params.tier, params.commit],
  });
  const receipt = await params.publicClient.waitForTransactionReceipt({ hash: joinHash });
  const ticketId = findEventArg<bigint>(receipt, 'Queued', 'ticketId');
  return { ticketId: Number(ticketId) };
}

export function packCardIdsViem(cardIds: readonly number[]): Hex {
  if (cardIds.length === 0) return keccak256('0x');
  return keccak256(
    encodePacked(
      cardIds.map(() => 'uint16'),
      [...cardIds],
    ),
  );
}

export async function clickTestId(page: Page, testId: string, timeout = 25_000): Promise<void> {
  const loc = page.getByTestId(testId);
  await loc.waitFor({ state: 'visible', timeout });
  await page.waitForFunction(
    (id) => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (!(el instanceof HTMLButtonElement)) return false;
      return !el.disabled;
    },
    testId,
    { timeout },
  );
  await loc.click();
}

export async function connectAndLoginUi(page: Page): Promise<void> {
  await page.getByTestId('pvp-ready').waitFor({ state: 'visible', timeout: 25_000 });
  const deadline = Date.now() + 25_000;
  let waitedBoot = false;

  while (Date.now() < deadline) {
    if (await page.getByTestId('logout-button').isVisible().catch(() => false)) {
      return;
    }

    const loginBtn = page.getByTestId('login-primary');
    if (await loginBtn.isVisible().catch(() => false)) {
      if (await loginBtn.isEnabled().catch(() => false)) {
        await loginBtn.click({ timeout: 2_000 }).catch(() => undefined);
      }
      await new Promise((r) => setTimeout(r, 150));
      continue;
    }

    // Give boot()'s async eth_accounts + refreshAll() a brief chance to swap
    // the initial synchronous connect-primary render to login-primary/logout-button.
    if (!waitedBoot) {
      waitedBoot = true;
      await Promise.race([
        page.getByTestId('login-primary').waitFor({ state: 'visible', timeout: 500 }).catch(() => undefined),
        page.getByTestId('logout-button').waitFor({ state: 'visible', timeout: 500 }).catch(() => undefined),
      ]);
      continue;
    }

    const connectBtn = page.getByTestId('connect-primary');
    if (await connectBtn.isVisible().catch(() => false)) {
      if (await connectBtn.isEnabled().catch(() => false)) {
        await connectBtn.click({ timeout: 2_000 }).catch(() => undefined);
      }
      await new Promise((r) => setTimeout(r, 150));
      continue;
    }

    await new Promise((r) => setTimeout(r, 100));
  }

  const errText = (await page.getByTestId('error').innerText().catch(() => '')).trim();
  throw new Error(
    `connectAndLoginUi timed out waiting for logout-button${errText ? ` (UI error: ${errText})` : ''}`,
  );
}

export async function playStandoutMatchInPages(
  pageNewer: Page,
  pageOlder: Page,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  // Wait for both pages to reach match-screen and leave reveal phase (auto-reveal).
  await Promise.all([
    pageNewer.getByTestId('match-screen').waitFor({ state: 'visible', timeout: timeoutMs }),
    pageOlder.getByTestId('match-screen').waitFor({ state: 'visible', timeout: timeoutMs }),
  ]);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const statusN = (await pageNewer.getByTestId('match-status').innerText().catch(() => '')).trim().toLowerCase();
    const statusO = (await pageOlder.getByTestId('match-status').innerText().catch(() => '')).trim().toLowerCase();

    const doneN = statusN === 'ready' || statusN === 'settled';
    const doneO = statusO === 'ready' || statusO === 'settled';
    if (doneN && doneO) {
      return statusN;
    }

    // Check if manual reveal button appeared (if auto-reveal needed retry).
    for (const p of [pageNewer, pageOlder]) {
      const revealBtn = p.getByTestId('reveal-hand');
      if (await revealBtn.isVisible().catch(() => false)) {
        if (await revealBtn.isEnabled().catch(() => false)) {
          await revealBtn.click().catch(() => undefined);
        }
      }
    }

    // Click Stand on whichever page currently has pvp-stand visible & enabled.
    for (const p of [pageNewer, pageOlder]) {
      const standBtn = p.getByTestId('pvp-stand');
      if (await standBtn.isVisible().catch(() => false)) {
        if (await standBtn.isEnabled().catch(() => false)) {
          await standBtn.click().catch(() => undefined);
        }
      }
    }

    await new Promise((r) => setTimeout(r, 250));
  }

  const finalStatusN = (await pageNewer.getByTestId('match-status').innerText().catch(() => '')).trim();
  const finalStatusO = (await pageOlder.getByTestId('match-status').innerText().catch(() => '')).trim();
  const finalErrN = (await pageNewer.getByTestId('error').innerText().catch(() => '')).trim();
  const finalErrO = (await pageOlder.getByTestId('error').innerText().catch(() => '')).trim();
  throw new Error(
    `Timed out playing two-browser match to ready/settled (newer=${finalStatusN} err=${JSON.stringify(finalErrN)}; older=${finalStatusO} err=${JSON.stringify(finalErrO)})`,
  );
}

export async function assertMobileErgonomics(
  page: Page,
  buttonTestIds: readonly string[],
): Promise<void> {
  const metrics = await page.evaluate((ids) => {
    const overflow = {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
    const metaViewport =
      document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '';
    const buttons: Record<string, { width: number; height: number } | null> = {};
    for (const id of ids) {
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (!el) {
        buttons[id] = null;
      } else {
        const rect = el.getBoundingClientRect();
        buttons[id] = { width: rect.width, height: rect.height };
      }
    }
    const inputs = Array.from(document.querySelectorAll('input')).map((inp) => {
      const cs = window.getComputedStyle(inp);
      return {
        testId: inp.getAttribute('data-testid') ?? '',
        fontSize: Number.parseFloat(cs.fontSize),
        touchAction: cs.touchAction,
      };
    });
    return { overflow, metaViewport, buttons, inputs };
  }, buttonTestIds);

  assert(
    metrics.overflow.scrollWidth <= metrics.overflow.innerWidth + 1,
    `Horizontal overflow: scrollWidth=${metrics.overflow.scrollWidth} > innerWidth=${metrics.overflow.innerWidth}`,
  );
  assert(
    metrics.metaViewport.includes('viewport-fit=cover'),
    `Missing viewport-fit=cover in meta viewport: ${metrics.metaViewport}`,
  );
  for (const id of buttonTestIds) {
    const rect = metrics.buttons[id];
    assert(rect !== null && rect !== undefined, `Button [data-testid="${id}"] not found in DOM`);
    assert(
      rect.width >= 44 && rect.height >= 44,
      `Button [data-testid="${id}"] too small for touch: ${rect.width}x${rect.height}`,
    );
  }
  for (const inp of metrics.inputs) {
    assert(
      inp.fontSize >= 16,
      `Input ${inp.testId || '(unnamed)'} font-size ${inp.fontSize}px < 16px (causes iOS Safari auto-zoom)`,
    );
  }
}
