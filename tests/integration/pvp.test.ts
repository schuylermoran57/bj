import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  defineChain,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  keccak256,
  parseAbiParameters,
  RawContractError,
  toHex,
  zeroHash,
  type Account,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import {
  formatPvpSiweMessage,
  randomSiweNonce,
  type PvpSiweFields,
} from '../../src/auth/siwe-message.ts';
import { ESCROW_ABI, ESCROW_EVENTS, indexOnce } from '../../src/chain/indexer.ts';
import { submitLockPairs, submitSettles } from '../../src/chain/submit.ts';
import {
  computeActionStructHash,
  formatRevealMessage,
  playPvp,
  PVP_TIER_UNITS,
  type PvpActionKind,
  type PvpPlayResult,
  type PvpPublicState,
  type PvpSeat,
} from '../../src/game/pvp.ts';
import {
  closePools,
  cookieHeader,
  getPools,
  login,
  makeApp,
  openSession,
  send,
} from '../support.ts';

const CHAIN_ID = 31337;
const CONTRACT = '0x1111111111111111111111111111111111111111';
const CONTRACT_2 = '0x2222222222222222222222222222222222222222';
const TIER_20 = 20_000_000;
const TIER_50 = 50_000_000;
const ZERO_COMMIT = '0x0000000000000000000000000000000000000000000000000000000000000001';

const alice = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const bob = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
);
const carol = privateKeyToAccount(
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
);

async function pvpLogin(
  app: ReturnType<typeof makeApp>,
  account: PrivateKeyAccount,
  overrides?: {
    issuedAt?: string;
    message?: string;
    signer?: PrivateKeyAccount;
    address?: string;
    signature?: Hex;
  },
): Promise<{ response: Response; json: Record<string, unknown> | null; cookie: string | null }> {
  const issuedAt = overrides?.issuedAt ?? new Date().toISOString();
  const message = overrides?.message ?? `freebj:pvp:login\n${issuedAt}`;
  const signer = overrides?.signer ?? account;
  const signature = overrides?.signature ?? (await signer.signMessage({ message }));
  const { response, json } = await send(app, '/api/pvp/session', {
    address: overrides?.address ?? account.address,
    message,
    signature,
    issuedAt,
  });
  const cookie = response.ok ? cookieHeader(response) : null;
  return { response, json, cookie };
}

async function insertTicket(
  pvp: pg.Pool,
  opts: {
    id: number;
    wallet: string;
    mode?: 'queue' | 'direct';
    invitedWallet?: string | null;
    tierUnits?: number;
    commitHash?: string;
    queueIndex?: number;
    status?: 'queued' | 'paired' | 'closed';
    matchId?: number | null;
    chainId?: number;
    contract?: string;
  },
): Promise<void> {
  await pvp.query(
    `INSERT INTO tickets (
       chain_id, contract, id, wallet, mode, invited_wallet, tier_units,
       commit_hash, queue_index, status, join_tx, match_id, queued_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())`,
    [
      opts.chainId ?? CHAIN_ID,
      (opts.contract ?? CONTRACT).toLowerCase(),
      opts.id,
      opts.wallet.toLowerCase(),
      opts.mode ?? 'queue',
      opts.invitedWallet ? opts.invitedWallet.toLowerCase() : null,
      opts.tierUnits ?? TIER_20,
      (opts.commitHash ?? ZERO_COMMIT).toLowerCase(),
      opts.queueIndex ?? opts.id,
      opts.status ?? 'queued',
      `0x${opts.id.toString(16).padStart(64, '0')}`,
      opts.matchId ?? null,
    ],
  );
}

async function seedPairedMatch(
  pvp: pg.Pool,
  opts: {
    matchId: number;
    mode?: 'queue' | 'direct';
    tierUnits?: number;
    newerAccount: PrivateKeyAccount;
    olderAccount: PrivateKeyAccount;
    ticketNewerId: number;
    ticketOlderId: number;
    status?: 'reveal' | 'acting' | 'ready' | 'settled' | 'refunded';
    refundOffsetSeconds?: number;
    chainId?: number;
    contract?: string;
  },
): Promise<{ sigNewer: Hex; sigOlder: Hex; commitNewer: Hex; commitOlder: Hex }> {
  const chainId = opts.chainId ?? CHAIN_ID;
  const contract = (opts.contract ?? CONTRACT).toLowerCase();
  const tierUnits = opts.tierUnits ?? TIER_20;
  const mode = opts.mode ?? 'queue';

  const sigNewer = await opts.newerAccount.signMessage({
    message: formatRevealMessage(chainId, contract, opts.ticketNewerId),
  });
  const sigOlder = await opts.olderAccount.signMessage({
    message: formatRevealMessage(chainId, contract, opts.ticketOlderId),
  });
  const commitNewer = keccak256(sigNewer);
  const commitOlder = keccak256(sigOlder);

  await insertTicket(pvp, {
    chainId,
    contract,
    id: opts.ticketOlderId,
    wallet: opts.olderAccount.address,
    mode,
    invitedWallet: mode === 'direct' ? opts.newerAccount.address : null,
    tierUnits,
    commitHash: commitOlder,
    queueIndex: mode === 'direct' ? 0 : opts.ticketOlderId,
    status: 'paired',
    matchId: opts.matchId,
  });

  await insertTicket(pvp, {
    chainId,
    contract,
    id: opts.ticketNewerId,
    wallet: opts.newerAccount.address,
    mode,
    invitedWallet: null,
    tierUnits,
    commitHash: commitNewer,
    queueIndex: mode === 'direct' ? 0 : opts.ticketNewerId,
    status: 'paired',
    matchId: opts.matchId,
  });

  const refundOffset = opts.refundOffsetSeconds ?? 600;
  await pvp.query(
    `INSERT INTO matches (
       chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older,
       wallet_newer, wallet_older, status, seat_to_act, refund_after, state_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, now() + ($11::int * interval '1 second'), '{}'::jsonb)`,
    [
      chainId,
      contract,
      opts.matchId,
      mode,
      tierUnits,
      opts.ticketNewerId,
      opts.ticketOlderId,
      opts.newerAccount.address.toLowerCase(),
      opts.olderAccount.address.toLowerCase(),
      opts.status ?? 'reveal',
      refundOffset,
    ],
  );

  return { sigNewer, sigOlder, commitNewer, commitOlder };
}

async function signRevealsForTicketPair(
  newerAccount: PrivateKeyAccount,
  olderAccount: PrivateKeyAccount,
  ticketNewerId: number,
  ticketOlderId: number,
  chainId = CHAIN_ID,
  contract = CONTRACT,
): Promise<{ sigNewer: Hex; sigOlder: Hex }> {
  const sigNewer = await newerAccount.signMessage({
    message: formatRevealMessage(chainId, contract, ticketNewerId),
  });
  const sigOlder = await olderAccount.signMessage({
    message: formatRevealMessage(chainId, contract, ticketOlderId),
  });
  return { sigNewer, sigOlder };
}

function findMatchIdFor(
  sigNewer: Hex,
  sigOlder: Hex,
  predicate: (matchId: number, initial: PvpPlayResult) => boolean,
): { matchId: number; initial: PvpPlayResult } {
  for (let matchId = 1; matchId <= 5000; matchId += 1) {
    const initial = playPvp({
      matchId: String(matchId),
      sigNewer,
      sigOlder,
      actions: [],
    });
    if (predicate(matchId, initial)) {
      return { matchId, initial };
    }
  }
  throw new Error('Could not find matching deterministic matchId within 5000 iterations');
}

async function signPvpAction(
  account: PrivateKeyAccount,
  params: {
    matchId: number;
    nonce: number;
    seat: PvpSeat;
    kind: PvpActionKind;
    visibleCardsHash: string;
    chainId?: number;
    contract?: string;
  },
): Promise<Hex> {
  const structHash = computeActionStructHash({
    chainId: params.chainId ?? CHAIN_ID,
    escrowAddress: params.contract ?? CONTRACT,
    matchId: String(params.matchId),
    nonce: params.nonce,
    seat: params.seat,
    kind: params.kind,
    visibleCardsHash: params.visibleCardsHash,
  });
  return account.signMessage({ message: { raw: structHash } });
}

describe('PvP HTTP API against postgres', () => {
  beforeEach(async () => {
    const pools = await getPools();
    await pools.pvp.query(
      'TRUNCATE TABLE actions, reveals, claims, matches, tickets, pvp_sessions, chain_logs, chain_cursors',
    );
  });

  afterAll(async () => {
    await closePools();
  });

  describe('1. Session authentication & cookie isolation', () => {
    it('accepts EIP-4361 (SIWE) login bound to this host and rejects other domains or addresses', async () => {
      const pools = await getPools();
      const app = makeApp(pools);
      const siwe = (o: Partial<PvpSiweFields> & { issuedAt: string }) =>
        formatPvpSiweMessage({
          domain: 'localhost',
          address: getAddress(alice.address),
          uri: 'http://localhost',
          chainId: CHAIN_ID,
          nonce: randomSiweNonce(),
          ...o,
        });

      const issuedAt = new Date().toISOString();
      const ok = await pvpLogin(app, alice, { issuedAt, message: siwe({ issuedAt }) });
      expect(ok.response.status).toBe(200);
      expect(ok.json?.wallet).toBe(alice.address.toLowerCase());
      expect(ok.cookie).toBeTruthy();

      const phishing = await pvpLogin(app, alice, {
        issuedAt,
        message: siwe({ issuedAt, domain: 'evil.example', uri: 'https://evil.example' }),
      });
      expect(phishing.response.status).toBe(401);

      const uriMismatch = await pvpLogin(app, alice, {
        issuedAt,
        message: siwe({ issuedAt, uri: 'https://evil.example' }),
      });
      expect(uriMismatch.response.status).toBe(401);

      const otherAddress = await pvpLogin(app, alice, {
        issuedAt,
        message: siwe({ issuedAt, address: getAddress(bob.address) }),
      });
      expect(otherAddress.response.status).toBe(401);

      const tsMismatch = await pvpLogin(app, alice, {
        issuedAt,
        message: siwe({ issuedAt: new Date(Date.now() - 1000).toISOString() }),
      });
      expect(tsMismatch.response.status).toBe(401);

      const stale = new Date(Date.now() - 6 * 60 * 1000).toISOString();
      const expired = await pvpLogin(app, alice, { issuedAt: stale, message: siwe({ issuedAt: stale }) });
      expect(expired.response.status).toBe(401);
    });

    it('rejects bad login signatures, wrong messages, and expired/malformed issuedAt with 401', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      // Signer mismatch
      const wrongSigner = await pvpLogin(app, alice, { signer: bob });
      expect(wrongSigner.response.status).toBe(401);
      expect(wrongSigner.response.headers.get('set-cookie')).toBeNull();

      // Corrupted signature (flip first byte of r so recovery never accidentally matches)
      const issuedAt = new Date().toISOString();
      const validSig = await alice.signMessage({ message: `freebj:pvp:login\n${issuedAt}` });
      const flippedFirstByte = (Number.parseInt(validSig.slice(2, 4), 16) ^ 0xff)
        .toString(16)
        .padStart(2, '0');
      const flipped = `0x${flippedFirstByte}${validSig.slice(4)}` as Hex;
      const badSig = await pvpLogin(app, alice, { issuedAt, signature: flipped });
      expect(badSig.response.status).toBe(401);

      // Wrong login message format
      const wrongMsg = await pvpLogin(app, alice, {
        issuedAt,
        message: `wrong:login\n${issuedAt}`,
      });
      expect(wrongMsg.response.status).toBe(401);

      // Stale issuedAt (-6 minutes)
      const pastIso = new Date(Date.now() - 6 * 60 * 1000).toISOString();
      const pastLogin = await pvpLogin(app, alice, { issuedAt: pastIso });
      expect(pastLogin.response.status).toBe(401);

      // Future issuedAt (+6 minutes)
      const futureIso = new Date(Date.now() + 6 * 60 * 1000).toISOString();
      const futureLogin = await pvpLogin(app, alice, { issuedAt: futureIso });
      expect(futureLogin.response.status).toBe(401);

      // Malformed issuedAt
      const badIso = await pvpLogin(app, alice, { issuedAt: 'not-a-date' });
      expect(badIso.response.status).toBe(401);

      const sessions = await pools.pvp.query<{ count: number }>('SELECT count(*)::int AS count FROM pvp_sessions');
      expect(sessions.rows[0]?.count).toBe(0);
    });

    it('creates hashed 12h fbj_pvp cookie, isolates practice/admin cookies, and deletes session on logout', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      // Unauthenticated PvP endpoints require cookie
      expect((await send(app, '/api/pvp/queue')).response.status).toBe(401);
      expect((await send(app, '/api/pvp/direct')).response.status).toBe(401);
      expect((await send(app, '/api/pvp/direct/1')).response.status).toBe(401);
      expect((await send(app, '/api/pvp/match/1')).response.status).toBe(401);

      // Login with checksummed address -> lowercase wallet
      const loggedIn = await pvpLogin(app, alice);
      expect(loggedIn.response.status).toBe(200);
      expect(loggedIn.json).toEqual({ wallet: alice.address.toLowerCase() });
      expect(loggedIn.cookie).toContain('fbj_pvp=');
      const setCookie = loggedIn.response.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('HttpOnly');

      const rawToken = loggedIn.cookie!.split('fbj_pvp=')[1]!.split(';')[0]!;
      const dbRows = await pools.pvp.query<{ token_hash: string; wallet: string; expires_at: Date }>(
        'SELECT token_hash, wallet, expires_at FROM pvp_sessions',
      );
      expect(dbRows.rows).toHaveLength(1);
      expect(dbRows.rows[0]?.wallet).toBe(alice.address.toLowerCase());
      expect(dbRows.rows[0]?.token_hash).not.toBe(rawToken);
      const hoursLeft = (new Date(dbRows.rows[0]!.expires_at).getTime() - Date.now()) / (1000 * 60 * 60);
      expect(hoursLeft).toBeGreaterThan(11.9);
      expect(hoursLeft).toBeLessThanOrEqual(12.1);

      // Practice & Admin cookies rejected on /api/pvp/*
      const player = await openSession(app);
      const adminCookie = await login(app);
      expect((await send(app, '/api/pvp/queue', undefined, player.cookie)).response.status).toBe(401);
      expect((await send(app, '/api/pvp/queue', undefined, adminCookie)).response.status).toBe(401);

      // PvP cookie rejected on /admin/api/*
      expect((await send(app, '/admin/api/settings', undefined, loggedIn.cookie!)).response.status).toBe(401);

      // Logout clears row and cookie
      const loggedOut = await send(app, '/api/pvp/logout', {}, loggedIn.cookie!);
      expect(loggedOut.response.status).toBe(200);
      expect(loggedOut.json).toEqual({ ok: true });
      const clearHeader = loggedOut.response.headers.get('set-cookie') ?? '';
      expect(clearHeader).toContain('fbj_pvp=');

      const afterCount = await pools.pvp.query<{ count: number }>('SELECT count(*)::int AS count FROM pvp_sessions');
      expect(afterCount.rows[0]?.count).toBe(0);

      // Re-using logged-out cookie returns 401
      const afterQueue = await send(app, '/api/pvp/queue', undefined, loggedIn.cookie!);
      expect(afterQueue.response.status).toBe(401);
    });
  });

  describe('2. Queue position & R4 queue isolation', () => {
    it('counts only status = queued and mode = queue tickets ahead of caller per tier', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      // TIER_20: paired (1), closed (2), direct queued (3), bob queued (4), alice queued (5), carol queued (6)
      await insertTicket(pools.pvp, { id: 1, wallet: carol.address, mode: 'queue', status: 'paired', queueIndex: 1 });
      await insertTicket(pools.pvp, { id: 2, wallet: carol.address, mode: 'queue', status: 'closed', queueIndex: 2 });
      await insertTicket(pools.pvp, {
        id: 3,
        wallet: bob.address,
        mode: 'direct',
        invitedWallet: alice.address,
        status: 'queued',
        queueIndex: 3,
      });
      await insertTicket(pools.pvp, { id: 4, wallet: bob.address, mode: 'queue', status: 'queued', queueIndex: 4 });
      await insertTicket(pools.pvp, { id: 5, wallet: alice.address, mode: 'queue', status: 'queued', queueIndex: 5 });
      await insertTicket(pools.pvp, { id: 6, wallet: carol.address, mode: 'queue', status: 'queued', queueIndex: 6 });

      // TIER_50: bob queued (7)
      await insertTicket(pools.pvp, {
        id: 7,
        wallet: bob.address,
        mode: 'queue',
        tierUnits: TIER_50,
        status: 'queued',
        queueIndex: 1,
      });

      const aliceAuth = await pvpLogin(app, alice);
      const bobAuth = await pvpLogin(app, bob);
      const carolAuth = await pvpLogin(app, carol);

      const aliceQueue = await send(app, '/api/pvp/queue', undefined, aliceAuth.cookie!);
      expect(aliceQueue.response.status).toBe(200);
      const aliceTiers = aliceQueue.json?.tiers as { tierUnits: number; queuedCount: number; place: number | null }[];
      expect(aliceTiers).toHaveLength(PVP_TIER_UNITS.length);
      expect(aliceTiers.find((t) => t.tierUnits === TIER_20)).toEqual({
        tierUnits: TIER_20,
        queuedCount: 3,
        place: 1,
      });
      expect(aliceTiers.find((t) => t.tierUnits === TIER_50)).toEqual({
        tierUnits: TIER_50,
        queuedCount: 1,
        place: null,
      });
      expect(aliceQueue.json?.openTicket).toMatchObject({
        ticketId: 5,
        tierUnits: TIER_20,
        status: 'queued',
      });

      const bobQueue = await send(app, '/api/pvp/queue', undefined, bobAuth.cookie!);
      const bobTiers = bobQueue.json?.tiers as { tierUnits: number; queuedCount: number; place: number | null }[];
      expect(bobTiers.find((t) => t.tierUnits === TIER_20)).toEqual({
        tierUnits: TIER_20,
        queuedCount: 3,
        place: 0,
      });
      expect(bobTiers.find((t) => t.tierUnits === TIER_50)).toEqual({
        tierUnits: TIER_50,
        queuedCount: 1,
        place: null,
      });

      const carolQueue = await send(app, '/api/pvp/queue', undefined, carolAuth.cookie!);
      const carolTiers = carolQueue.json?.tiers as { tierUnits: number; queuedCount: number; place: number | null }[];
      expect(carolTiers.find((t) => t.tierUnits === TIER_20)).toEqual({
        tierUnits: TIER_20,
        queuedCount: 3,
        place: 2,
      });
    });
  });

  describe('3. Match read access control & hole/reveal redaction', () => {
    it('forbids reading another wallet match, hides hole & reveals while reveal/acting, and exposes them once ready/settled/refunded', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const { sigNewer, sigOlder } = await signRevealsForTicketPair(alice, bob, 2, 1);
      const { matchId, initial } = findMatchIdFor(sigNewer, sigOlder, (_id, res) => {
        if (res.done || res.seat0.total > 15 || res.seat1.total > 20) return false;
        const afterHit = playPvp({
          matchId: String(_id),
          sigNewer,
          sigOlder,
          actions: [{ seat: 0, kind: 'hit' }],
        });
        return !afterHit.done && afterHit.seatToAct === 0 && !afterHit.seat0.busted && afterHit.seat0.total < 21;
      });

      const seeded = await seedPairedMatch(pools.pvp, {
        matchId,
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 2,
        ticketOlderId: 1,
      });

      // Another match between bob and carol
      await seedPairedMatch(pools.pvp, {
        matchId: matchId + 100,
        newerAccount: bob,
        olderAccount: carol,
        ticketNewerId: 102,
        ticketOlderId: 101,
      });

      const aliceAuth = await pvpLogin(app, alice);
      const bobAuth = await pvpLogin(app, bob);

      // Seated wallet cannot read someone else's match (403) and missing match returns 404
      expect((await send(app, `/api/pvp/match/${matchId + 100}`, undefined, aliceAuth.cookie!)).response.status).toBe(403);
      expect((await send(app, '/api/pvp/match/999999', undefined, aliceAuth.cookie!)).response.status).toBe(404);

      // Active queue match populates GET /api/pvp/queue activeMatch
      const aliceQueueReveal = await send(app, '/api/pvp/queue', undefined, aliceAuth.cookie!);
      expect(aliceQueueReveal.response.status).toBe(200);
      expect(aliceQueueReveal.json?.activeMatch).toMatchObject({
        matchId,
        mode: 'queue',
        status: 'reveal',
      });

      // Phase-mismatch: POST /action during 'reveal' returns 409 and writes no row
      const earlyAction = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'stand', visibleCommit: ZERO_COMMIT, signature: seeded.sigNewer },
        aliceAuth.cookie!,
      );
      expect(earlyAction.response.status).toBe(409);
      expect(
        (await pools.pvp.query<{ count: number }>('SELECT count(*)::int AS count FROM actions WHERE match_id = $1', [matchId]))
          .rows[0]?.count,
      ).toBe(0);

      // Initial reveal phase omits reveals and state
      const initialView = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      expect(initialView.response.status).toBe(200);
      expect(initialView.json?.status).toBe('reveal');
      expect(initialView.json?.state).toBeNull();
      expect(initialView.json).not.toHaveProperty('sigNewer');
      expect(initialView.json).not.toHaveProperty('sigOlder');
      expect(initialView.json).not.toHaveProperty('reveals');
      expect(initialView.json).not.toHaveProperty('actions');

      // Seat 0 reveals -> still 'reveal', bob must NOT see sigNewer
      const rev1 = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: seeded.sigNewer },
        aliceAuth.cookie!,
      );
      expect(rev1.response.status).toBe(200);
      expect(rev1.json?.status).toBe('reveal');
      expect(rev1.json?.newerRevealed).toBe(true);
      expect(rev1.json?.olderRevealed).toBe(false);
      expect(rev1.json).not.toHaveProperty('sigNewer');

      const bobDuringReveal = await send(app, `/api/pvp/match/${matchId}`, undefined, bobAuth.cookie!);
      expect(bobDuringReveal.response.status).toBe(200);
      expect(bobDuringReveal.json).not.toHaveProperty('sigNewer');
      expect(bobDuringReveal.json).not.toHaveProperty('sigOlder');

      // Seat 1 reveals -> transitions to 'acting', hole card and reveals still hidden
      const rev2 = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: seeded.sigOlder },
        bobAuth.cookie!,
      );
      expect(rev2.response.status).toBe(200);
      expect(rev2.json?.status).toBe('acting');
      expect(rev2.json?.seatToAct).toBe(0);
      expect(rev2.json).not.toHaveProperty('sigNewer');
      expect(rev2.json).not.toHaveProperty('sigOlder');
      expect(rev2.json).not.toHaveProperty('reveals');
      expect(rev2.json).not.toHaveProperty('actions');

      // Phase-mismatch: POST /reveal during 'acting' returns 409
      const revealDuringActing = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: seeded.sigNewer },
        aliceAuth.cookie!,
      );
      expect(revealDuringActing.response.status).toBe(409);

      const actingView = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      expect(actingView.response.status).toBe(200);
      expect(actingView.json).not.toHaveProperty('sigNewer');
      expect(actingView.json).not.toHaveProperty('sigOlder');
      const actingState = actingView.json?.state as PvpPublicState;
      const holeId = initial.dealer.cards[1]!.id;
      expect(actingState.dealerCards).toHaveLength(1);
      expect(actingState.dealerCards[0]?.id).toBe(initial.dealer.cards[0]!.id);
      expect(actingState.dealerTotal).toBeNull();
      expect(actingState.dealerNatural).toBeNull();
      expect(actingState.visibleCardIds).not.toContain(holeId);

      // Seat 0 hits -> Seat 0 stands -> Seat 1 stands -> 'ready'
      const sigAct0 = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'hit',
        visibleCardsHash: actingState.visibleCardsHash,
      });
      const act0 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'hit', visibleCommit: actingState.visibleCardsHash, signature: sigAct0 },
        aliceAuth.cookie!,
      );
      expect(act0.response.status).toBe(200);
      expect(act0.json?.status).toBe('acting');
      const afterHitState = act0.json?.state as PvpPublicState;

      const sigAct1 = await signPvpAction(alice, {
        matchId,
        nonce: 1,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: afterHitState.visibleCardsHash,
      });
      const act1 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 1, kind: 'stand', visibleCommit: afterHitState.visibleCardsHash, signature: sigAct1 },
        aliceAuth.cookie!,
      );
      expect(act1.response.status).toBe(200);
      expect(act1.json?.seatToAct).toBe(1);
      const afterStand0State = act1.json?.state as PvpPublicState;

      const sigAct2 = await signPvpAction(bob, {
        matchId,
        nonce: 2,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: afterStand0State.visibleCardsHash,
      });
      const act2 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 2, kind: 'stand', visibleCommit: afterStand0State.visibleCardsHash, signature: sigAct2 },
        bobAuth.cookie!,
      );
      expect(act2.response.status).toBe(200);
      expect(act2.json?.status).toBe('ready');

      // Phase-mismatch: POST /reveal and POST /action during 'ready' return 409
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId}/reveal`,
            { signature: seeded.sigNewer },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(409);
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId}/action`,
            { nonce: 3, kind: 'stand', visibleCommit: ZERO_COMMIT, signature: sigAct2 },
            bobAuth.cookie!,
          )
        ).response.status,
      ).toBe(409);

      const expectedFinal = playPvp({
        matchId: String(matchId),
        sigNewer: seeded.sigNewer,
        sigOlder: seeded.sigOlder,
        actions: [
          { seat: 0, kind: 'hit' },
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'stand' },
        ],
      });

      const readyView = await send(app, `/api/pvp/match/${matchId}`, undefined, bobAuth.cookie!);
      expect(readyView.response.status).toBe(200);
      expect(readyView.json?.sigNewer).toBe(seeded.sigNewer);
      expect(readyView.json?.sigOlder).toBe(seeded.sigOlder);
      expect(readyView.json?.actions).toEqual([
        {
          nonce: 0,
          wallet: alice.address.toLowerCase(),
          seat: 0,
          kind: 'hit',
          visibleCommit: actingState.visibleCardsHash.toLowerCase(),
          signature: sigAct0,
        },
        {
          nonce: 1,
          wallet: alice.address.toLowerCase(),
          seat: 0,
          kind: 'stand',
          visibleCommit: afterHitState.visibleCardsHash.toLowerCase(),
          signature: sigAct1,
        },
        {
          nonce: 2,
          wallet: bob.address.toLowerCase(),
          seat: 1,
          kind: 'stand',
          visibleCommit: afterStand0State.visibleCardsHash.toLowerCase(),
          signature: sigAct2,
        },
      ]);
      const readyState = readyView.json?.state as PvpPublicState;
      expect(readyState.dealerCards.length).toBeGreaterThanOrEqual(2);
      expect(readyState.dealerCards[1]?.id).toBe(holeId);
      expect(readyState.dealerTotal).toBe(expectedFinal.dealer.total);
      expect(readyState.dealerNatural).toBe(expectedFinal.dealer.natural);
      expect(readyView.json?.result).toBe(expectedFinal.result);

      // settled and refunded still include reveals and actions, and clear activeMatch
      await pools.pvp.query("UPDATE matches SET status = 'settled' WHERE id = $1", [matchId]);
      const aliceQueueSettled = await send(app, '/api/pvp/queue', undefined, aliceAuth.cookie!);
      expect(aliceQueueSettled.response.status).toBe(200);
      expect(aliceQueueSettled.json?.activeMatch).toBeNull();
      const settledView = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      expect(settledView.json?.sigNewer).toBe(seeded.sigNewer);
      expect(settledView.json?.sigOlder).toBe(seeded.sigOlder);
      expect(settledView.json?.actions).toHaveLength(3);

      await pools.pvp.query("UPDATE matches SET status = 'refunded' WHERE id = $1", [matchId]);
      const refundedView = await send(app, `/api/pvp/match/${matchId}`, undefined, bobAuth.cookie!);
      expect(refundedView.json?.sigNewer).toBe(seeded.sigNewer);
      expect(refundedView.json?.sigOlder).toBe(seeded.sigOlder);
      expect(refundedView.json?.actions).toHaveLength(3);
    });

    it('transitions directly from reveal to ready when dealer peeks blackjack', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const { sigNewer, sigOlder } = await signRevealsForTicketPair(alice, bob, 12, 11);
      const { matchId } = findMatchIdFor(sigNewer, sigOlder, (_id, res) => res.done && res.dealer.natural);

      await seedPairedMatch(pools.pvp, {
        matchId,
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 12,
        ticketOlderId: 11,
      });

      const aliceAuth = await pvpLogin(app, alice);
      const bobAuth = await pvpLogin(app, bob);

      await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigNewer }, aliceAuth.cookie!);
      const rev2 = await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigOlder }, bobAuth.cookie!);
      expect(rev2.response.status).toBe(200);
      expect(rev2.json?.status).toBe('ready');
      expect(rev2.json?.seatToAct).toBeNull();
      expect(rev2.json?.actions).toEqual([]);
      expect(rev2.json?.sigNewer).toBe(sigNewer);
      expect(rev2.json?.sigOlder).toBe(sigOlder);
      const state = rev2.json?.state as PvpPublicState;
      expect(state.dealerNatural).toBe(true);
      expect(state.dealerCards).toHaveLength(2);
    });
  });

  describe('4. Reveal & action enforcement', () => {
    it('rejects non-seated wallets, invalid reveals, wrong seat actions, playPvp errors, bad inputs, and expired refund_after without writing rows', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const { sigNewer, sigOlder } = await signRevealsForTicketPair(alice, bob, 22, 21);
      // Seat 0 has natural 21 while dealer does not have blackjack -> hit on 21 rejected by playPvp
      const { matchId } = findMatchIdFor(
        sigNewer,
        sigOlder,
        (_id, res) => !res.done && res.seat0.total === 21,
      );

      await seedPairedMatch(pools.pvp, {
        matchId,
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 22,
        ticketOlderId: 21,
      });

      const aliceAuth = await pvpLogin(app, alice);
      const bobAuth = await pvpLogin(app, bob);
      const carolAuth = await pvpLogin(app, carol);

      // Non-seated wallet rejected on reveal (403)
      const carolReveal = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: sigNewer },
        carolAuth.cookie!,
      );
      expect(carolReveal.response.status).toBe(403);

      // Invalid reveal signature rejected (400)
      const wrongReveal = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: sigOlder },
        aliceAuth.cookie!,
      );
      expect(wrongReveal.response.status).toBe(400);
      expect(
        (await pools.pvp.query<{ count: number }>('SELECT count(*)::int AS count FROM reveals')).rows[0]?.count,
      ).toBe(0);

      // Complete reveals -> acting (seatToAct = 0)
      await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigNewer }, aliceAuth.cookie!);
      const actingRes = await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigOlder }, bobAuth.cookie!);
      expect(actingRes.json?.status).toBe('acting');
      const actingView = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      const visibleHash = (actingView.json?.state as PvpPublicState).visibleCardsHash;

      // Non-seated wallet rejected on action (403)
      const carolAction = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'stand', visibleCommit: visibleHash, signature: sigNewer },
        carolAuth.cookie!,
      );
      expect(carolAction.response.status).toBe(403);

      // Wrong seat (bob) tries to act at seatToAct = 0 -> 400, 0 rows written
      const bobWrongSeatSig = await signPvpAction(bob, {
        matchId,
        nonce: 0,
        seat: 1,
        kind: 'hit',
        visibleCardsHash: visibleHash,
      });
      const bobWrongSeat = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'hit', visibleCommit: visibleHash, signature: bobWrongSeatSig },
        bobAuth.cookie!,
      );
      expect(bobWrongSeat.response.status).toBe(400);

      // Action rejected by playPvp (alice hits on natural 21) -> 400, 0 rows written
      const aliceHit21Sig = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'hit',
        visibleCardsHash: visibleHash,
      });
      const hitOn21 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'hit', visibleCommit: visibleHash, signature: aliceHit21Sig },
        aliceAuth.cookie!,
      );
      expect(hitOn21.response.status).toBe(400);

      // Bad nonce -> 400
      const badNonceSig = await signPvpAction(alice, {
        matchId,
        nonce: 1,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: visibleHash,
      });
      const badNonce = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 1, kind: 'stand', visibleCommit: visibleHash, signature: badNonceSig },
        aliceAuth.cookie!,
      );
      expect(badNonce.response.status).toBe(400);

      // Tampered visibleCommit -> 400
      const tamperedVisible = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: ZERO_COMMIT,
      });
      const badVisible = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'stand', visibleCommit: ZERO_COMMIT, signature: tamperedVisible },
        aliceAuth.cookie!,
      );
      expect(badVisible.response.status).toBe(400);

      // Forged signature (signed 'hit' payload submitted as 'stand') -> 400
      const forgedAction = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'stand', visibleCommit: visibleHash, signature: aliceHit21Sig },
        aliceAuth.cookie!,
      );
      expect(forgedAction.response.status).toBe(400);

      // Verify zero action rows were written across all rejections
      expect(
        (await pools.pvp.query<{ count: number }>('SELECT count(*)::int AS count FROM actions WHERE match_id = $1', [matchId]))
          .rows[0]?.count,
      ).toBe(0);

      // Valid stand by alice advances to seat 1
      const validStand0Sig = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: visibleHash,
      });
      const validStand0 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'stand', visibleCommit: visibleHash, signature: validStand0Sig },
        aliceAuth.cookie!,
      );
      expect(validStand0.response.status).toBe(200);
      expect(validStand0.json?.seatToAct).toBe(1);

      // Alice tries to act at seatToAct = 1 -> 400
      const nextVisibleHash = (validStand0.json?.state as PvpPublicState).visibleCardsHash;
      const aliceWrongTurnSig = await signPvpAction(alice, {
        matchId,
        nonce: 1,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: nextVisibleHash,
      });
      const aliceWrongTurn = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 1, kind: 'stand', visibleCommit: nextVisibleHash, signature: aliceWrongTurnSig },
        aliceAuth.cookie!,
      );
      expect(aliceWrongTurn.response.status).toBe(400);

      // Action after refund_after is rejected (409) and writes no row
      await pools.pvp.query(
        "UPDATE matches SET refund_after = now() - interval '1 minute' WHERE id = $1",
        [matchId],
      );
      const expiredSig = await signPvpAction(bob, {
        matchId,
        nonce: 1,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: nextVisibleHash,
      });
      const expiredRes = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 1, kind: 'stand', visibleCommit: nextVisibleHash, signature: expiredSig },
        bobAuth.cookie!,
      );
      expect(expiredRes.response.status).toBe(409);
      expect(
        (await pools.pvp.query<{ count: number }>('SELECT count(*)::int AS count FROM actions WHERE match_id = $1', [matchId]))
          .rows[0]?.count,
      ).toBe(1);
    });

    it('auto-advances turn to seat 1 when seat 0 busts on hit', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const { sigNewer, sigOlder } = await signRevealsForTicketPair(alice, bob, 32, 31);
      const { matchId } = findMatchIdFor(sigNewer, sigOlder, (id, res) => {
        if (res.done || res.seat0.total < 12 || res.seat0.total > 20) return false;
        const afterHit = playPvp({
          matchId: String(id),
          sigNewer,
          sigOlder,
          actions: [{ seat: 0, kind: 'hit' }],
        });
        return !afterHit.done && afterHit.seatToAct === 1 && afterHit.seat0.busted;
      });

      await seedPairedMatch(pools.pvp, {
        matchId,
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 32,
        ticketOlderId: 31,
      });

      const aliceAuth = await pvpLogin(app, alice);
      const bobAuth = await pvpLogin(app, bob);
      await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigNewer }, aliceAuth.cookie!);
      await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigOlder }, bobAuth.cookie!);

      const view0 = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      const hash0 = (view0.json?.state as PvpPublicState).visibleCardsHash;
      const bustHitSig = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'hit',
        visibleCardsHash: hash0,
      });
      const bustHit = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'hit', visibleCommit: hash0, signature: bustHitSig },
        aliceAuth.cookie!,
      );
      expect(bustHit.response.status).toBe(200);
      expect(bustHit.json?.seatToAct).toBe(1);
      const state1 = bustHit.json?.state as PvpPublicState;
      expect(state1.seat0.busted).toBe(true);

      const stand1Sig = await signPvpAction(bob, {
        matchId,
        nonce: 1,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: state1.visibleCardsHash,
      });
      const stand1 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 1, kind: 'stand', visibleCommit: state1.visibleCardsHash, signature: stand1Sig },
        bobAuth.cookie!,
      );
      expect(stand1.response.status).toBe(200);
      expect(stand1.json?.status).toBe('ready');
    });
  });

  describe('5. R4 direct friend / nearby pairing endpoints & lifecycle', () => {
    it('enforces direct ticket authorization, lists incoming/outgoing/activeMatches, and plays a direct match to ready', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      // Public queue ticket 99 must return 404 on /api/pvp/direct/:ticketId
      await insertTicket(pools.pvp, {
        id: 99,
        wallet: carol.address,
        mode: 'queue',
        tierUnits: TIER_20,
        queueIndex: 1,
        status: 'queued',
      });

      // Pending direct ticket 10: bob invites alice
      await insertTicket(pools.pvp, {
        id: 10,
        wallet: bob.address,
        mode: 'direct',
        invitedWallet: alice.address,
        tierUnits: TIER_50,
        queueIndex: 0,
        status: 'queued',
      });

      const aliceAuth = await pvpLogin(app, alice);
      const bobAuth = await pvpLogin(app, bob);
      const carolAuth = await pvpLogin(app, carol);

      // GET /api/pvp/direct/:ticketId authorization
      const bobTicket = await send(app, '/api/pvp/direct/10', undefined, bobAuth.cookie!);
      expect(bobTicket.response.status).toBe(200);
      expect(bobTicket.json).toMatchObject({
        ticketId: 10,
        tierUnits: TIER_50,
        creatorWallet: bob.address.toLowerCase(),
        invitedWallet: alice.address.toLowerCase(),
        status: 'queued',
        matchId: null,
      });

      const aliceTicket = await send(app, '/api/pvp/direct/10', undefined, aliceAuth.cookie!);
      expect(aliceTicket.response.status).toBe(200);
      expect(aliceTicket.json).toMatchObject({ ticketId: 10, status: 'queued' });

      expect((await send(app, '/api/pvp/direct/10', undefined, carolAuth.cookie!)).response.status).toBe(403);
      expect((await send(app, '/api/pvp/direct/999', undefined, bobAuth.cookie!)).response.status).toBe(404);
      expect((await send(app, '/api/pvp/direct/99', undefined, carolAuth.cookie!)).response.status).toBe(404);

      // GET /api/pvp/direct per wallet
      const bobDirect = await send(app, '/api/pvp/direct', undefined, bobAuth.cookie!);
      expect(bobDirect.response.status).toBe(200);
      expect(bobDirect.json?.outgoing).toHaveLength(1);
      expect(bobDirect.json?.incoming).toEqual([]);

      const aliceDirect = await send(app, '/api/pvp/direct', undefined, aliceAuth.cookie!);
      expect(aliceDirect.json?.incoming).toHaveLength(1);
      expect(aliceDirect.json?.outgoing).toEqual([]);

      const carolDirect = await send(app, '/api/pvp/direct', undefined, carolAuth.cookie!);
      expect(carolDirect.json).toEqual({
        wallet: carol.address.toLowerCase(),
        incoming: [],
        outgoing: [],
        activeMatches: [],
      });

      // Pair a full direct match (bob ticketOlder=100, alice ticketNewer=101)
      const { sigNewer, sigOlder } = await signRevealsForTicketPair(alice, bob, 101, 100);
      const { matchId } = findMatchIdFor(sigNewer, sigOlder, (_id, res) => !res.done);

      await seedPairedMatch(pools.pvp, {
        matchId,
        mode: 'direct',
        tierUnits: TIER_50,
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 101,
        ticketOlderId: 100,
      });

      // Direct ticket 100 shows paired + matchId for alice & bob, still 403 for carol
      const pairedTicket = await send(app, '/api/pvp/direct/100', undefined, aliceAuth.cookie!);
      expect(pairedTicket.response.status).toBe(200);
      expect(pairedTicket.json).toMatchObject({
        ticketId: 100,
        status: 'paired',
        matchId,
      });
      expect((await send(app, '/api/pvp/direct/100', undefined, carolAuth.cookie!)).response.status).toBe(403);

      // Direct match populates GET /api/pvp/direct activeMatches and keeps GET /api/pvp/queue activeMatch null
      const aliceQueueDirect = await send(app, '/api/pvp/queue', undefined, aliceAuth.cookie!);
      expect(aliceQueueDirect.response.status).toBe(200);
      expect(aliceQueueDirect.json?.activeMatch).toBeNull();
      const bobQueueDirect = await send(app, '/api/pvp/queue', undefined, bobAuth.cookie!);
      expect(bobQueueDirect.response.status).toBe(200);
      expect(bobQueueDirect.json?.activeMatch).toBeNull();

      const aliceDirectPaired = await send(app, '/api/pvp/direct', undefined, aliceAuth.cookie!);
      expect(aliceDirectPaired.response.status).toBe(200);
      expect(aliceDirectPaired.json?.incoming).toHaveLength(1);
      expect((aliceDirectPaired.json?.incoming as { ticketId: number }[])[0]?.ticketId).toBe(10);
      expect(aliceDirectPaired.json?.outgoing).toEqual([]);
      expect(aliceDirectPaired.json?.activeMatches).toHaveLength(1);
      expect((aliceDirectPaired.json?.activeMatches as Record<string, unknown>[])[0]).toMatchObject({
        matchId,
        mode: 'direct',
        tierUnits: TIER_50,
        status: 'reveal',
      });

      const bobDirectPaired = await send(app, '/api/pvp/direct', undefined, bobAuth.cookie!);
      expect(bobDirectPaired.response.status).toBe(200);
      expect(bobDirectPaired.json?.incoming).toEqual([]);
      expect(bobDirectPaired.json?.outgoing).toHaveLength(1);
      expect((bobDirectPaired.json?.outgoing as { ticketId: number }[])[0]?.ticketId).toBe(10);
      expect(bobDirectPaired.json?.activeMatches).toHaveLength(1);
      expect((bobDirectPaired.json?.activeMatches as Record<string, unknown>[])[0]).toMatchObject({
        matchId,
        mode: 'direct',
        tierUnits: TIER_50,
        status: 'reveal',
      });

      // Public queue for carol still ignores all direct tickets and direct matches
      const carolQueue = await send(app, '/api/pvp/queue', undefined, carolAuth.cookie!);
      const carolTiers = carolQueue.json?.tiers as { tierUnits: number; queuedCount: number; place: number | null }[];
      expect(carolTiers.find((t) => t.tierUnits === TIER_20)).toEqual({
        tierUnits: TIER_20,
        queuedCount: 1,
        place: 0,
      });
      expect(carolTiers.find((t) => t.tierUnits === TIER_50)).toEqual({
        tierUnits: TIER_50,
        queuedCount: 0,
        place: null,
      });

      // Play direct match through reveal -> action -> ready
      await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigNewer }, aliceAuth.cookie!);
      const rev2 = await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigOlder }, bobAuth.cookie!);
      expect(rev2.response.status).toBe(200);
      expect(rev2.json?.status).toBe('acting');
      expect(rev2.json).not.toHaveProperty('sigNewer');

      const v0 = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      const hash0 = (v0.json?.state as PvpPublicState).visibleCardsHash;
      const sig0 = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: hash0,
      });
      const r0 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'stand', visibleCommit: hash0, signature: sig0 },
        aliceAuth.cookie!,
      );
      expect(r0.response.status).toBe(200);

      const hash1 = (r0.json?.state as PvpPublicState).visibleCardsHash;
      const sig1 = await signPvpAction(bob, {
        matchId,
        nonce: 1,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: hash1,
      });
      const r1 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 1, kind: 'stand', visibleCommit: hash1, signature: sig1 },
        bobAuth.cookie!,
      );
      expect(r1.response.status).toBe(200);
      expect(r1.json?.status).toBe('ready');
      expect(r1.json?.sigNewer).toBe(sigNewer);
      expect(r1.json?.sigOlder).toBe(sigOlder);
      expect(r1.json?.actions).toHaveLength(2);

      const expected = playPvp({
        matchId: String(matchId),
        sigNewer,
        sigOlder,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'stand' },
        ],
      });
      expect(r1.json?.result).toBe(expected.result);

      const aliceDirectReady = await send(app, '/api/pvp/direct', undefined, aliceAuth.cookie!);
      expect(aliceDirectReady.json?.activeMatches).toHaveLength(1);
      expect((aliceDirectReady.json?.activeMatches as Record<string, unknown>[])[0]).toMatchObject({
        matchId,
        status: 'ready',
      });

      await pools.pvp.query("UPDATE matches SET status = 'settled' WHERE id = $1", [matchId]);
      const aliceDirectSettled = await send(app, '/api/pvp/direct', undefined, aliceAuth.cookie!);
      expect(aliceDirectSettled.json?.activeMatches).toEqual([]);
    });
  });

  describe('6. Security & packaging boundary check', () => {
    it('keeps viem, RPC clients, and PVP_SUBMITTER_KEY out of Piece 05 server modules', () => {
      const serverFiles = [
        '../../src/auth/eip191.ts',
        '../../src/auth/pvp-session.ts',
        '../../src/repos/pvp.ts',
        '../../src/routes/pvp.ts',
        '../../src/app.ts',
      ];
      for (const relPath of serverFiles) {
        const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
        expect(source).not.toMatch(/\bviem\b/);
        expect(source).not.toContain('PVP_SUBMITTER_KEY');
        expect(source).not.toContain('createPublicClient');
        expect(source).not.toContain('createWalletClient');
      }

      const eip191Source = readFileSync(new URL('../../src/auth/eip191.ts', import.meta.url), 'utf8');
      expect(eip191Source).not.toMatch(/['"]node:/);
    });
  });

  describe('7. Public-queue self-play (walletNewer === walletOlder)', () => {
    it('reveals ticketNewer then ticketOlder and plays both seats to ready', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const ticketNewerId = 202;
      const ticketOlderId = 201;
      const { sigNewer, sigOlder } = await signRevealsForTicketPair(alice, alice, ticketNewerId, ticketOlderId);
      const { matchId, initial } = findMatchIdFor(sigNewer, sigOlder, (id, res) => {
        if (res.done || res.seat0.total > 15 || res.seat1.total > 15) return false;
        const afterS0Hit = playPvp({
          matchId: String(id),
          sigNewer,
          sigOlder,
          actions: [{ seat: 0, kind: 'hit' }],
        });
        if (afterS0Hit.done || afterS0Hit.seatToAct !== 0 || afterS0Hit.seat0.busted || afterS0Hit.seat0.total > 20) {
          return false;
        }
        const afterS1Hit = playPvp({
          matchId: String(id),
          sigNewer,
          sigOlder,
          actions: [
            { seat: 0, kind: 'hit' },
            { seat: 0, kind: 'stand' },
            { seat: 1, kind: 'hit' },
          ],
        });
        return !afterS1Hit.done && afterS1Hit.seatToAct === 1 && !afterS1Hit.seat1.busted;
      });

      await seedPairedMatch(pools.pvp, {
        matchId,
        mode: 'queue',
        newerAccount: alice,
        olderAccount: alice,
        ticketNewerId,
        ticketOlderId,
      });

      const aliceAuth = await pvpLogin(app, alice);
      const carolAuth = await pvpLogin(app, carol);

      // Active self-play queue match shows up in /api/pvp/queue activeMatch
      const queueRes = await send(app, '/api/pvp/queue', undefined, aliceAuth.cookie!);
      expect(queueRes.response.status).toBe(200);
      expect(queueRes.json?.activeMatch).toMatchObject({
        matchId,
        mode: 'queue',
        walletNewer: alice.address.toLowerCase(),
        walletOlder: alice.address.toLowerCase(),
        status: 'reveal',
      });

      const initialView = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      expect(initialView.response.status).toBe(200);
      expect(initialView.json?.mySeat).toBe(0);
      expect(initialView.json?.newerRevealed).toBe(false);
      expect(initialView.json?.olderRevealed).toBe(false);
      expect(initialView.json).not.toHaveProperty('sigNewer');
      expect(initialView.json).not.toHaveProperty('sigOlder');

      // Non-seated wallet and mismatched/unknown ticketId or wrong signature are rejected
      expect(
        (await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigNewer }, carolAuth.cookie!)).response.status,
      ).toBe(403);
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId}/reveal`,
            { signature: sigNewer, ticketId: 999999 },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(400);
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId}/reveal`,
            { signature: sigOlder, ticketId: ticketNewerId },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(400);
      const wrongWalletSig = await bob.signMessage({
        message: formatRevealMessage(CHAIN_ID, CONTRACT, ticketNewerId),
      });
      expect(
        (await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: wrongWalletSig }, aliceAuth.cookie!)).response
          .status,
      ).toBe(400);

      // Reveal ticketNewer first (without ticketId)
      const rev1 = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: sigNewer },
        aliceAuth.cookie!,
      );
      expect(rev1.response.status).toBe(200);
      expect(rev1.json?.status).toBe('reveal');
      expect(rev1.json?.mySeat).toBe(0);
      expect(rev1.json?.newerRevealed).toBe(true);
      expect(rev1.json?.olderRevealed).toBe(false);
      expect(rev1.json).not.toHaveProperty('sigNewer');
      expect(rev1.json).not.toHaveProperty('sigOlder');

      // Duplicate reveal of ticketNewer returns 409 (with or without explicit ticketId)
      expect(
        (await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigNewer }, aliceAuth.cookie!)).response
          .status,
      ).toBe(409);
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId}/reveal`,
            { signature: sigNewer, ticketId: ticketNewerId },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(409);

      // Reveal ticketOlder second -> transitions to 'acting' with seatToAct = 0
      const rev2 = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: sigOlder },
        aliceAuth.cookie!,
      );
      expect(rev2.response.status).toBe(200);
      expect(rev2.json?.status).toBe('acting');
      expect(rev2.json?.seatToAct).toBe(0);
      expect(rev2.json?.mySeat).toBe(0);
      expect(rev2.json?.newerRevealed).toBe(true);
      expect(rev2.json?.olderRevealed).toBe(true);
      expect(rev2.json).not.toHaveProperty('sigNewer');
      expect(rev2.json).not.toHaveProperty('sigOlder');
      const state0 = rev2.json?.state as PvpPublicState;
      const holeId = initial.dealer.cards[1]!.id;
      expect(state0.dealerCards).toHaveLength(1);
      expect(state0.dealerTotal).toBeNull();
      expect(state0.visibleCardIds).not.toContain(holeId);

      // Phase-mismatch reveal during 'acting' -> 409
      expect(
        (await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigOlder }, aliceAuth.cookie!)).response
          .status,
      ).toBe(409);

      // Seat 0: hit -> stand (advances seatToAct & mySeat to 1)
      const sigAct0 = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'hit',
        visibleCardsHash: state0.visibleCardsHash,
      });
      const act0 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'hit', visibleCommit: state0.visibleCardsHash, signature: sigAct0 },
        aliceAuth.cookie!,
      );
      expect(act0.response.status).toBe(200);
      expect(act0.json?.status).toBe('acting');
      expect(act0.json?.seatToAct).toBe(0);
      expect(act0.json?.mySeat).toBe(0);

      const state1 = act0.json?.state as PvpPublicState;
      const sigAct1 = await signPvpAction(alice, {
        matchId,
        nonce: 1,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: state1.visibleCardsHash,
      });
      const act1 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 1, kind: 'stand', visibleCommit: state1.visibleCardsHash, signature: sigAct1 },
        aliceAuth.cookie!,
      );
      expect(act1.response.status).toBe(200);
      expect(act1.json?.status).toBe('acting');
      expect(act1.json?.seatToAct).toBe(1);
      expect(act1.json?.mySeat).toBe(1);

      const viewAtSeat1 = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      expect(viewAtSeat1.response.status).toBe(200);
      expect(viewAtSeat1.json?.mySeat).toBe(1);
      expect(viewAtSeat1.json?.seatToAct).toBe(1);
      const state2 = viewAtSeat1.json?.state as PvpPublicState;

      // Action signed for seat 0 when seatToAct is 1 must still fail signature binding
      const wrongSeatSig = await signPvpAction(alice, {
        matchId,
        nonce: 2,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: state2.visibleCardsHash,
      });
      const wrongSeatRes = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 2, kind: 'stand', visibleCommit: state2.visibleCardsHash, signature: wrongSeatSig },
        aliceAuth.cookie!,
      );
      expect(wrongSeatRes.response.status).toBe(400);

      // Seat 1: hit -> stand -> ready
      const sigAct2 = await signPvpAction(alice, {
        matchId,
        nonce: 2,
        seat: 1,
        kind: 'hit',
        visibleCardsHash: state2.visibleCardsHash,
      });
      const act2 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 2, kind: 'hit', visibleCommit: state2.visibleCardsHash, signature: sigAct2 },
        aliceAuth.cookie!,
      );
      expect(act2.response.status).toBe(200);
      expect(act2.json?.status).toBe('acting');
      expect(act2.json?.seatToAct).toBe(1);
      expect(act2.json?.mySeat).toBe(1);

      const state3 = act2.json?.state as PvpPublicState;
      const sigAct3 = await signPvpAction(alice, {
        matchId,
        nonce: 3,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: state3.visibleCardsHash,
      });
      const act3 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 3, kind: 'stand', visibleCommit: state3.visibleCardsHash, signature: sigAct3 },
        aliceAuth.cookie!,
      );
      expect(act3.response.status).toBe(200);
      expect(act3.json?.status).toBe('ready');
      expect(act3.json?.seatToAct).toBeNull();
      expect(act3.json?.mySeat).toBe(0);
      expect(act3.json?.sigNewer).toBe(sigNewer);
      expect(act3.json?.sigOlder).toBe(sigOlder);
      expect(act3.json?.actions).toEqual([
        {
          nonce: 0,
          wallet: alice.address.toLowerCase(),
          seat: 0,
          kind: 'hit',
          visibleCommit: state0.visibleCardsHash.toLowerCase(),
          signature: sigAct0,
        },
        {
          nonce: 1,
          wallet: alice.address.toLowerCase(),
          seat: 0,
          kind: 'stand',
          visibleCommit: state1.visibleCardsHash.toLowerCase(),
          signature: sigAct1,
        },
        {
          nonce: 2,
          wallet: alice.address.toLowerCase(),
          seat: 1,
          kind: 'hit',
          visibleCommit: state2.visibleCardsHash.toLowerCase(),
          signature: sigAct2,
        },
        {
          nonce: 3,
          wallet: alice.address.toLowerCase(),
          seat: 1,
          kind: 'stand',
          visibleCommit: state3.visibleCardsHash.toLowerCase(),
          signature: sigAct3,
        },
      ]);

      const expected = playPvp({
        matchId: String(matchId),
        sigNewer,
        sigOlder,
        actions: [
          { seat: 0, kind: 'hit' },
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'hit' },
          { seat: 1, kind: 'stand' },
        ],
      });
      expect(act3.json?.result).toBe(expected.result);
      const readyState = act3.json?.state as PvpPublicState;
      expect(readyState.dealerCards.length).toBeGreaterThanOrEqual(2);
      expect(readyState.dealerCards[1]?.id).toBe(holeId);

      // Phase-mismatch in 'ready' -> 409
      expect(
        (await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigNewer }, aliceAuth.cookie!)).response
          .status,
      ).toBe(409);
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId}/action`,
            { nonce: 4, kind: 'stand', visibleCommit: ZERO_COMMIT, signature: sigAct3 },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(409);
    });

    it('reveals ticketOlder then ticketNewer (including explicit ticketId) and plays both seats to ready', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const ticketNewerId = 212;
      const ticketOlderId = 211;
      const { sigNewer, sigOlder } = await signRevealsForTicketPair(alice, alice, ticketNewerId, ticketOlderId);
      const { matchId } = findMatchIdFor(sigNewer, sigOlder, (_id, res) => !res.done);

      await seedPairedMatch(pools.pvp, {
        matchId,
        mode: 'queue',
        newerAccount: alice,
        olderAccount: alice,
        ticketNewerId,
        ticketOlderId,
      });

      const aliceAuth = await pvpLogin(app, alice);

      // Reveal ticketOlder first (without ticketId)
      const rev1 = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: sigOlder },
        aliceAuth.cookie!,
      );
      expect(rev1.response.status).toBe(200);
      expect(rev1.json?.status).toBe('reveal');
      expect(rev1.json?.newerRevealed).toBe(false);
      expect(rev1.json?.olderRevealed).toBe(true);
      expect(rev1.json).not.toHaveProperty('sigNewer');
      expect(rev1.json).not.toHaveProperty('sigOlder');

      // Duplicate reveal of ticketOlder -> 409
      expect(
        (await send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigOlder }, aliceAuth.cookie!)).response
          .status,
      ).toBe(409);

      // Reveal ticketNewer second with explicit ticketId
      const rev2 = await send(
        app,
        `/api/pvp/match/${matchId}/reveal`,
        { signature: sigNewer, ticketId: ticketNewerId },
        aliceAuth.cookie!,
      );
      expect(rev2.response.status).toBe(200);
      expect(rev2.json?.status).toBe('acting');
      expect(rev2.json?.seatToAct).toBe(0);
      expect(rev2.json?.newerRevealed).toBe(true);
      expect(rev2.json?.olderRevealed).toBe(true);
      expect(rev2.json).not.toHaveProperty('sigNewer');
      expect(rev2.json).not.toHaveProperty('sigOlder');

      // Seat 0 stands -> Seat 1 stands -> ready
      const hash0 = (rev2.json?.state as PvpPublicState).visibleCardsHash;
      const sig0 = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: hash0,
      });
      const act0 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 0, kind: 'stand', visibleCommit: hash0, signature: sig0 },
        aliceAuth.cookie!,
      );
      expect(act0.response.status).toBe(200);
      expect(act0.json?.seatToAct).toBe(1);
      expect(act0.json?.mySeat).toBe(1);

      const hash1 = (act0.json?.state as PvpPublicState).visibleCardsHash;
      const sig1 = await signPvpAction(alice, {
        matchId,
        nonce: 1,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: hash1,
      });
      const act1 = await send(
        app,
        `/api/pvp/match/${matchId}/action`,
        { nonce: 1, kind: 'stand', visibleCommit: hash1, signature: sig1 },
        aliceAuth.cookie!,
      );
      expect(act1.response.status).toBe(200);
      expect(act1.json?.status).toBe('ready');
      expect(act1.json?.sigNewer).toBe(sigNewer);
      expect(act1.json?.sigOlder).toBe(sigOlder);
      expect(act1.json?.actions).toHaveLength(2);

      const expected = playPvp({
        matchId: String(matchId),
        sigNewer,
        sigOlder,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'stand' },
        ],
      });
      expect(act1.json?.result).toBe(expected.result);
    });
  });

  describe('8. Multi-contract 409 ambiguity and chainId/contract disambiguation', () => {
    it('returns 409 for ambiguous unscoped lookups and disambiguates via ?chainId=&contract=', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const pair1 = await signRevealsForTicketPair(alice, bob, 502, 501, CHAIN_ID, CONTRACT);
      const pair2 = await signRevealsForTicketPair(bob, carol, 502, 501, CHAIN_ID, CONTRACT_2);

      const { matchId } = findMatchIdFor(pair1.sigNewer, pair1.sigOlder, (id, res1) => {
        if (res1.done) return false;
        const res2 = playPvp({
          matchId: String(id),
          sigNewer: pair2.sigNewer,
          sigOlder: pair2.sigOlder,
          actions: [],
        });
        return !res2.done;
      });

      // Seed colliding matchId across two contracts, plus colliding direct ticketId 500
      await seedPairedMatch(pools.pvp, {
        chainId: CHAIN_ID,
        contract: CONTRACT,
        matchId,
        mode: 'queue',
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 502,
        ticketOlderId: 501,
      });
      await seedPairedMatch(pools.pvp, {
        chainId: CHAIN_ID,
        contract: CONTRACT_2,
        matchId,
        mode: 'queue',
        newerAccount: bob,
        olderAccount: carol,
        ticketNewerId: 502,
        ticketOlderId: 501,
      });

      await insertTicket(pools.pvp, {
        chainId: CHAIN_ID,
        contract: CONTRACT,
        id: 500,
        wallet: bob.address,
        mode: 'direct',
        invitedWallet: alice.address,
        status: 'queued',
        queueIndex: 0,
      });
      await insertTicket(pools.pvp, {
        chainId: CHAIN_ID,
        contract: CONTRACT_2,
        id: 500,
        wallet: carol.address,
        mode: 'direct',
        invitedWallet: bob.address,
        status: 'queued',
        queueIndex: 0,
      });

      // Queued public tickets on separate contracts for scoped /api/pvp/queue check
      await insertTicket(pools.pvp, {
        chainId: CHAIN_ID,
        contract: CONTRACT,
        id: 600,
        wallet: alice.address,
        mode: 'queue',
        tierUnits: TIER_20,
        status: 'queued',
        queueIndex: 1,
      });
      await insertTicket(pools.pvp, {
        chainId: CHAIN_ID,
        contract: CONTRACT_2,
        id: 601,
        wallet: carol.address,
        mode: 'queue',
        tierUnits: TIER_50,
        status: 'queued',
        queueIndex: 1,
      });

      const aliceAuth = await pvpLogin(app, alice);
      const bobAuth = await pvpLogin(app, bob);
      const carolAuth = await pvpLogin(app, carol);

      // Unscoped lookups collide and return 409
      expect((await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!)).response.status).toBe(409);
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId}/reveal`,
            { signature: pair1.sigNewer },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(409);
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId}/action`,
            { nonce: 0, kind: 'stand', visibleCommit: ZERO_COMMIT, signature: pair1.sigNewer },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(409);
      expect((await send(app, '/api/pvp/direct/500', undefined, bobAuth.cookie!)).response.status).toBe(409);

      const scope1 = `chainId=${CHAIN_ID}&contract=${CONTRACT}`;
      const scope2 = `chainId=${CHAIN_ID}&contract=${CONTRACT_2}`;

      // Scoped direct ticket lookups enforce per-contract authorization
      const direct1 = await send(app, `/api/pvp/direct/500?${scope1}`, undefined, aliceAuth.cookie!);
      expect(direct1.response.status).toBe(200);
      expect(direct1.json).toMatchObject({
        ticketId: 500,
        contract: CONTRACT,
        creatorWallet: bob.address.toLowerCase(),
        invitedWallet: alice.address.toLowerCase(),
      });
      expect((await send(app, `/api/pvp/direct/500?${scope1}`, undefined, carolAuth.cookie!)).response.status).toBe(
        403,
      );

      const direct2 = await send(app, `/api/pvp/direct/500?${scope2}`, undefined, carolAuth.cookie!);
      expect(direct2.response.status).toBe(200);
      expect(direct2.json).toMatchObject({
        ticketId: 500,
        contract: CONTRACT_2,
        creatorWallet: carol.address.toLowerCase(),
        invitedWallet: bob.address.toLowerCase(),
      });
      expect((await send(app, `/api/pvp/direct/500?${scope2}`, undefined, aliceAuth.cookie!)).response.status).toBe(
        403,
      );

      // Scoped /api/pvp/queue isolates queued counts and activeMatch per contract
      const q1 = await send(app, `/api/pvp/queue?${scope1}`, undefined, aliceAuth.cookie!);
      expect(q1.response.status).toBe(200);
      expect((q1.json?.tiers as { tierUnits: number; queuedCount: number }[]).find((t) => t.tierUnits === TIER_20)?.queuedCount).toBe(1);
      expect((q1.json?.tiers as { tierUnits: number; queuedCount: number }[]).find((t) => t.tierUnits === TIER_50)?.queuedCount).toBe(0);
      expect(q1.json?.activeMatch).toMatchObject({ matchId, contract: CONTRACT });

      const q2 = await send(app, `/api/pvp/queue?${scope2}`, undefined, carolAuth.cookie!);
      expect(q2.response.status).toBe(200);
      expect((q2.json?.tiers as { tierUnits: number; queuedCount: number }[]).find((t) => t.tierUnits === TIER_20)?.queuedCount).toBe(0);
      expect((q2.json?.tiers as { tierUnits: number; queuedCount: number }[]).find((t) => t.tierUnits === TIER_50)?.queuedCount).toBe(1);
      expect(q2.json?.activeMatch).toMatchObject({ matchId, contract: CONTRACT_2 });

      // Scoped match lookups and full gameplay on CONTRACT_2 leave CONTRACT untouched
      expect((await send(app, `/api/pvp/match/${matchId}?${scope1}`, undefined, carolAuth.cookie!)).response.status).toBe(
        403,
      );
      expect((await send(app, `/api/pvp/match/${matchId}?${scope2}`, undefined, aliceAuth.cookie!)).response.status).toBe(
        403,
      );

      await send(app, `/api/pvp/match/${matchId}/reveal?${scope2}`, { signature: pair2.sigNewer }, bobAuth.cookie!);
      const c2Acting = await send(
        app,
        `/api/pvp/match/${matchId}/reveal?${scope2}`,
        { signature: pair2.sigOlder },
        carolAuth.cookie!,
      );
      expect(c2Acting.response.status).toBe(200);
      expect(c2Acting.json?.status).toBe('acting');
      expect(c2Acting.json?.contract).toBe(CONTRACT_2);

      const hash0 = (c2Acting.json?.state as PvpPublicState).visibleCardsHash;
      const sig0 = await signPvpAction(bob, {
        chainId: CHAIN_ID,
        contract: CONTRACT_2,
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: hash0,
      });
      const act0 = await send(
        app,
        `/api/pvp/match/${matchId}/action?${scope2}`,
        { nonce: 0, kind: 'stand', visibleCommit: hash0, signature: sig0 },
        bobAuth.cookie!,
      );
      expect(act0.response.status).toBe(200);

      const hash1 = (act0.json?.state as PvpPublicState).visibleCardsHash;
      const sig1 = await signPvpAction(carol, {
        chainId: CHAIN_ID,
        contract: CONTRACT_2,
        matchId,
        nonce: 1,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: hash1,
      });
      const act1 = await send(
        app,
        `/api/pvp/match/${matchId}/action?${scope2}`,
        { nonce: 1, kind: 'stand', visibleCommit: hash1, signature: sig1 },
        carolAuth.cookie!,
      );
      expect(act1.response.status).toBe(200);
      expect(act1.json?.status).toBe('ready');
      expect(act1.json?.contract).toBe(CONTRACT_2);

      const c1View = await send(app, `/api/pvp/match/${matchId}?${scope1}`, undefined, aliceAuth.cookie!);
      expect(c1View.response.status).toBe(200);
      expect(c1View.json?.status).toBe('reveal');
      expect(c1View.json?.newerRevealed).toBe(false);
      expect(c1View.json?.olderRevealed).toBe(false);
    });
  });

  describe('9. Tier 5 Test C1 — pvp-session.ts auth edge cases & rate limiting', () => {
    it('rejects expired/malformed cookies, allows idempotent logout, validates 400/401 bodies, and enforces per-IP rate limits', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      // Expired session row returns 401
      const aliceAuth = await pvpLogin(app, alice);
      expect(aliceAuth.response.status).toBe(200);
      await pools.pvp.query("UPDATE pvp_sessions SET expires_at = now() - interval '1 second'");
      expect((await send(app, '/api/pvp/queue', undefined, aliceAuth.cookie!)).response.status).toBe(401);

      // Malformed / non-64-hex cookie returns 401; logout without/with malformed cookie returns 200
      expect((await send(app, '/api/pvp/queue', undefined, 'fbj_pvp=badtoken')).response.status).toBe(401);
      const noCookieLogout = await send(app, '/api/pvp/logout', {});
      expect(noCookieLogout.response.status).toBe(200);
      expect(noCookieLogout.json).toEqual({ ok: true });
      const badCookieLogout = await send(app, '/api/pvp/logout', {}, 'fbj_pvp=badtoken');
      expect(badCookieLogout.response.status).toBe(200);
      expect(badCookieLogout.json).toEqual({ ok: true });

      // Non-JSON body and non-object JSON array -> 400
      const nonJson = await app.request('/api/pvp/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not-json',
      });
      expect(nonJson.status).toBe(400);

      const arrayJson = await send(app, '/api/pvp/session', []);
      expect(arrayJson.response.status).toBe(400);

      // Missing issuedAt, invalid address, zero address -> 400
      const missingField = await send(app, '/api/pvp/session', {
        address: alice.address,
        message: 'm',
        signature: `0x${'11'.repeat(65)}`,
      });
      expect(missingField.response.status).toBe(400);

      const badAddr = await pvpLogin(app, alice, { address: '0x123' });
      expect(badAddr.response.status).toBe(400);

      const zeroAddr = await pvpLogin(app, alice, {
        address: '0x0000000000000000000000000000000000000000',
      });
      expect(zeroAddr.response.status).toBe(400);

      // Impossible calendar ISO timestamp -> 401
      const badCalendar = await pvpLogin(app, alice, { issuedAt: '2026-99-99T00:00:00Z' });
      expect(badCalendar.response.status).toBe(401);

      // Rate limit: 20 bad attempts for IP-A trigger 429 on 21st even with valid sig; IP-B unaffected
      const postSessionFromIp = async (ip: string, valid: boolean) => {
        const issuedAt = new Date().toISOString();
        const message = `freebj:pvp:login\n${issuedAt}`;
        const signature = valid
          ? await alice.signMessage({ message })
          : await bob.signMessage({ message });
        return app.request('/api/pvp/session', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': ip,
          },
          body: JSON.stringify({ address: alice.address, message, signature, issuedAt }),
        });
      };

      const ipA = '198.51.100.10';
      const ipB = '198.51.100.11';
      const ipC = '198.51.100.12';

      for (let i = 0; i < 20; i += 1) {
        const r = await postSessionFromIp(ipA, false);
        expect(r.status).toBe(401);
      }
      expect((await postSessionFromIp(ipA, true)).status).toBe(429);
      expect((await postSessionFromIp(ipB, true)).status).toBe(200);

      // Successful login on IP-C clears prior failures so 5 + 19 failures don't reach limit 20
      for (let i = 0; i < 5; i += 1) {
        expect((await postSessionFromIp(ipC, false)).status).toBe(401);
      }
      expect((await postSessionFromIp(ipC, true)).status).toBe(200);
      for (let i = 0; i < 19; i += 1) {
        expect((await postSessionFromIp(ipC, false)).status).toBe(401);
      }
      expect((await postSessionFromIp(ipC, true)).status).toBe(200);
    });
  });

  describe('10. Tier 5 Test C2 — routes/pvp.ts concurrency races & boundary validation', () => {
    it('serializes concurrent reveal and concurrent action requests cleanly and validates scope/params', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const { sigNewer, sigOlder } = await signRevealsForTicketPair(alice, bob, 702, 701);
      const { matchId } = findMatchIdFor(sigNewer, sigOlder, (_id, res) => !res.done);

      await seedPairedMatch(pools.pvp, {
        matchId,
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 702,
        ticketOlderId: 701,
      });

      const aliceAuth = await pvpLogin(app, alice);
      const bobAuth = await pvpLogin(app, bob);

      // Concurrent reveal race: both return 200 and match transitions cleanly to acting
      const [revA, revB] = await Promise.all([
        send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigNewer }, aliceAuth.cookie!),
        send(app, `/api/pvp/match/${matchId}/reveal`, { signature: sigOlder }, bobAuth.cookie!),
      ]);
      expect(revA.response.status).toBe(200);
      expect(revB.response.status).toBe(200);
      expect([revA.json?.status, revB.json?.status]).toContain('acting');

      const afterReveal = await send(app, `/api/pvp/match/${matchId}`, undefined, aliceAuth.cookie!);
      expect(afterReveal.json?.status).toBe('acting');
      const revealCount = await pools.pvp.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM reveals WHERE ticket_id IN (701, 702)',
      );
      expect(revealCount.rows[0]?.count).toBe(2);

      // Concurrent action race on nonce=0 -> [200, 400] and exactly 1 action row
      const hash0 = (afterReveal.json?.state as PvpPublicState).visibleCardsHash;
      const sig0 = await signPvpAction(alice, {
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: hash0,
      });
      const [actA, actB] = await Promise.all([
        send(
          app,
          `/api/pvp/match/${matchId}/action`,
          { nonce: 0, kind: 'stand', visibleCommit: hash0, signature: sig0 },
          aliceAuth.cookie!,
        ),
        send(
          app,
          `/api/pvp/match/${matchId}/action`,
          { nonce: 0, kind: 'stand', visibleCommit: hash0, signature: sig0 },
          aliceAuth.cookie!,
        ),
      ]);
      expect([actA.response.status, actB.response.status].sort((a, b) => a - b)).toEqual([200, 400]);
      const actionCount = await pools.pvp.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM actions WHERE match_id = $1',
        [matchId],
      );
      expect(actionCount.rows[0]?.count).toBe(1);

      // Non-self-play requestedTicketId checks and idempotent duplicate reveal
      const pair2 = await signRevealsForTicketPair(alice, bob, 712, 711);
      const { matchId: matchId2 } = findMatchIdFor(
        pair2.sigNewer,
        pair2.sigOlder,
        (id, res) => id !== matchId && !res.done,
      );
      await seedPairedMatch(pools.pvp, {
        matchId: matchId2,
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 712,
        ticketOlderId: 711,
      });

      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId2}/reveal`,
            { signature: pair2.sigNewer, ticketId: 711 },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(403);
      expect(
        (
          await send(
            app,
            `/api/pvp/match/${matchId2}/reveal`,
            { signature: pair2.sigNewer, ticketId: 999999 },
            aliceAuth.cookie!,
          )
        ).response.status,
      ).toBe(400);
      for (const badTid of ['01', -1, 1.5]) {
        expect(
          (
            await send(
              app,
              `/api/pvp/match/${matchId2}/reveal`,
              { signature: pair2.sigNewer, ticketId: badTid },
              aliceAuth.cookie!,
            )
          ).response.status,
        ).toBe(400);
      }

      const firstReveal = await send(
        app,
        `/api/pvp/match/${matchId2}/reveal`,
        { signature: pair2.sigNewer },
        aliceAuth.cookie!,
      );
      expect(firstReveal.response.status).toBe(200);
      const dupReveal = await send(
        app,
        `/api/pvp/match/${matchId2}/reveal`,
        { signature: pair2.sigNewer },
        aliceAuth.cookie!,
      );
      expect(dupReveal.response.status).toBe(200);
      expect(dupReveal.json?.newerRevealed).toBe(true);

      // Query/path boundary validation
      expect((await send(app, '/api/pvp/queue?chainId=-1', undefined, aliceAuth.cookie!)).response.status).toBe(400);
      expect((await send(app, '/api/pvp/queue?chainId=abc', undefined, aliceAuth.cookie!)).response.status).toBe(400);
      expect((await send(app, '/api/pvp/queue?contract=0x123', undefined, aliceAuth.cookie!)).response.status).toBe(400);
      expect((await send(app, '/api/pvp/queue?chainId=0', undefined, aliceAuth.cookie!)).response.status).toBe(200);
      expect((await send(app, '/api/pvp/match/01', undefined, aliceAuth.cookie!)).response.status).toBe(400);
      expect((await send(app, '/api/pvp/match/abc', undefined, aliceAuth.cookie!)).response.status).toBe(400);
      expect((await send(app, '/api/pvp/direct/01', undefined, aliceAuth.cookie!)).response.status).toBe(400);
    });
  });

  describe('11. Tier 5 Test C3 — src/app.ts healthcheck & isolated CSP per route', () => {
    it('isolates CSP per HTML route and fails /api/health with 500 when pvp pool rejects', async () => {
      const pools = await getPools();
      const staticDir = mkdtempSync(join(tmpdir(), 'freebj-static-'));
      try {
        for (const file of ['index.html', 'admin.html', 'rps.html', 'pvp.html']) {
          writeFileSync(join(staticDir, file), `<!doctype html><html><body>${file}</body></html>`);
        }

        const app = createApp({
          leaderboard: pools.leaderboard,
          admin: pools.admin,
          pvp: pools.pvp,
          shoeSource: () => [],
          cookieSecure: false,
          staticDir,
          rpsRpcUrl: 'https://rps-rpc.example',
          pvpRpcUrl: 'https://pvp-rpc.example',
        });

        const home = await app.request('/');
        expect(home.status).toBe(200);
        const homeCsp = home.headers.get('content-security-policy') ?? '';
        expect(homeCsp).toContain("connect-src 'self';");
        expect(homeCsp).not.toContain('rps-rpc.example');
        expect(homeCsp).not.toContain('pvp-rpc.example');

        const admin = await app.request('/admin');
        expect(admin.status).toBe(200);
        const adminCsp = admin.headers.get('content-security-policy') ?? '';
        expect(adminCsp).toContain("connect-src 'self';");

        const rps = await app.request('/rps');
        expect(rps.status).toBe(200);
        const rpsCsp = rps.headers.get('content-security-policy') ?? '';
        expect(rpsCsp).toContain('https://rps-rpc.example');
        expect(rpsCsp).not.toContain('pvp-rpc.example');

        for (const pvpPath of ['/pvp', '/pvp/']) {
          const pvp = await app.request(pvpPath);
          expect(pvp.status).toBe(200);
          const pvpCsp = pvp.headers.get('content-security-policy') ?? '';
          expect(pvpCsp).toContain('https://pvp-rpc.example');
          expect(pvpCsp).not.toContain('rps-rpc.example');
          expect(pvp.headers.get('cache-control')).toBe('no-cache');
          expect(pvp.headers.get('x-frame-options')).toBe('DENY');
          expect(pvp.headers.get('x-content-type-options')).toBe('nosniff');
        }

        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
          const brokenApp = createApp({
            leaderboard: pools.leaderboard,
            admin: pools.admin,
            pvp: {
              query: async () => {
                throw new Error('pvp pool down');
              },
            } as unknown as pg.Pool,
            shoeSource: () => [],
            cookieSecure: false,
          });
          const health = await brokenApp.request('/api/health');
          expect(health.status).toBe(500);
        } finally {
          errSpy.mockRestore();
        }
      } finally {
        rmSync(staticDir, { recursive: true, force: true });
      }
    });
  });

  describe('12. Tier 5 Test C4 — src/chain/indexer.ts & submit.ts white-box integration', () => {
    const ESCROW_A = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as Address;
    const ESCROW_B = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as Address;
    const FEE_ADDR = carol.address as Address;

    function rpcLog(params: {
      address: Address;
      topics: readonly (Hex | Hex[] | null)[];
      data: Hex;
      blockNumber: bigint;
      txHash: Hex;
      logIndex: number;
    }) {
      return {
        address: params.address,
        topics: params.topics as Hex[],
        data: params.data,
        blockNumber: toHex(params.blockNumber),
        transactionHash: params.txHash,
        transactionIndex: '0x0',
        blockHash: zeroHash,
        logIndex: toHex(params.logIndex),
        removed: false,
      };
    }

    function makeBlock(num: bigint, tsSec: bigint) {
      return {
        hash: zeroHash,
        parentHash: zeroHash,
        sha3Uncles: zeroHash,
        miner: FEE_ADDR,
        stateRoot: zeroHash,
        transactionsRoot: zeroHash,
        receiptsRoot: zeroHash,
        logsBloom: `0x${'00'.repeat(256)}`,
        difficulty: '0x0',
        number: toHex(num),
        gasLimit: '0x1c9c380',
        gasUsed: '0x0',
        timestamp: toHex(tsSec),
        extraData: '0x',
        mixHash: zeroHash,
        nonce: '0x0000000000000000',
        baseFeePerGas: '0x3b9aca00',
        transactions: [],
        uncles: [],
      };
    }

    it('indexes all Escrow events, handles self-play claims, prevents logIndex-shift reorg double-credit (Bug 2), and rolls back missing parents', async () => {
      const pools = await getPools();
      const chain = defineChain({
        id: 31337,
        name: 'Anvil',
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
      });

      let finalizedBlock: bigint | Error = 0n;
      let latestBlock = 5n;
      let currentLogs: ReturnType<typeof rpcLog>[] = [];
      const timestamps = new Map<bigint, bigint>([
        [1n, 1_700_000_100n],
        [2n, 1_700_000_200n],
        [3n, 1_700_000_300n],
        [4n, 1_700_000_400n],
        [5n, 1_700_000_500n],
        [6n, 1_700_000_600n],
        [7n, 1_700_000_700n],
      ]);

      const transport = custom({
        async request({ method, params }) {
          if (method === 'eth_chainId') return '0x7a69';
          if (method === 'eth_blockNumber') return toHex(latestBlock);
          if (method === 'eth_getBlockByNumber') {
            const [tag] = params as [string, boolean];
            if (tag === 'finalized') {
              if (finalizedBlock instanceof Error) throw finalizedBlock;
              return makeBlock(finalizedBlock, timestamps.get(finalizedBlock) ?? 1_700_000_000n);
            }
            if (tag === 'latest') {
              return makeBlock(latestBlock, timestamps.get(latestBlock) ?? 1_700_000_000n);
            }
            const bNum = BigInt(tag);
            return makeBlock(bNum, timestamps.get(bNum) ?? 1_700_000_000n);
          }
          if (method === 'eth_getLogs') {
            const [filter] = params as [{ fromBlock: Hex; toBlock: Hex }];
            const from = BigInt(filter.fromBlock);
            const to = BigInt(filter.toBlock);
            return currentLogs.filter((l) => {
              const bn = BigInt(l.blockNumber);
              return bn >= from && bn <= to;
            });
          }
          if (method === 'eth_call') {
            const [callReq] = params as [{ data: Hex }];
            const decoded = decodeFunctionData({ abi: ESCROW_ABI, data: callReq.data });
            if (decoded.functionName === 'feeRecipient') {
              return encodeFunctionResult({
                abi: ESCROW_ABI,
                functionName: 'feeRecipient',
                result: FEE_ADDR,
              });
            }
          }
          throw new Error(`Unexpected RPC method: ${method}`);
        },
      });

      const publicClient = createPublicClient({ chain, transport });

      // 1. Non-31337 chainId must fail if finalized fails (no latest fallback)
      finalizedBlock = new Error('finalized unsupported');
      await expect(
        indexOnce({
          pool: pools.pvp,
          publicClient,
          chainId: 1,
          escrowAddress: ESCROW_A,
        }),
      ).rejects.toThrow(/Failed to read finalized block/);

      // 2. Chain 31337 falls back to latest when finalized == 0n and latest > 0n
      finalizedBlock = 0n;
      latestBlock = 3n;
      const tx1 = `0x${'a1'.repeat(32)}` as Hex;
      const tx2 = `0x${'a2'.repeat(32)}` as Hex;
      const tx3 = `0x${'a3'.repeat(32)}` as Hex;
      const tx4 = `0x${'a4'.repeat(32)}` as Hex;
      const tx5 = `0x${'a5'.repeat(32)}` as Hex;
      const tx6 = `0x${'a6'.repeat(32)}` as Hex;
      const tx7 = `0x${'a7'.repeat(32)}` as Hex;

      currentLogs = [
        rpcLog({
          address: ESCROW_A,
          blockNumber: 1n,
          txHash: tx1,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Queued',
            args: { ticketId: 1n, wallet: bob.address },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, bytes32, uint64'), [
            BigInt(TIER_20),
            ZERO_COMMIT,
            1n,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 1n,
          txHash: tx2,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Queued',
            args: { ticketId: 2n, wallet: alice.address },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, bytes32, uint64'), [
            BigInt(TIER_20),
            ZERO_COMMIT,
            2n,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 2n,
          txHash: tx3,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Paired',
            args: { matchId: 1n, ticketNewer: 2n, ticketOlder: 1n },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, uint64'), [
            BigInt(TIER_20),
            1_700_000_800n,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 2n,
          txHash: tx4,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'DirectCreated',
            args: { ticketId: 3n, creator: alice.address, opponent: bob.address },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, bytes32'), [
            BigInt(TIER_50),
            ZERO_COMMIT,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 2n,
          txHash: tx5,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'DirectJoined',
            args: { matchId: 2n, creatorTicketId: 3n, joinerTicketId: 4n },
          }),
          data: encodeAbiParameters(parseAbiParameters('address, bytes32'), [
            bob.address,
            ZERO_COMMIT,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 2n,
          txHash: tx5,
          logIndex: 1,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Paired',
            args: { matchId: 2n, ticketNewer: 4n, ticketOlder: 3n },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, uint64'), [
            BigInt(TIER_50),
            1_700_000_900n,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 2n,
          txHash: tx6,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Queued',
            args: { ticketId: 5n, wallet: carol.address },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, bytes32, uint64'), [
            BigInt(TIER_20),
            ZERO_COMMIT,
            3n,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 3n,
          txHash: tx7,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Cancelled',
            args: { ticketId: 5n, wallet: carol.address },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256'), [BigInt(TIER_20)]),
        }),
      ];

      const res1 = await indexOnce({
        pool: pools.pvp,
        publicClient,
        chainId: 31337,
        escrowAddress: ESCROW_A,
      });
      expect(res1.applied).toBe(8);
      expect(res1.cursorAfter).toBe(3n);

      // Verify Settled (result=0), Refunded, Claimed, and Bug 2 reorg logIndex shift
      latestBlock = 5n;
      const settleTx = `0x${'b1'.repeat(32)}` as Hex;
      const refundTx = `0x${'b2'.repeat(32)}` as Hex;
      const claimTx = `0x${'b3'.repeat(32)}` as Hex;

      currentLogs.push(
        rpcLog({
          address: ESCROW_A,
          blockNumber: 4n,
          txHash: settleTx,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Settled',
            args: { matchId: 1n },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint8, uint256'), [0, 40_000n]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 4n,
          txHash: refundTx,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Refunded',
            args: { matchId: 2n },
          }),
          data: encodeAbiParameters(parseAbiParameters('address, address, uint256'), [
            bob.address,
            alice.address,
            BigInt(TIER_50),
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 5n,
          txHash: claimTx,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Claimed',
            args: { wallet: alice.address },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256'), [89_960_000n]),
        }),
      );

      const res2 = await indexOnce({
        pool: pools.pvp,
        publicClient,
        chainId: 31337,
        escrowAddress: ESCROW_A,
      });
      expect(res2.applied).toBe(3);

      const claimsBeforeReorg = await pools.pvp.query<{
        match_id: number;
        wallet: string;
        kind: string;
        amount_units: number;
        claim_tx: string | null;
      }>('SELECT match_id, wallet, kind, amount_units, claim_tx FROM claims ORDER BY match_id, kind, wallet');
      expect(claimsBeforeReorg.rows).toEqual([
        { match_id: 1, wallet: FEE_ADDR.toLowerCase(), kind: 'fee', amount_units: 40_000, claim_tx: null },
        { match_id: 1, wallet: alice.address.toLowerCase(), kind: 'win', amount_units: 39_960_000, claim_tx: claimTx },
        { match_id: 2, wallet: bob.address.toLowerCase(), kind: 'refund', amount_units: 50_000_000, claim_tx: null },
        { match_id: 2, wallet: alice.address.toLowerCase(), kind: 'refund', amount_units: 50_000_000, claim_tx: claimTx },
      ]);

      // Bug 2 regression: re-org shifts Settled & Refunded logIndex from 0 -> 1 inside blocksBack window
      latestBlock = 6n;
      currentLogs = currentLogs.map((l) =>
        l.transactionHash === settleTx || l.transactionHash === refundTx
          ? { ...l, logIndex: toHex(1) }
          : l,
      );
      await indexOnce({
        pool: pools.pvp,
        publicClient,
        chainId: 31337,
        escrowAddress: ESCROW_A,
      });
      const claimsAfterReorg = await pools.pvp.query<{
        match_id: number;
        wallet: string;
        kind: string;
        amount_units: number;
      }>('SELECT match_id, wallet, kind, amount_units FROM claims ORDER BY match_id, kind, wallet');
      expect(claimsAfterReorg.rows).toEqual([
        { match_id: 1, wallet: FEE_ADDR.toLowerCase(), kind: 'fee', amount_units: 40_000 },
        { match_id: 1, wallet: alice.address.toLowerCase(), kind: 'win', amount_units: 39_960_000 },
        { match_id: 2, wallet: bob.address.toLowerCase(), kind: 'refund', amount_units: 50_000_000 },
        { match_id: 2, wallet: alice.address.toLowerCase(), kind: 'refund', amount_units: 50_000_000 },
      ]);

      // Self-play push (Settled result=2) & self-play Refunded accumulate 2 * tierUnits in 1 claim row
      latestBlock = 7n;
      currentLogs.push(
        rpcLog({
          address: ESCROW_A,
          blockNumber: 6n,
          txHash: `0x${'c1'.repeat(32)}` as Hex,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Queued',
            args: { ticketId: 10n, wallet: alice.address },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, bytes32, uint64'), [
            BigInt(TIER_20),
            ZERO_COMMIT,
            4n,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 6n,
          txHash: `0x${'c2'.repeat(32)}` as Hex,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Queued',
            args: { ticketId: 11n, wallet: alice.address },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, bytes32, uint64'), [
            BigInt(TIER_20),
            ZERO_COMMIT,
            5n,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 6n,
          txHash: `0x${'c3'.repeat(32)}` as Hex,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Paired',
            args: { matchId: 3n, ticketNewer: 11n, ticketOlder: 10n },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint256, uint64'), [
            BigInt(TIER_20),
            1_700_001_000n,
          ]),
        }),
        rpcLog({
          address: ESCROW_A,
          blockNumber: 7n,
          txHash: `0x${'c4'.repeat(32)}` as Hex,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'Settled',
            args: { matchId: 3n },
          }),
          data: encodeAbiParameters(parseAbiParameters('uint8, uint256'), [2, 0n]),
        }),
      );
      await indexOnce({
        pool: pools.pvp,
        publicClient,
        chainId: 31337,
        escrowAddress: ESCROW_A,
      });
      const selfPushClaim = await pools.pvp.query<{ amount_units: number; kind: string }>(
        'SELECT amount_units, kind FROM claims WHERE match_id = 3',
      );
      expect(selfPushClaim.rows).toEqual([{ amount_units: 2 * TIER_20, kind: 'refund' }]);

      // Chain 31337 skips pass with warning when targetBlock < lastFinalized
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        latestBlock = 4n;
        const skipped = await indexOnce({
          pool: pools.pvp,
          publicClient,
          chainId: 31337,
          escrowAddress: ESCROW_A,
        });
        expect(skipped.applied).toBe(0);
        expect(skipped.cursorAfter).toBe(7n);
      } finally {
        warnSpy.mockRestore();
      }

      // Missing parent rollback: DirectJoined without DirectCreated on ESCROW_B rolls back cursor & logs
      await pools.pvp.query(
        'TRUNCATE TABLE actions, reveals, claims, matches, tickets, pvp_sessions, chain_logs, chain_cursors',
      );
      latestBlock = 1n;
      currentLogs = [
        rpcLog({
          address: ESCROW_B,
          blockNumber: 1n,
          txHash: `0x${'d1'.repeat(32)}` as Hex,
          logIndex: 0,
          topics: encodeEventTopics({
            abi: ESCROW_EVENTS,
            eventName: 'DirectJoined',
            args: { matchId: 99n, creatorTicketId: 888n, joinerTicketId: 889n },
          }),
          data: encodeAbiParameters(parseAbiParameters('address, bytes32'), [
            bob.address,
            ZERO_COMMIT,
          ]),
        }),
      ];
      await expect(
        indexOnce({
          pool: pools.pvp,
          publicClient,
          chainId: 31337,
          escrowAddress: ESCROW_B,
        }),
      ).rejects.toThrow(/Creator ticket 888 not found/);
      expect((await pools.pvp.query<{ c: number }>('SELECT count(*)::int AS c FROM chain_cursors')).rows[0]?.c).toBe(0);
      expect((await pools.pvp.query<{ c: number }>('SELECT count(*)::int AS c FROM chain_logs')).rows[0]?.c).toBe(0);
    });

    it('drives submitLockPairs and submitSettles including direct isolation, nonce guards, on-chain status checks, and revert swallowing', async () => {
      const pools = await getPools();
      const chain = defineChain({
        id: 31337,
        name: 'Anvil',
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
      });
      const submitAccount = { address: carol.address, type: 'json-rpc' } as unknown as Account;

      let simulateError: { errorName: 'NotEnoughTickets' | 'MatchNotPaired' } | null = null;
      let matchOnChainStatus = 1;
      const sentCalls: Array<{ fnName: string; args: readonly unknown[] }> = [];
      let txSeq = 1;

      const transport = custom({
        async request({ method, params }) {
          if (method === 'eth_chainId') return '0x7a69';
          if (method === 'eth_call') {
            const [callReq] = params as [{ data: Hex }];
            const decoded = decodeFunctionData({ abi: ESCROW_ABI, data: callReq.data });
            if (decoded.functionName === 'matches') {
              return encodeFunctionResult({
                abi: ESCROW_ABI,
                functionName: 'matches',
                result: [
                  alice.address,
                  2n,
                  matchOnChainStatus,
                  false,
                  bob.address,
                  1n,
                  BigInt(TIER_20),
                  1_700_000_000n,
                ],
              });
            }
            if (simulateError) {
              const data = encodeErrorResult({
                abi: ESCROW_ABI,
                errorName: simulateError.errorName,
              });
              throw new RawContractError({
                data,
                message: `execution reverted: ${simulateError.errorName}`,
              });
            }
            if (decoded.functionName === 'lockPair') {
              return encodeFunctionResult({
                abi: ESCROW_ABI,
                functionName: 'lockPair',
                result: 1n,
              });
            }
            if (decoded.functionName === 'settle') {
              return '0x';
            }
          }
          if (method === 'eth_sendTransaction') {
            const [txReq] = params as [{ data: Hex }];
            const decoded = decodeFunctionData({ abi: ESCROW_ABI, data: txReq.data });
            sentCalls.push({
              fnName: decoded.functionName,
              args: (decoded.args ?? []) as readonly unknown[],
            });
            return `0x${String(txSeq++).padStart(64, '0')}` as Hex;
          }
          if (method === 'eth_getTransactionReceipt') {
            const [hash] = params as [Hex];
            return {
              blockHash: zeroHash,
              blockNumber: '0x1',
              contractAddress: null,
              cumulativeGasUsed: '0x5208',
              effectiveGasPrice: '0x3b9aca00',
              from: carol.address,
              gasUsed: '0x5208',
              logs: [],
              logsBloom: `0x${'00'.repeat(256)}`,
              status: '0x1',
              to: ESCROW_A,
              transactionHash: hash,
              transactionIndex: '0x0',
              type: '0x2',
            };
          }
          throw new Error(`Unhandled RPC: ${method}`);
        },
      });

      const publicClient = createPublicClient({ chain, transport });
      const walletClient = createWalletClient({ chain, transport });

      // 1. Mixed 1 queue + 1 direct ticket in TIER_20 -> submitLockPairs ignores direct ticket (0)
      await insertTicket(pools.pvp, {
        contract: ESCROW_A,
        id: 1,
        wallet: alice.address,
        mode: 'queue',
        tierUnits: TIER_20,
        queueIndex: 1,
      });
      await insertTicket(pools.pvp, {
        contract: ESCROW_A,
        id: 2,
        wallet: bob.address,
        mode: 'direct',
        invitedWallet: carol.address,
        tierUnits: TIER_20,
        queueIndex: 0,
      });
      expect(
        await submitLockPairs({
          pool: pools.pvp,
          publicClient,
          walletClient,
          account: submitAccount,
          chainId: CHAIN_ID,
          escrowAddress: ESCROW_A,
        }),
      ).toBe(0);
      expect(sentCalls).toHaveLength(0);

      // 2. Second queue ticket in TIER_20 -> submits lockPair(TIER_20); NotEnoughTickets swallowed
      await insertTicket(pools.pvp, {
        contract: ESCROW_A,
        id: 3,
        wallet: bob.address,
        mode: 'queue',
        tierUnits: TIER_20,
        queueIndex: 2,
      });
      expect(
        await submitLockPairs({
          pool: pools.pvp,
          publicClient,
          walletClient,
          account: submitAccount,
          chainId: CHAIN_ID,
          escrowAddress: ESCROW_A,
        }),
      ).toBe(1);
      expect(sentCalls[0]!.fnName).toBe('lockPair');
      expect(sentCalls[0]!.args).toEqual([BigInt(TIER_20)]);

      simulateError = { errorName: 'NotEnoughTickets' };
      expect(
        await submitLockPairs({
          pool: pools.pvp,
          publicClient,
          walletClient,
          account: submitAccount,
          chainId: CHAIN_ID,
          escrowAddress: ESCROW_A,
        }),
      ).toBe(0);
      simulateError = null;

      // 3. submitSettles: non-contiguous nonces, status !== 1, MatchNotPaired swallow, valid settle
      const { sigNewer, sigOlder } = await signRevealsForTicketPair(
        alice,
        bob,
        102,
        101,
        CHAIN_ID,
        ESCROW_A,
      );
      const { matchId, initial } = findMatchIdFor(sigNewer, sigOlder, (_id, res) => !res.done);
      await seedPairedMatch(pools.pvp, {
        contract: ESCROW_A,
        matchId,
        newerAccount: alice,
        olderAccount: bob,
        ticketNewerId: 102,
        ticketOlderId: 101,
        status: 'ready',
      });
      await pools.pvp.query(
        'INSERT INTO reveals (chain_id, contract, ticket_id, signature) VALUES ($1, $2, $3, $4), ($1, $2, $5, $6)',
        [CHAIN_ID, ESCROW_A.toLowerCase(), 102, sigNewer, 101, sigOlder],
      );

      const h0 = initial.currentVisibleCardsHash;
      const a0 = await signPvpAction(alice, {
        contract: ESCROW_A,
        matchId,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: h0,
      });
      const a1 = await signPvpAction(bob, {
        contract: ESCROW_A,
        matchId,
        nonce: 1,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: h0,
      });

      // Insert non-contiguous nonce 2 first -> skipped with warning
      await pools.pvp.query(
        `INSERT INTO actions (chain_id, contract, match_id, nonce, wallet, seat, kind, visible_commit, signature)
         VALUES ($1, $2, $3, 0, $4, 0, 'stand', $5, $6), ($1, $2, $3, 2, $7, 1, 'stand', $5, $8)`,
        [CHAIN_ID, ESCROW_A.toLowerCase(), matchId, alice.address.toLowerCase(), h0, a0, bob.address.toLowerCase(), a1],
      );
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(
          await submitSettles({
            pool: pools.pvp,
            publicClient,
            walletClient,
            account: submitAccount,
            chainId: CHAIN_ID,
            escrowAddress: ESCROW_A,
          }),
        ).toBe(0);
      } finally {
        warnSpy.mockRestore();
      }

      // Fix nonce to 1 -> skips when onChainStatus !== 1, swallows MatchNotPaired, then succeeds
      await pools.pvp.query(
        'UPDATE actions SET nonce = 1 WHERE chain_id = $1 AND contract = $2 AND match_id = $3 AND nonce = 2',
        [CHAIN_ID, ESCROW_A.toLowerCase(), matchId],
      );

      matchOnChainStatus = 2;
      expect(
        await submitSettles({
          pool: pools.pvp,
          publicClient,
          walletClient,
          account: submitAccount,
          chainId: CHAIN_ID,
          escrowAddress: ESCROW_A,
        }),
      ).toBe(0);

      matchOnChainStatus = 1;
      simulateError = { errorName: 'MatchNotPaired' };
      expect(
        await submitSettles({
          pool: pools.pvp,
          publicClient,
          walletClient,
          account: submitAccount,
          chainId: CHAIN_ID,
          escrowAddress: ESCROW_A,
        }),
      ).toBe(0);

      simulateError = null;
      sentCalls.length = 0;
      expect(
        await submitSettles({
          pool: pools.pvp,
          publicClient,
          walletClient,
          account: submitAccount,
          chainId: CHAIN_ID,
          escrowAddress: ESCROW_A,
        }),
      ).toBe(1);
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0]!.fnName).toBe('settle');
      expect(sentCalls[0]!.args[0]).toBe(BigInt(matchId));
      expect(sentCalls[0]!.args[1]).toBe(sigNewer);
      expect(sentCalls[0]!.args[2]).toBe(sigOlder);
      expect(sentCalls[0]!.args[3]).toEqual([
        { seat: 0, kind: 0, sig: a0 },
        { seat: 1, kind: 0, sig: a1 },
      ]);
    });

    it('serves authenticated GET /api/pvp/history with accurate W/L/P/Refund stats and netUnits', async () => {
      const pools = await getPools();
      const app = makeApp(pools);

      const unauth = await app.request('/api/pvp/history');
      expect(unauth.status).toBe(401);

      const aliceLogin = await pvpLogin(app, alice);
      const bobLogin = await pvpLogin(app, bob);
      const aliceCookie = aliceLogin.cookie!;
      const bobCookie = bobLogin.cookie!;

      // Seed 3 finished matches between Alice (newer) and Bob (older): 1 Alice win, 1 push, 1 refund
      await pools.pvp.query(
        `INSERT INTO matches (
           chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older,
           wallet_newer, wallet_older, status, refund_after, result, fee_units,
           payout_newer, payout_older, settle_tx
         ) VALUES
         ($1, $2, 701, 'queue', 20000000, 7011, 7012, $3, $4, 'settled', now() + interval '10 min', 'newer', 40000, 39960000, 0, $5),
         ($1, $2, 702, 'direct', 50000000, 7021, 7022, $3, $4, 'settled', now() + interval '10 min', 'push', 0, 50000000, 50000000, $6),
         ($1, $2, 703, 'queue', 100000000, 7031, 7032, $3, $4, 'refunded', now() - interval '1 min', NULL, 0, 100000000, 100000000, $7)`,
        [
          CHAIN_ID,
          CONTRACT.toLowerCase(),
          alice.address.toLowerCase(),
          bob.address.toLowerCase(),
          `0x${'11'.repeat(32)}`,
          `0x${'22'.repeat(32)}`,
          `0x${'33'.repeat(32)}`,
        ],
      );

      const badLimit = await app.request(
        `/api/pvp/history?chainId=${CHAIN_ID}&contract=${CONTRACT}&limit=999`,
        { headers: { cookie: aliceCookie } },
      );
      expect(badLimit.status).toBe(400);

      const aliceRes = await app.request(
        `/api/pvp/history?chainId=${CHAIN_ID}&contract=${CONTRACT}`,
        { headers: { cookie: aliceCookie } },
      );
      expect(aliceRes.status).toBe(200);
      const aliceBody = (await aliceRes.json()) as {
        stats: { matchesPlayed: number; wins: number; losses: number; pushes: number; refunds: number; netUnits: number };
        matches: { matchId: number; outcome: string; netUnits: number }[];
      };
      expect(aliceBody.stats).toEqual({
        matchesPlayed: 3,
        wins: 1,
        losses: 0,
        pushes: 1,
        refunds: 1,
        netUnits: 19_960_000,
      });
      expect(aliceBody.matches.map((m) => [m.matchId, m.outcome, m.netUnits])).toEqual([
        [703, 'refunded', 0],
        [702, 'push', 0],
        [701, 'win', 19_960_000],
      ]);

      const bobRes = await app.request(
        `/api/pvp/history?chainId=${CHAIN_ID}&contract=${CONTRACT}`,
        { headers: { cookie: bobCookie } },
      );
      expect(bobRes.status).toBe(200);
      const bobBody = (await bobRes.json()) as {
        stats: { wins: number; losses: number; pushes: number; refunds: number; netUnits: number };
      };
      expect(bobBody.stats).toMatchObject({
        wins: 0,
        losses: 1,
        pushes: 1,
        refunds: 1,
        netUnits: -20_000_000,
      });
    });
  });
});
