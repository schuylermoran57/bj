import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  http,
  keccak256,
  parseAbi,
  parseSignature,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TestClient,
  type TransactionReceipt,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import {
  computeActionStructHash,
  formatRevealMessage,
  type PvpActionKind,
  type PvpSeat,
} from '../../../src/game/pvp.ts';

export const REPO_ROOT = resolve(import.meta.dirname, '../../..');
export const CONTRACTS_DIR = join(REPO_ROOT, 'contracts');
export const PVP_BROADCAST_PATH = join(CONTRACTS_DIR, 'broadcast/pvp-local.json');
export const RPS_BROADCAST_PATH = join(CONTRACTS_DIR, 'broadcast/local.json');
export const ENV_LOCAL_PATH = join(REPO_ROOT, '.env.local');
export const REPO_ENV_PATH = join(REPO_ROOT, '.env');

// Published local Anvil dev keys (chainId 31337 only).
export const ANVIL_KEYS = {
  alice: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex,
  bob: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex,
  fee: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as Hex,
  charlie: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6' as Hex,
  dan: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a' as Hex,
} as const;

export const ACCOUNTS = {
  alice: privateKeyToAccount(ANVIL_KEYS.alice),
  bob: privateKeyToAccount(ANVIL_KEYS.bob),
  fee: privateKeyToAccount(ANVIL_KEYS.fee),
  charlie: privateKeyToAccount(ANVIL_KEYS.charlie),
  dan: privateKeyToAccount(ANVIL_KEYS.dan),
} as const;

export const FULL_ESCROW_ABI = parseAbi([
  'function usdc() view returns (address)',
  'function feeRecipient() view returns (address)',
  'function owner() view returns (address)',
  'function paused() view returns (bool)',
  'function pause()',
  'function unpause()',
  'function FEE_DENOM() view returns (uint256)',
  'function REFUND_WINDOW() view returns (uint256)',
  'function nextTicketId() view returns (uint64)',
  'function nextMatchId() view returns (uint64)',
  'function claimable(address account) view returns (uint256)',
  'function isValidTier(uint256 tier) pure returns (bool)',
  'function tickets(uint64 ticketId) view returns (address wallet, uint8 status, bool isDirect, uint64 queueIndex, address invitedOpponent, uint64 prev, uint64 next, uint64 matchId, uint64 tier, bytes32 commit)',
  'function matches(uint64 matchId) view returns (address walletNewer, uint64 ticketNewer, uint8 status, bool isDirect, address walletOlder, uint64 ticketOlder, uint64 tier, uint64 pairedAt)',
  'function tierQueues(uint256 tier) view returns (uint64 head, uint64 tail, uint64 nextQueueIndex)',
  'function join(uint256 tier, bytes32 commit) returns (uint64 ticketId)',
  'function joinWithAuthorization(uint256 tier, bytes32 commit, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) returns (uint64 ticketId)',
  'function createDirect(uint256 tier, bytes32 commit, address opponent) returns (uint64 ticketId)',
  'function createDirectWithAuthorization(uint256 tier, bytes32 commit, address opponent, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) returns (uint64 ticketId)',
  'function joinDirect(uint64 creatorTicketId, bytes32 commit) returns (uint64 matchId)',
  'function joinDirectWithAuthorization(uint64 creatorTicketId, bytes32 commit, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) returns (uint64 matchId)',
  'function cancel(uint64 ticketId)',
  'function lockPair(uint256 tier) returns (uint64 matchId)',
  'function settle(uint64 matchId, bytes sigNewer, bytes sigOlder, (uint8 seat, uint8 kind, bytes sig)[] actions)',
  'function refundMatch(uint64 matchId)',
  'function claim()',
  'event Queued(uint64 indexed ticketId, address indexed wallet, uint256 tier, bytes32 commit, uint64 queueIndex)',
  'event DirectCreated(uint64 indexed ticketId, address indexed creator, address indexed opponent, uint256 tier, bytes32 commit)',
  'event DirectJoined(uint64 indexed matchId, uint64 indexed creatorTicketId, uint64 indexed joinerTicketId, address joiner, bytes32 joinerCommit)',
  'event Cancelled(uint64 indexed ticketId, address indexed wallet, uint256 tier)',
  'event Paired(uint64 indexed matchId, uint64 indexed ticketNewer, uint64 indexed ticketOlder, uint256 tier, uint64 refundAfter)',
  'event Settled(uint64 indexed matchId, uint8 result, uint256 fee)',
  'event Refunded(uint64 indexed matchId, address walletNewer, address walletOlder, uint256 tier)',
  'event Claimed(address indexed wallet, uint256 amount)',
  'error ZeroAddress()',
  'error InvalidTier()',
  'error BadCommit()',
  'error SamePlayer()',
  'error TicketNotQueued()',
  'error NotTicketOwner()',
  'error NotDirectTicket()',
  'error NotInvitedOpponent()',
  'error NotEnoughTickets()',
  'error MatchNotPaired()',
  'error TooEarly()',
  'error NothingToClaim()',
  'error BadReveal()',
  'error BadActionSig()',
  'error ActionOrder()',
  'error ShoeExhausted()',
  'error EnforcedPause()',
  'error OwnableUnauthorizedAccount(address account)',
  'error ReentrancyGuardReentrantCall()',
  'error InsufficientBalance()',
  'error InsufficientAllowance()',
  'error AuthorizationNotYetValid()',
  'error AuthorizationExpired()',
  'error AuthorizationAlreadyUsed()',
  'error InvalidSignature()',
]);

export const FULL_USDC_ABI = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function version() view returns (string)',
  'function decimals() view returns (uint8)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function TRANSFER_WITH_AUTHORIZATION_TYPEHASH() view returns (bytes32)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'event Transfer(address indexed from, address indexed to, uint256 amount)',
  'event Approval(address indexed owner, address indexed spender, uint256 amount)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'error ZeroAddress()',
  'error InsufficientBalance()',
  'error InsufficientAllowance()',
  'error AuthorizationNotYetValid()',
  'error AuthorizationExpired()',
  'error AuthorizationAlreadyUsed()',
  'error InvalidSignature()',
]);

export function foundryEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const foundryBin = home ? join(home, '.foundry', 'bin') : '';
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (foundryBin) {
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const currentPath = env[pathKey] ?? '';
    env[pathKey] = currentPath ? `${foundryBin}${sep}${currentPath}` : foundryBin;
  }
  return env;
}

export function resolveBashCommand(): string {
  if (process.platform !== 'win32') return 'bash';
  const candidates = [
    process.env.GIT_BASH_PATH,
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    process.env.LocalAppData ? join(process.env.LocalAppData, 'Programs', 'Git', 'bin', 'bash.exe') : '',
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'bash';
}

export async function findFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Could not determine ephemeral TCP port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

export class FileBackup {
  private readonly backups = new Map<string, Buffer | null>();

  constructor(paths: readonly string[]) {
    for (const p of paths) {
      this.backups.set(p, existsSync(p) ? readFileSync(p) : null);
    }
  }

  restore(): void {
    for (const [p, content] of this.backups) {
      if (content !== null) {
        writeFileSync(p, content);
      } else if (existsSync(p)) {
        unlinkSync(p);
      }
    }
  }
}

export interface AnvilInstance {
  port: number;
  rpcUrl: string;
  chain: Chain;
  publicClient: PublicClient;
  testClient: TestClient;
  stop: () => Promise<void>;
}

export async function startAnvil(): Promise<AnvilInstance> {
  const port = await findFreePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];

  const child: ChildProcess = spawn(
    'anvil',
    ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--silent'],
    { env: foundryEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
  );

  child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));

  const exitPromise = new Promise<never>((_res, rej) => {
    child.once('error', (err) => rej(new Error(`Failed to spawn anvil: ${err.message}`)));
    child.once('exit', (code, sig) => {
      rej(new Error(`Anvil exited prematurely (code=${code}, sig=${sig}): ${logs.join('')}`));
    });
  });

  const chain = defineChain({
    id: 31337,
    name: 'Anvil',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });

  const publicClient = createPublicClient({
    chain,
    transport: http(rpcUrl),
  });
  const testClient = createTestClient({
    chain,
    mode: 'anvil',
    transport: http(rpcUrl),
  });

  const readyPromise = (async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const id = await publicClient.getChainId();
        if (id === 31337) return;
      } catch {
        // Anvil still starting.
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for Anvil at ${rpcUrl}. Logs: ${logs.join('')}`);
  })();

  await Promise.race([readyPromise, exitPromise]);

  const stop = async () => {
    if (child.exitCode !== null || child.killed) return;
    child.kill('SIGTERM');
    await new Promise<void>((resolveStop) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
        resolveStop();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolveStop();
      });
    });
  };

  return { port, rpcUrl, chain, publicClient, testClient, stop };
}

export interface DeployedPvp {
  chainId: number;
  usdc: Address;
  escrow: Address;
  feeRecipient: Address;
  owner: Address;
}

export function deployPvpContracts(
  rpcUrl: string,
  opts: { deployerKey?: Hex; feeRecipient?: Address } = {},
): DeployedPvp {
  const backup = new FileBackup([PVP_BROADCAST_PATH, RPS_BROADCAST_PATH]);
  try {
    mkdirSync(dirname(PVP_BROADCAST_PATH), { recursive: true });
    const key = opts.deployerKey ?? ANVIL_KEYS.alice;
    const feeRecipient = opts.feeRecipient ?? ACCOUNTS.fee.address;
    execFileSync(
      'forge',
      [
        'script',
        'script/DeployPvp.s.sol:DeployPvp',
        '--rpc-url',
        rpcUrl,
        '--broadcast',
        '--private-key',
        key,
      ],
      {
        cwd: CONTRACTS_DIR,
        env: foundryEnv({
          PRIVATE_KEY: key,
          FEE_RECIPIENT: feeRecipient,
        }),
        encoding: 'utf8',
      },
    );
    const parsed = JSON.parse(readFileSync(PVP_BROADCAST_PATH, 'utf8')) as DeployedPvp;
    return {
      chainId: parsed.chainId,
      usdc: parsed.usdc.toLowerCase() as Address,
      escrow: parsed.escrow.toLowerCase() as Address,
      feeRecipient: parsed.feeRecipient.toLowerCase() as Address,
      owner: parsed.owner.toLowerCase() as Address,
    };
  } finally {
    backup.restore();
  }
}

export function makeWallet(chain: Chain, rpcUrl: string, account: PrivateKeyAccount): WalletClient {
  return createWalletClient({
    account,
    chain,
    transport: http(rpcUrl),
  });
}

export async function mintUsdc(
  publicClient: PublicClient,
  walletClient: WalletClient,
  usdc: Address,
  to: Address,
  amount: bigint,
): Promise<TransactionReceipt> {
  const account = walletClient.account;
  if (!account) throw new Error('WalletClient missing account');
  const hash = await walletClient.writeContract({
    account,
    chain: walletClient.chain,
    address: usdc,
    abi: FULL_USDC_ABI,
    functionName: 'mint',
    args: [to, amount],
  });
  return publicClient.waitForTransactionReceipt({ hash });
}

export async function signTransferWithAuthorization(params: {
  walletClient: WalletClient;
  account: PrivateKeyAccount;
  chainId: number;
  usdc: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}): Promise<{ v: number; r: Hex; s: Hex }> {
  const sig = await params.walletClient.signTypedData({
    account: params.account,
    domain: {
      name: 'Mock USDC',
      version: '2',
      chainId: BigInt(params.chainId),
      verifyingContract: params.usdc,
    },
    types: {
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    message: {
      from: params.account.address,
      to: params.to,
      value: params.value,
      validAfter: params.validAfter,
      validBefore: params.validBefore,
      nonce: params.nonce,
    },
  });
  const parsed = parseSignature(sig);
  const v = Number(parsed.v ?? BigInt((parsed.yParity ?? 0) + 27));
  return { v, r: parsed.r, s: parsed.s };
}

export async function signRevealSeed(
  account: PrivateKeyAccount,
  chainId: number,
  escrow: Address,
  ticketId: bigint | number,
): Promise<{ message: string; signature: Hex; commit: Hex }> {
  const message = formatRevealMessage(chainId, escrow, ticketId);
  const signature = await account.signMessage({ message });
  const commit = keccak256(signature);
  return { message, signature, commit };
}

export async function signActionChoice(params: {
  account: PrivateKeyAccount;
  chainId: number;
  escrow: Address;
  matchId: bigint | number | string;
  nonce: number;
  seat: PvpSeat;
  kind: PvpActionKind;
  visibleCardsHash: Hex;
}): Promise<{ structHash: Hex; signature: Hex }> {
  const structHash = computeActionStructHash({
    chainId: params.chainId,
    escrowAddress: params.escrow,
    matchId: String(params.matchId),
    nonce: params.nonce,
    seat: params.seat,
    kind: params.kind,
    visibleCardsHash: params.visibleCardsHash,
  });
  const signature = await params.account.signMessage({ message: { raw: structHash } });
  return { structHash, signature };
}

export function randomNonce32(seed = 1): Hex {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  bytes[0] = (bytes[0]! ^ seed) & 0xff;
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}` as Hex;
}

export function findEventArg<T = unknown>(
  receipt: TransactionReceipt,
  eventName: string,
  argName: string,
): T {
  for (const log of receipt.logs) {
    if (log.topics.length === 0) continue;
    try {
      const decoded = decodeEventLog({
        abi: FULL_ESCROW_ABI,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (decoded.eventName === eventName) {
        const args = decoded.args as Record<string, unknown>;
        return args[argName] as T;
      }
    } catch {
      // Ignore non-Escrow logs (e.g. MockUSDC Transfer).
    }
  }
  throw new Error(`Event ${eventName} not found in receipt ${receipt.transactionHash}`);
}

export async function increaseAnvilTime(testClient: TestClient, seconds: number): Promise<void> {
  await testClient.increaseTime({ seconds });
  await testClient.mine({ blocks: 1 });
}

export async function setAnvilTimestamp(testClient: TestClient, timestamp: bigint): Promise<void> {
  await testClient.setNextBlockTimestamp({ timestamp });
  await testClient.mine({ blocks: 1 });
}

export async function snapshotAnvil(testClient: TestClient): Promise<Hex> {
  return testClient.request({ method: 'evm_snapshot', params: [] } as never) as Promise<Hex>;
}

export async function revertAnvil(testClient: TestClient, snapshotId: Hex): Promise<void> {
  await testClient.request({ method: 'evm_revert', params: [snapshotId] } as never);
}
