/**
 * Standalone Playwright Chromium check for `/pvp` iPhone UX, QR SVG,
 * iOS Share/AirDrop, wallet deep-links, and two-wallet direct-match join flow.
 *
 * Usage:
 *   npx tsx scripts/pvp/ui-check.ts
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { build as viteBuild } from 'vite';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  parseAbi,
  type AbiEvent,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverEip191Address } from '../../src/auth/eip191.ts';
import {
  computeActionStructHash,
  formatRevealMessage,
  playPvp,
  PVP_TIER_UNITS,
  toPvpPublicState,
  type PvpActionKind,
  type PvpSeat,
} from '../../src/game/pvp.ts';
import { bytesToHex, hexToBytes, keccak256Hex } from '../../src/game/keccak.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const DIST_WEB = join(ROOT, 'dist/web');

const CHAIN_ID = 31337;
const ESCROW_ADDR = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as Address;
const USDC_ADDR = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as Address;
const ALICE_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const BOB_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;

const aliceAccount = privateKeyToAccount(ALICE_KEY);
const bobAccount = privateKeyToAccount(BOB_KEY);

const ESCROW_ABI = parseAbi([
  'function usdc() view returns (address)',
  'function paused() view returns (bool)',
  'function nextTicketId() view returns (uint64)',
  'function claimable(address account) view returns (uint256)',
  'function tickets(uint64 ticketId) view returns (address wallet, uint8 status, bool isDirect, uint64 queueIndex, address invitedOpponent, uint64 prev, uint64 next, uint64 matchId, uint64 tier, bytes32 commit)',
  'function createDirect(uint256 tier, bytes32 commit, address opponent) returns (uint64 ticketId)',
  'function createDirectWithAuthorization(uint256 tier, bytes32 commit, address opponent, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) returns (uint64 ticketId)',
  'function joinDirect(uint64 creatorTicketId, bytes32 commit) returns (uint64 matchId)',
  'function joinDirectWithAuthorization(uint64 creatorTicketId, bytes32 commit, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) returns (uint64 matchId)',
  'function settle(uint64 matchId, bytes sigNewer, bytes sigOlder, (uint8 seat, uint8 kind, bytes sig)[] actions)',
  'function claim()',
  'event DirectCreated(uint64 indexed ticketId, address indexed creator, address indexed opponent, uint256 tier, bytes32 commit)',
  'event DirectJoined(uint64 indexed matchId, uint64 indexed creatorTicketId, uint64 indexed joinerTicketId, address joiner, bytes32 joinerCommit)',
  'event Paired(uint64 indexed matchId, uint64 indexed ticketNewer, uint64 indexed ticketOlder, uint256 tier, uint64 refundAfter)',
  'event Settled(uint64 indexed matchId, uint8 result, uint256 fee)',
  'event Claimed(address indexed wallet, uint256 amount)',
]);

const USDC_ABI = parseAbi([
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function mint(address to, uint256 amount)',
]);

interface SimTicket {
  id: number;
  wallet: Address;
  status: 'queued' | 'paired' | 'closed';
  isDirect: boolean;
  invitedOpponent: Address;
  tierUnits: number;
  commit: Hex;
  matchId: number | null;
  queuedAt: string;
}

interface SimAction {
  nonce: number;
  wallet: string;
  seat: PvpSeat;
  kind: PvpActionKind;
  visibleCommit: string;
  signature: string;
}

interface SimMatch {
  id: number;
  mode: 'queue' | 'direct';
  tierUnits: number;
  ticketNewer: number;
  ticketOlder: number;
  walletNewer: Address;
  walletOlder: Address;
  status: 'reveal' | 'acting' | 'ready' | 'settled' | 'refunded';
  seatToAct: PvpSeat | null;
  refundAfter: string;
  reveals: Map<number, string>;
  actions: SimAction[];
  stateJson: ReturnType<typeof toPvpPublicState> | null;
  result: 'newer' | 'older' | 'push' | null;
  feeUnits: number | null;
  payoutNewer: number | null;
  payoutOlder: number | null;
  settleTx: string | null;
  createdAt: string;
}

interface SimReceipt {
  transactionHash: Hex;
  status: '0x1';
  blockNumber: '0x2';
  logs: {
    address: Address;
    topics: Hex[];
    data: Hex;
    blockNumber: '0x2';
    transactionHash: Hex;
    logIndex: string;
    blockHash: Hex;
    transactionIndex: '0x0';
    removed: false;
  }[];
}

class HarnessState {
  nextTicketId = 1;
  nextMatchId = 1;
  txCount = 1;
  balances = new Map<string, bigint>();
  claimable = new Map<string, bigint>();
  tickets = new Map<number, SimTicket>();
  matches = new Map<number, SimMatch>();
  receipts = new Map<string, SimReceipt>();
  sessions = new Map<string, string>();
}

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function startHarnessServer(state: HarnessState): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    try {
      await routeRequest(state, req, res);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });

  return new Promise((resolvePromise, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind server port'));
        return;
      }
      resolvePromise({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      });
    });
    server.on('error', reject);
  });
}

async function routeRequest(
  state: HarnessState,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = parsed.pathname;

  if (req.method === 'POST' && path === '/rpc') {
    const body = JSON.parse(await readBody(req)) as unknown;
    const items = Array.isArray(body) ? body : [body];
    const results = items.map((item) => handleRpc(state, item as { id: unknown; method: string; params?: unknown[] }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(body) ? results : results[0]));
    return;
  }

  if (path.startsWith('/api/pvp/')) {
    await handlePvpApi(state, req, res, path);
    return;
  }

  if (path === '/pvp' || path === '/pvp/') {
    const html = readFileSync(join(DIST_WEB, 'pvp.html'), 'utf8');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'content-security-policy':
        "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self' http://127.0.0.1:*; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(html);
    return;
  }

  if (path.startsWith('/assets/')) {
    const rel = path.replace(/^\/assets\//, '');
    const assetsRoot = normalize(join(DIST_WEB, 'assets'));
    const full = normalize(join(assetsRoot, rel));
    if (full.startsWith(`${assetsRoot}${sep}`) && existsSync(full)) {
      res.writeHead(200, {
        'content-type': CONTENT_TYPES[extname(full).toLowerCase()] ?? 'application/octet-stream',
      });
      res.end(readFileSync(full));
      return;
    }
  }

  res.writeHead(404);
  res.end('Not found');
}

function handleRpc(
  state: HarnessState,
  req: { id: unknown; method: string; params?: unknown[] },
): { jsonrpc: '2.0'; id: unknown; result?: unknown; error?: { code: number; message: string } } {
  const params = req.params ?? [];
  const ok = (result: unknown) => ({ jsonrpc: '2.0' as const, id: req.id, result });

  switch (req.method) {
    case 'eth_chainId':
      return ok(`0x${CHAIN_ID.toString(16)}`);
    case 'eth_getCode':
      return ok('0x6001');
    case 'eth_blockNumber':
      return ok('0x2');
    case 'eth_getBlockByNumber':
      return ok({
        number: '0x2',
        hash: `0x${'22'.repeat(32)}`,
        parentHash: `0x${'11'.repeat(32)}`,
        timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
        gasLimit: '0x1c9c380',
        gasUsed: '0x0',
        transactions: [],
      });
    case 'eth_getTransactionReceipt': {
      const txHash = String(params[0] ?? '').toLowerCase();
      return ok(state.receipts.get(txHash) ?? null);
    }
    case 'eth_call': {
      const callObj = params[0] as { to?: string; data?: Hex };
      return ok(simulateCall(state, (callObj.to ?? '').toLowerCase(), callObj.data ?? '0x'));
    }
    default:
      return ok(null);
  }
}

function simulateCall(state: HarnessState, to: string, data: Hex): Hex {
  if (to === ESCROW_ADDR.toLowerCase()) {
    const decoded = decodeFunctionData({ abi: ESCROW_ABI, data });
    if (decoded.functionName === 'usdc') {
      return encodeFunctionResult({ abi: ESCROW_ABI, functionName: 'usdc', result: USDC_ADDR });
    }
    if (decoded.functionName === 'paused') {
      return encodeFunctionResult({ abi: ESCROW_ABI, functionName: 'paused', result: false });
    }
    if (decoded.functionName === 'nextTicketId') {
      return encodeFunctionResult({
        abi: ESCROW_ABI,
        functionName: 'nextTicketId',
        result: BigInt(state.nextTicketId),
      });
    }
    if (decoded.functionName === 'claimable') {
      const acct = decoded.args[0].toLowerCase();
      return encodeFunctionResult({
        abi: ESCROW_ABI,
        functionName: 'claimable',
        result: state.claimable.get(acct) ?? 0n,
      });
    }
    if (decoded.functionName === 'tickets') {
      const id = Number(decoded.args[0]);
      const t = state.tickets.get(id);
      const statusNum = !t ? 0 : t.status === 'queued' ? 1 : t.status === 'paired' ? 2 : 3;
      return encodeFunctionResult({
        abi: ESCROW_ABI,
        functionName: 'tickets',
        result: [
          t?.wallet ?? '0x0000000000000000000000000000000000000000',
          statusNum,
          t?.isDirect ?? false,
          0n,
          t?.invitedOpponent ?? '0x0000000000000000000000000000000000000000',
          0n,
          0n,
          BigInt(t?.matchId ?? 0),
          BigInt(t?.tierUnits ?? 0),
          t?.commit ?? (`0x${'00'.repeat(32)}` as Hex),
        ],
      });
    }
  }

  if (to === USDC_ADDR.toLowerCase()) {
    const decoded = decodeFunctionData({ abi: USDC_ABI, data });
    if (decoded.functionName === 'name') {
      return encodeFunctionResult({ abi: USDC_ABI, functionName: 'name', result: 'Mock USDC' });
    }
    if (decoded.functionName === 'version') {
      return encodeFunctionResult({ abi: USDC_ABI, functionName: 'version', result: '2' });
    }
    if (decoded.functionName === 'decimals') {
      return encodeFunctionResult({ abi: USDC_ABI, functionName: 'decimals', result: 6 });
    }
    if (decoded.functionName === 'balanceOf') {
      const acct = decoded.args[0].toLowerCase();
      return encodeFunctionResult({
        abi: USDC_ABI,
        functionName: 'balanceOf',
        result: state.balances.get(acct) ?? 0n,
      });
    }
    if (decoded.functionName === 'allowance') {
      return encodeFunctionResult({ abi: USDC_ABI, functionName: 'allowance', result: 0n });
    }
    if (decoded.functionName === 'DOMAIN_SEPARATOR') {
      return encodeFunctionResult({
        abi: USDC_ABI,
        functionName: 'DOMAIN_SEPARATOR',
        result: `0x${'33'.repeat(32)}`,
      });
    }
    if (decoded.functionName === 'authorizationState') {
      return encodeFunctionResult({
        abi: USDC_ABI,
        functionName: 'authorizationState',
        result: false,
      });
    }
  }

  throw new Error(`Unsupported eth_call target=${to}`);
}

function encodeEventLog(params: {
  abi: typeof ESCROW_ABI;
  eventName: 'DirectCreated' | 'DirectJoined' | 'Paired' | 'Settled' | 'Claimed';
  args: Record<string, unknown>;
}): { topics: Hex[]; data: Hex } {
  const topics = encodeEventTopics({
    abi: params.abi,
    eventName: params.eventName,
    args: params.args as never,
  }) as Hex[];
  const eventItem = (params.abi as readonly { type: string; name?: string }[]).find(
    (item): item is AbiEvent => item.type === 'event' && item.name === params.eventName,
  );
  if (!eventItem) throw new Error(`Unknown event ${params.eventName}`);
  const nonIndexed = eventItem.inputs.filter((input) => !input.indexed);
  const data =
    nonIndexed.length === 0
      ? ('0x' as Hex)
      : encodeAbiParameters(
          nonIndexed,
          nonIndexed.map((input) => params.args[input.name!]),
        );
  return { topics, data };
}

function executeTx(state: HarnessState, from: Address, to: Address, data: Hex): Hex {
  const txHash = (`0x${(state.txCount++).toString(16).padStart(64, '0')}`) as Hex;
  const sender = from.toLowerCase();
  const logs: SimReceipt['logs'] = [];

  const pushLog = (encoded: { topics: Hex[]; data: Hex }, contractAddr: Address) => {
    logs.push({
      address: contractAddr,
      topics: encoded.topics,
      data: encoded.data,
      blockNumber: '0x2',
      transactionHash: txHash,
      logIndex: `0x${logs.length.toString(16)}`,
      blockHash: `0x${'22'.repeat(32)}`,
      transactionIndex: '0x0',
      removed: false,
    });
  };

  if (to.toLowerCase() === USDC_ADDR.toLowerCase()) {
    const decoded = decodeFunctionData({ abi: USDC_ABI, data });
    if (decoded.functionName === 'mint') {
      const recipient = decoded.args[0].toLowerCase();
      const amount = decoded.args[1];
      state.balances.set(recipient, (state.balances.get(recipient) ?? 0n) + amount);
    }
  } else if (to.toLowerCase() === ESCROW_ADDR.toLowerCase()) {
    const decoded = decodeFunctionData({ abi: ESCROW_ABI, data });
    if (
      decoded.functionName === 'createDirectWithAuthorization' ||
      decoded.functionName === 'createDirect'
    ) {
      const tier = Number(decoded.args[0]);
      const commit = decoded.args[1];
      const opponent = decoded.args[2];
      const ticketId = state.nextTicketId++;
      const bal = state.balances.get(sender) ?? 0n;
      if (bal < BigInt(tier)) throw new Error('InsufficientBalance');
      state.balances.set(sender, bal - BigInt(tier));
      state.tickets.set(ticketId, {
        id: ticketId,
        wallet: from,
        status: 'queued',
        isDirect: true,
        invitedOpponent: opponent,
        tierUnits: tier,
        commit,
        matchId: null,
        queuedAt: new Date().toISOString(),
      });
      pushLog(
        encodeEventLog({
          abi: ESCROW_ABI,
          eventName: 'DirectCreated',
          args: {
            ticketId: BigInt(ticketId),
            creator: from,
            opponent,
            tier: BigInt(tier),
            commit,
          },
        }),
        ESCROW_ADDR,
      );
    } else if (
      decoded.functionName === 'joinDirectWithAuthorization' ||
      decoded.functionName === 'joinDirect'
    ) {
      const creatorTicketId = Number(decoded.args[0]);
      const joinerCommit = decoded.args[1];
      const creatorTicket = state.tickets.get(creatorTicketId);
      if (!creatorTicket || creatorTicket.status !== 'queued' || !creatorTicket.isDirect) {
        throw new Error('TicketNotQueued');
      }
      if (creatorTicket.invitedOpponent.toLowerCase() !== sender) {
        throw new Error('NotInvitedOpponent');
      }
      const tier = creatorTicket.tierUnits;
      const bal = state.balances.get(sender) ?? 0n;
      if (bal < BigInt(tier)) throw new Error('InsufficientBalance');
      state.balances.set(sender, bal - BigInt(tier));

      const joinerTicketId = state.nextTicketId++;
      const matchId = state.nextMatchId++;
      creatorTicket.status = 'paired';
      creatorTicket.matchId = matchId;
      state.tickets.set(joinerTicketId, {
        id: joinerTicketId,
        wallet: from,
        status: 'paired',
        isDirect: true,
        invitedOpponent: '0x0000000000000000000000000000000000000000',
        tierUnits: tier,
        commit: joinerCommit,
        matchId,
        queuedAt: new Date().toISOString(),
      });

      const refundAfterSec = Math.floor(Date.now() / 1000) + 600;
      state.matches.set(matchId, {
        id: matchId,
        mode: 'direct',
        tierUnits: tier,
        ticketNewer: joinerTicketId,
        ticketOlder: creatorTicketId,
        walletNewer: from,
        walletOlder: creatorTicket.wallet,
        status: 'reveal',
        seatToAct: null,
        refundAfter: new Date(refundAfterSec * 1000).toISOString(),
        reveals: new Map(),
        actions: [],
        stateJson: null,
        result: null,
        feeUnits: null,
        payoutNewer: null,
        payoutOlder: null,
        settleTx: null,
        createdAt: new Date().toISOString(),
      });

      pushLog(
        encodeEventLog({
          abi: ESCROW_ABI,
          eventName: 'DirectJoined',
          args: {
            matchId: BigInt(matchId),
            creatorTicketId: BigInt(creatorTicketId),
            joinerTicketId: BigInt(joinerTicketId),
            joiner: from,
            joinerCommit,
          },
        }),
        ESCROW_ADDR,
      );
      pushLog(
        encodeEventLog({
          abi: ESCROW_ABI,
          eventName: 'Paired',
          args: {
            matchId: BigInt(matchId),
            ticketNewer: BigInt(joinerTicketId),
            ticketOlder: BigInt(creatorTicketId),
            tier: BigInt(tier),
            refundAfter: BigInt(refundAfterSec),
          },
        }),
        ESCROW_ADDR,
      );
    } else if (decoded.functionName === 'settle') {
      const matchId = Number(decoded.args[0]);
      const sigNewer = decoded.args[1];
      const sigOlder = decoded.args[2];
      const actionsArg = decoded.args[3];
      const match = state.matches.get(matchId);
      if (!match || match.status !== 'ready') throw new Error('MatchNotPaired');

      const play = playPvp({
        matchId: String(matchId),
        sigNewer,
        sigOlder,
        actions: actionsArg.map((a) => ({
          seat: (a.seat === 0 ? 0 : 1) as PvpSeat,
          kind: (a.kind === 0 ? 'stand' : 'hit') as PvpActionKind,
        })),
      });
      if (!play.done || !play.result) throw new Error('ActionOrder');
      const pot = BigInt(match.tierUnits) * 2n;
      const fee = play.result === 'push' ? 0n : pot / 1000n;
      const newerAddr = match.walletNewer.toLowerCase();
      const olderAddr = match.walletOlder.toLowerCase();
      if (play.result === 'push') {
        state.claimable.set(newerAddr, (state.claimable.get(newerAddr) ?? 0n) + BigInt(match.tierUnits));
        state.claimable.set(olderAddr, (state.claimable.get(olderAddr) ?? 0n) + BigInt(match.tierUnits));
      } else if (play.result === 'newer') {
        state.claimable.set(newerAddr, (state.claimable.get(newerAddr) ?? 0n) + (pot - fee));
      } else {
        state.claimable.set(olderAddr, (state.claimable.get(olderAddr) ?? 0n) + (pot - fee));
      }

      match.status = 'settled';
      match.result = play.result;
      match.feeUnits = Number(fee);
      match.payoutNewer = play.result === 'newer' ? Number(pot - fee) : play.result === 'push' ? match.tierUnits : 0;
      match.payoutOlder = play.result === 'older' ? Number(pot - fee) : play.result === 'push' ? match.tierUnits : 0;
      match.settleTx = txHash;

      pushLog(
        encodeEventLog({
          abi: ESCROW_ABI,
          eventName: 'Settled',
          args: {
            matchId: BigInt(matchId),
            result: play.result === 'newer' ? 0 : play.result === 'older' ? 1 : 2,
            fee,
          },
        }),
        ESCROW_ADDR,
      );
    } else if (decoded.functionName === 'claim') {
      const amount = state.claimable.get(sender) ?? 0n;
      if (amount === 0n) throw new Error('NothingToClaim');
      state.claimable.set(sender, 0n);
      state.balances.set(sender, (state.balances.get(sender) ?? 0n) + amount);
      pushLog(
        encodeEventLog({
          abi: ESCROW_ABI,
          eventName: 'Claimed',
          args: { wallet: from, amount },
        }),
        ESCROW_ADDR,
      );
    }
  }

  state.receipts.set(txHash.toLowerCase(), {
    transactionHash: txHash,
    status: '0x1',
    blockNumber: '0x2',
    logs,
  });
  return txHash;
}

async function handlePvpApi(
  state: HarnessState,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<void> {
  const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
    res.end(JSON.stringify(body));
  };

  if (req.method === 'POST' && path === '/api/pvp/session') {
    const body = JSON.parse(await readBody(req)) as {
      address: string;
      message: string;
      signature: string;
      issuedAt: string;
    };
    const recovered = recoverEip191Address(body.message, body.signature);
    if (recovered !== body.address.toLowerCase()) {
      sendJson(401, { error: 'Invalid signature' });
      return;
    }
    const token = keccak256Hex(new TextEncoder().encode(`${body.address}:${Date.now()}:${Math.random()}`)).slice(2);
    state.sessions.set(token, recovered);
    sendJson(200, { wallet: recovered }, { 'set-cookie': `fbj_pvp=${token}; Path=/; HttpOnly` });
    return;
  }

  if (req.method === 'POST' && path === '/api/pvp/logout') {
    sendJson(200, { ok: true }, { 'set-cookie': 'fbj_pvp=; Path=/; Max-Age=0' });
    return;
  }

  const token = readCookie(req.headers.cookie, 'fbj_pvp');
  const wallet = token ? state.sessions.get(token) ?? null : null;
  if (!wallet) {
    sendJson(401, { error: 'Sign in required' });
    return;
  }

  if (req.method === 'GET' && path === '/api/pvp/queue') {
    sendJson(200, {
      wallet,
      tiers: PVP_TIER_UNITS.map((tierUnits) => ({ tierUnits, queuedCount: 0, place: null })),
      openTicket: null,
      activeMatch: null,
    });
    return;
  }

  if (req.method === 'GET' && path === '/api/pvp/direct') {
    const tickets = Array.from(state.tickets.values());
    const incoming = tickets
      .filter((t) => t.status === 'queued' && t.invitedOpponent.toLowerCase() === wallet)
      .map(formatDirectTicket);
    const outgoing = tickets
      .filter((t) => t.status === 'queued' && t.wallet.toLowerCase() === wallet)
      .map(formatDirectTicket);
    const activeMatches = Array.from(state.matches.values())
      .filter(
        (m) =>
          (m.status === 'reveal' || m.status === 'acting' || m.status === 'ready') &&
          (m.walletNewer.toLowerCase() === wallet || m.walletOlder.toLowerCase() === wallet),
      )
      .map((m) => ({
        matchId: m.id,
        chainId: CHAIN_ID,
        contract: ESCROW_ADDR.toLowerCase(),
        mode: m.mode,
        tierUnits: m.tierUnits,
        status: m.status,
        seatToAct: m.seatToAct,
        walletNewer: m.walletNewer.toLowerCase(),
        walletOlder: m.walletOlder.toLowerCase(),
        ticketNewer: m.ticketNewer,
        ticketOlder: m.ticketOlder,
        refundAfter: m.refundAfter,
        createdAt: m.createdAt,
      }));
    sendJson(200, { wallet, incoming, outgoing, activeMatches });
    return;
  }

  const directMatch = /^\/api\/pvp\/direct\/(\d+)$/.exec(path);
  if (req.method === 'GET' && directMatch) {
    const id = Number(directMatch[1]);
    const t = state.tickets.get(id);
    if (!t || !t.isDirect) {
      sendJson(404, { error: 'Direct ticket not found' });
      return;
    }
    if (wallet !== t.wallet.toLowerCase() && wallet !== t.invitedOpponent.toLowerCase()) {
      sendJson(403, { error: 'Not authorized' });
      return;
    }
    sendJson(200, formatDirectTicket(t));
    return;
  }

  const matchGet = /^\/api\/pvp\/match\/(\d+)$/.exec(path);
  if (req.method === 'GET' && matchGet) {
    const id = Number(matchGet[1]);
    const m = state.matches.get(id);
    if (!m) {
      sendJson(404, { error: 'Match not found' });
      return;
    }
    sendJson(200, buildMatchPayload(m, wallet));
    return;
  }

  const revealMatch = /^\/api\/pvp\/match\/(\d+)\/reveal$/.exec(path);
  if (req.method === 'POST' && revealMatch) {
    const id = Number(revealMatch[1]);
    const m = state.matches.get(id);
    if (!m) {
      sendJson(404, { error: 'Match not found' });
      return;
    }
    const body = JSON.parse(await readBody(req)) as { signature: string };
    const mySeat: PvpSeat = wallet === m.walletNewer.toLowerCase() ? 0 : 1;
    const ticketId = mySeat === 0 ? m.ticketNewer : m.ticketOlder;
    const ticket = state.tickets.get(ticketId)!;
    const sigNorm = bytesToHex(hexToBytes(body.signature, 65));
    if (keccak256Hex(hexToBytes(sigNorm, 65)) !== ticket.commit.toLowerCase()) {
      sendJson(400, { error: 'Reveal signature does not match ticket commit' });
      return;
    }
    const recovered = recoverEip191Address(
      formatRevealMessage(CHAIN_ID, ESCROW_ADDR, ticketId),
      sigNorm,
    );
    if (recovered !== wallet) {
      sendJson(400, { error: 'Invalid reveal signature' });
      return;
    }
    m.reveals.set(ticketId, sigNorm);
    const sigNewer = m.reveals.get(m.ticketNewer);
    const sigOlder = m.reveals.get(m.ticketOlder);
    if (sigNewer && sigOlder) {
      const play = playPvp({ matchId: String(m.id), sigNewer, sigOlder, actions: [] });
      m.stateJson = toPvpPublicState(play);
      m.status = play.done ? 'ready' : 'acting';
      m.seatToAct = play.done ? null : play.seatToAct;
      m.result = play.done ? play.result : null;
    }
    sendJson(200, buildMatchPayload(m, wallet));
    return;
  }

  const actionMatch = /^\/api\/pvp\/match\/(\d+)\/action$/.exec(path);
  if (req.method === 'POST' && actionMatch) {
    const id = Number(actionMatch[1]);
    const m = state.matches.get(id);
    if (!m) {
      sendJson(404, { error: 'Match not found' });
      return;
    }
    const body = JSON.parse(await readBody(req)) as {
      nonce: number;
      kind: PvpActionKind;
      visibleCommit: string;
      signature: string;
    };
    const mySeat: PvpSeat = wallet === m.walletNewer.toLowerCase() ? 0 : 1;
    if (m.seatToAct !== mySeat) {
      sendJson(400, { error: "Not this seat's turn" });
      return;
    }
    const sigNewer = m.reveals.get(m.ticketNewer)!;
    const sigOlder = m.reveals.get(m.ticketOlder)!;
    const structHash = computeActionStructHash({
      chainId: CHAIN_ID,
      escrowAddress: ESCROW_ADDR,
      matchId: String(m.id),
      nonce: body.nonce,
      seat: mySeat,
      kind: body.kind,
      visibleCardsHash: body.visibleCommit,
    });
    const recovered = recoverEip191Address(hexToBytes(structHash, 32), body.signature);
    if (recovered !== wallet) {
      sendJson(400, { error: 'Invalid action signature' });
      return;
    }
    m.actions.push({
      nonce: body.nonce,
      wallet,
      seat: mySeat,
      kind: body.kind,
      visibleCommit: body.visibleCommit,
      signature: body.signature,
    });
    const nextPlay = playPvp({
      matchId: String(m.id),
      sigNewer,
      sigOlder,
      actions: m.actions.map((a) => ({ seat: a.seat, kind: a.kind })),
    });
    m.stateJson = toPvpPublicState(nextPlay);
    m.status = nextPlay.done ? 'ready' : 'acting';
    m.seatToAct = nextPlay.done ? null : nextPlay.seatToAct;
    m.result = nextPlay.done ? nextPlay.result : null;
    sendJson(200, buildMatchPayload(m, wallet));
    return;
  }

  sendJson(404, { error: 'Unknown API route' });
}

function formatDirectTicket(t: SimTicket) {
  return {
    ticketId: t.id,
    chainId: CHAIN_ID,
    contract: ESCROW_ADDR.toLowerCase(),
    tierUnits: t.tierUnits,
    creatorWallet: t.wallet.toLowerCase(),
    invitedWallet: t.invitedOpponent.toLowerCase(),
    status: t.status,
    matchId: t.matchId,
    queuedAt: t.queuedAt,
  };
}

function buildMatchPayload(m: SimMatch, wallet: string) {
  const mySeat: PvpSeat = wallet === m.walletNewer.toLowerCase() ? 0 : 1;
  const newerRevealed = m.reveals.has(m.ticketNewer);
  const olderRevealed = m.reveals.has(m.ticketOlder);
  const revealPhase = m.status === 'reveal' || m.status === 'acting';

  return {
    matchId: m.id,
    chainId: CHAIN_ID,
    contract: ESCROW_ADDR.toLowerCase(),
    mode: m.mode,
    tierUnits: m.tierUnits,
    status: m.status,
    mySeat,
    seatToAct: m.seatToAct,
    walletNewer: m.walletNewer.toLowerCase(),
    walletOlder: m.walletOlder.toLowerCase(),
    ticketNewer: m.ticketNewer,
    ticketOlder: m.ticketOlder,
    refundAfter: m.refundAfter,
    withinRefundWindow: true,
    result: m.result,
    feeUnits: m.feeUnits,
    payoutNewer: m.payoutNewer,
    payoutOlder: m.payoutOlder,
    settleTx: m.settleTx,
    createdAt: m.createdAt,
    newerRevealed,
    olderRevealed,
    ...(revealPhase
      ? {}
      : {
          sigNewer: m.reveals.get(m.ticketNewer) ?? null,
          sigOlder: m.reveals.get(m.ticketOlder) ?? null,
          actions: m.actions,
        }),
    state: m.stateJson,
  };
}

async function attachWalletBridge(
  page: Page,
  state: HarnessState,
  account: typeof aliceAccount,
): Promise<void> {
  await page.exposeFunction(
    '__pvpWalletRpc',
    async (payload: { method: string; params?: unknown[] }) => {
      const { method, params = [] } = payload;
      if (method === 'eth_accounts' || method === 'eth_requestAccounts') {
        return [account.address];
      }
      if (method === 'eth_chainId') {
        return `0x${CHAIN_ID.toString(16)}`;
      }
      if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') {
        return null;
      }
      if (method === 'personal_sign') {
        const rawMsg = String(params[0] ?? '');
        const message = rawMsg.startsWith('0x')
          ? { raw: rawMsg as Hex }
          : rawMsg;
        return account.signMessage({ message });
      }
      if (method === 'eth_signTypedData_v4') {
        const typed = JSON.parse(String(params[1])) as {
          domain: Record<string, unknown>;
          types: Record<string, { name: string; type: string }[]>;
          primaryType: string;
          message: Record<string, unknown>;
        };
        const types: Record<string, { name: string; type: string }[]> = {};
        for (const [key, value] of Object.entries(typed.types)) {
          if (key !== 'EIP712Domain') types[key] = value;
        }
        return account.signTypedData({
          domain: {
            name: String(typed.domain.name),
            version: String(typed.domain.version),
            chainId: Number(typed.domain.chainId),
            verifyingContract: typed.domain.verifyingContract as Address,
          },
          types,
          primaryType: typed.primaryType,
          message: typed.message,
        } as Parameters<typeof account.signTypedData>[0]);
      }
      if (method === 'eth_sendTransaction') {
        const tx = params[0] as { to: Address; data: Hex };
        return executeTx(state, account.address, tx.to, tx.data);
      }
      throw new Error(`Unsupported wallet method ${method}`);
    },
  );

  await page.addInitScript({
    content: `
      window.ethereum = {
        request: function (args) { return window.__pvpWalletRpc(args); },
        on: function () { return undefined; },
      };
    `,
  });
}

async function assertMobileErgonomics(page: Page, label: string): Promise<void> {
  const report = await page.evaluate(() => {
    const doc = document.documentElement;
    const overflow = doc.scrollWidth > window.innerWidth + 1;
    const touchAction = getComputedStyle(document.body).touchAction;

    const smallInputs: string[] = [];
    for (const el of Array.from(document.querySelectorAll('input, select'))) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const fs = Number.parseFloat(getComputedStyle(el).fontSize);
      if (fs < 16) smallInputs.push(`${el.tagName}:${fs}`);
    }

    const smallControls: string[] = [];
    for (const el of Array.from(document.querySelectorAll('button, a.pvp-wallet-link'))) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.height < 43.5) smallControls.push(`${el.textContent?.trim()}:${rect.height}`);
    }

    const clippedElements: string[] = [];
    for (const el of Array.from(
      document.querySelectorAll('.pvp-banner-msg, .pvp-panel, .pvp-felt, .pvp-tier-btn'),
    )) {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.display === 'none' || (rect.width === 0 && rect.height === 0)) continue;
      if (el.scrollWidth > el.clientWidth + 1) {
        clippedElements.push(
          `${el.className}(scrollWidth=${el.scrollWidth}>clientWidth=${el.clientWidth})`,
        );
      }
      if (rect.right > window.innerWidth + 1 || rect.left < -1) {
        clippedElements.push(
          `${el.className}(left=${rect.left.toFixed(1)},right=${rect.right.toFixed(1)},innerWidth=${window.innerWidth})`,
        );
      }
    }

    const badTierDisplays: string[] = [];
    for (const el of Array.from(document.querySelectorAll('.pvp-tier-btn'))) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const display = getComputedStyle(el).display;
      if (display !== 'grid') {
        badTierDisplays.push(`${el.getAttribute('data-testid') ?? el.textContent?.trim()}:${display}`);
      }
    }

    const dock = document.querySelector('.pvp-dock');
    const dockRect = dock?.getBoundingClientRect() ?? null;
    const dockPos = dock ? getComputedStyle(dock).position : null;
    const dockBtns = Array.from(document.querySelectorAll('.pvp-dock button')).map(
      (b) => b.getBoundingClientRect().height,
    );

    return {
      overflow,
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      touchAction,
      smallInputs,
      smallControls,
      clippedElements,
      badTierDisplays,
      dockPos,
      dockBottomDiff: dockRect ? Math.abs(dockRect.bottom - window.innerHeight) : null,
      dockBtns,
    };
  });

  if (report.overflow) {
    throw new Error(`[${label}] horizontal overflow: ${report.scrollWidth} > ${report.innerWidth}`);
  }
  if (report.touchAction !== 'manipulation') {
    throw new Error(`[${label}] body touchAction was ${report.touchAction}`);
  }
  if (report.smallInputs.length > 0) {
    throw new Error(`[${label}] inputs < 16px: ${report.smallInputs.join(', ')}`);
  }
  if (report.smallControls.length > 0) {
    throw new Error(`[${label}] controls < 44px: ${report.smallControls.join(', ')}`);
  }
  if (report.clippedElements.length > 0) {
    throw new Error(`[${label}] clipped/overflowing elements: ${report.clippedElements.join(', ')}`);
  }
  if (report.badTierDisplays.length > 0) {
    throw new Error(`[${label}] .pvp-tier-btn display !== grid: ${report.badTierDisplays.join(', ')}`);
  }
  if (report.dockPos !== null) {
    if (report.dockPos !== 'fixed' || (report.dockBottomDiff ?? 99) > 2) {
      throw new Error(`[${label}] .pvp-dock not fixed at bottom: pos=${report.dockPos}, diff=${report.dockBottomDiff}`);
    }
    if (report.dockBtns.some((h) => h < 48)) {
      throw new Error(`[${label}] .pvp-dock button height < 48px: ${report.dockBtns.join(', ')}`);
    }
  }
}

async function runCheck(): Promise<void> {
  const state = new HarnessState();
  const srv = await startHarnessServer(state);
  const rpcUrl = `${srv.url}/rpc`;

  const prevEnv = {
    VITE_PVP_CHAIN_ID: process.env.VITE_PVP_CHAIN_ID,
    VITE_PVP_RPC_URL: process.env.VITE_PVP_RPC_URL,
    VITE_PVP_ESCROW_ADDRESS: process.env.VITE_PVP_ESCROW_ADDRESS,
    VITE_PVP_USDC_ADDRESS: process.env.VITE_PVP_USDC_ADDRESS,
  };
  process.env.VITE_PVP_CHAIN_ID = String(CHAIN_ID);
  process.env.VITE_PVP_RPC_URL = rpcUrl;
  process.env.VITE_PVP_ESCROW_ADDRESS = ESCROW_ADDR;
  process.env.VITE_PVP_USDC_ADDRESS = USDC_ADDR;

  try {
    await viteBuild({
      configFile: join(ROOT, 'vite.config.ts'),
      logLevel: 'silent',
    });
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  const browser = await chromium.launch({ headless: true });
  const contexts: BrowserContext[] = [];

  try {
    // 1. iPhone SE (375x812) without window.ethereum — verify iOS wallet deep-links & ?direct= preview
    const noWalletCtx = await browser.newContext({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    });
    contexts.push(noWalletCtx);
    const noWalletPage = await noWalletCtx.newPage();
    await noWalletPage.goto(
      `${srv.url}/pvp?direct=7&tier=50&creator=${aliceAccount.address}`,
    );
    await noWalletPage.getByTestId('ios-wallet-guide').waitFor();
    await noWalletPage.getByTestId('direct-invite-preview').waitFor();
    const mmHref = await noWalletPage.getByTestId('wallet-link-metamask').getAttribute('href');
    if (!mmHref || !mmHref.includes('?direct=7&tier=50')) {
      throw new Error(`MetaMask deep-link missing ?direct= params: ${mmHref}`);
    }
    await assertMobileErgonomics(noWalletPage, '375x812 no-wallet iOS');

    // 2. Phone A (Alice) at 390x844 — connect, sign in, mint, create direct invite, check QR SVG + navigator.share
    const aliceCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    });
    contexts.push(aliceCtx);
    const alicePage = await aliceCtx.newPage();
    await alicePage.addInitScript({
      content: `
        window.__shared = [];
        Object.defineProperty(navigator, 'share', {
          configurable: true,
          value: function (data) {
            window.__shared.push(data);
            return Promise.resolve();
          },
        });
      `,
    });
    await attachWalletBridge(alicePage, state, aliceAccount);
    await alicePage.goto(`${srv.url}/pvp`);
    await alicePage.getByTestId('login-button').click();
    await alicePage.getByTestId('tab-direct').waitFor();
    await alicePage.getByTestId('faucet').click();
    await alicePage.waitForFunction(
      () => document.querySelector('[data-testid="usdc-balance"]')?.innerHTML.includes('100,000.00'),
    );

    await alicePage.getByTestId('tab-direct').click();
    await assertMobileErgonomics(alicePage, '390x844 Alice direct tab');
    await alicePage.getByTestId('opponent-address').fill(bobAccount.address);
    await alicePage.getByTestId('create-direct').click();

    await alicePage.getByTestId('direct-qr-svg').waitFor();
    await assertMobileErgonomics(alicePage, '390x844 Alice post-create banner');
    const qrBox = await alicePage.getByTestId('direct-qr-svg').boundingBox();
    const qrPathD = await alicePage.locator('[data-testid="direct-qr-svg"] path').getAttribute('d');
    if (!qrBox || qrBox.width < 140 || Math.abs(qrBox.width - qrBox.height) > 2 || !qrPathD) {
      throw new Error(`Invalid QR SVG geometry: box=${JSON.stringify(qrBox)}, pathLen=${qrPathD?.length}`);
    }

    await alicePage.getByTestId('share-invite').click();
    const sharedUrl = await alicePage.evaluate(() => {
      const w = window as unknown as { __shared?: { url?: string }[] };
      return w.__shared?.[0]?.url ?? null;
    });
    if (!sharedUrl || !sharedUrl.includes('?direct=1&tier=20')) {
      throw new Error(`navigator.share did not receive invite URL: ${sharedUrl}`);
    }
    await assertMobileErgonomics(alicePage, '390x844 Alice QR card');

    // 3. Phone B (Bob) opens shared invite URL at 390x844 and joins direct match -> play -> settle -> claim
    const bobCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    contexts.push(bobCtx);
    const bobPage = await bobCtx.newPage();
    await attachWalletBridge(bobPage, state, bobAccount);
    await bobPage.goto(sharedUrl);
    await bobPage.getByTestId('direct-invite-preview').waitFor();
    await bobPage.getByTestId('login-button').click();
    await bobPage.getByTestId('faucet').click();
    await bobPage.waitForFunction(
      () => document.querySelector('[data-testid="usdc-balance"]')?.innerHTML.includes('100,000.00'),
    );

    await bobPage.getByTestId('join-direct').click();
    await bobPage.getByTestId('match-view').waitFor({ timeout: 15_000 });
    await assertMobileErgonomics(bobPage, '390x844 Bob match view');

    //Wait for Alice's poll to detect the match & both seats auto-reveal
    await alicePage.getByTestId('match-view').waitFor({ timeout: 15_000 });

    // Play out actions until ready
    for (let step = 0; step < 8; step += 1) {
      const bobStatus = (await bobPage.getByTestId('match-status').innerText()).trim().toLowerCase();
      if (bobStatus === 'ready' || bobStatus === 'settled') break;

      const bobCanStand = await bobPage.locator('[data-testid="pvp-stand"]:not([disabled])').count();
      if (bobCanStand > 0) {
        await bobPage.getByTestId('pvp-stand').click();
        await bobPage.waitForTimeout(300);
        continue;
      }

      const aliceCanStand = await alicePage.locator('[data-testid="pvp-stand"]:not([disabled])').count();
      if (aliceCanStand > 0) {
        await alicePage.getByTestId('pvp-stand').click();
        await alicePage.waitForTimeout(300);
        continue;
      }
      await bobPage.waitForTimeout(300);
    }

    await bobPage.getByTestId('settle-match').waitFor({ timeout: 15_000 });
    await bobPage.getByTestId('settle-match').click();
    await bobPage.waitForFunction(
      () => document.querySelector('[data-testid="match-status"]')?.textContent?.trim().toLowerCase() === 'settled',
      undefined,
      { timeout: 15_000 },
    );

    await alicePage.waitForFunction(
      () => document.querySelector('[data-testid="match-status"]')?.textContent?.trim().toLowerCase() === 'settled',
      undefined,
      { timeout: 15_000 },
    );

    const alicePendingClaim = state.claimable.get(aliceAccount.address.toLowerCase()) ?? 0n;
    if (alicePendingClaim > 0n) {
      await alicePage.getByTestId('claim-payout').waitFor({ timeout: 5_000 });
      await alicePage.getByTestId('claim-payout').click();
      await alicePage.waitForFunction(
        () => document.querySelector('[data-testid="claimable-balance"]')?.textContent?.trim() === '$0.00',
        undefined,
        { timeout: 10_000 },
      );
      if ((state.claimable.get(aliceAccount.address.toLowerCase()) ?? 0n) !== 0n) {
        throw new Error('Alice claimable balance was not zeroed after claim');
      }
    } else {
      const aliceClaimable = await alicePage.locator('[data-testid="claim-payout"]').count();
      if (aliceClaimable !== 0) {
        throw new Error(`Unexpected claim-payout button when claimable=0n (count=${aliceClaimable})`);
      }
    }

    await assertMobileErgonomics(bobPage, '390x844 Bob settled');
    await assertMobileErgonomics(alicePage, '390x844 Alice settled');
    console.log('pvp ui check passed');
  } finally {
    await Promise.all(contexts.map((c) => c.close().catch(() => undefined)));
    await browser.close().catch(() => undefined);
    await srv.close().catch(() => undefined);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

runCheck().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
});
