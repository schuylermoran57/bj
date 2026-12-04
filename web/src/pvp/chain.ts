import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  UserRejectedRequestError,
  createPublicClient,
  createWalletClient,
  custom,
  decodeEventLog,
  defineChain,
  encodeFunctionData,
  http,
  keccak256,
  parseSignature,
  zeroHash,
  type Address,
  type Chain,
  type EIP1193Provider,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from 'viem';
import { formatRevealMessage } from '../../../src/game/pvp.ts';
import { escrowAbi, usdcAbi } from './abi.ts';
import { ANVIL_CHAIN_ID, pvpChainMeta, type ReadyPvpConfig } from './config.ts';
import { saveSeedSig, seedStorageKey } from './seed-store.ts';

export interface EthereumProvider {
  request(args: { method: string; params?: readonly unknown[] | object }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface PvpChainSnapshot {
  chainId: number;
  blockTime: bigint;
  paused: boolean;
  usdcBalance: bigint;
  claimable: bigint;
  allowance: bigint;
  decimals: number;
  tokenName: string;
  tokenVersion: string;
  eip3009Supported: boolean;
}

export interface OnChainDirectTicket {
  ticketId: number;
  wallet: Address;
  status: number;
  isDirect: boolean;
  invitedOpponent: Address;
  matchId: number;
  tierUnits: number;
}

export interface SettleActionArg {
  seat: number;
  kind: number;
  sig: Hex;
}

const REVERT_TEXT: Record<string, string> = {
  ZeroAddress: 'A zero address is not allowed here.',
  InvalidTier: 'Choose one of the six fixed USDC tiers.',
  BadCommit: 'The seed commit was empty.',
  SamePlayer: 'You cannot play a direct match against your own address.',
  TicketNotQueued: 'This ticket is no longer queued.',
  NotTicketOwner: 'Only the ticket creator can cancel this ticket.',
  NotDirectTicket: 'That ticket is not a direct invite.',
  NotInvitedOpponent: 'Connected wallet is not the invited friend for this ticket.',
  NotEnoughTickets: 'Not enough tickets queued to pair yet.',
  MatchNotPaired: 'This match is already settled or refunded.',
  TooEarly: 'The 10-minute refund window has not expired on-chain yet.',
  NothingToClaim: 'There is nothing to claim.',
  BadReveal: 'Reveal signature does not match the ticket commit.',
  BadActionSig: 'An action signature could not be verified on-chain.',
  ActionOrder: 'Action transcript order is invalid.',
  ShoeExhausted: 'Shoe ran out of cards.',
  EnforcedPause: 'New table joins are paused. Cancel, reveal, settle, refund, and claim still work.',
  InsufficientBalance: 'Not enough USDC balance for this tier.',
  InsufficientAllowance: 'USDC allowance is too low for this tier.',
  AuthorizationNotYetValid: 'USDC authorization is not valid yet.',
  AuthorizationExpired: 'USDC authorization expired. Please try again.',
  AuthorizationAlreadyUsed: 'USDC authorization nonce was already used.',
  InvalidSignature: 'Invalid USDC EIP-3009 signature.',
};

export function pvpChain(config: ReadyPvpConfig): Chain {
  const meta = pvpChainMeta(config.chainId);
  return defineChain({
    id: config.chainId,
    name: meta.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
    ...(meta.explorerUrl
      ? { blockExplorers: { default: { name: 'Basescan', url: meta.explorerUrl } } }
      : {}),
  });
}

export function makePvpPublicClient(config: ReadyPvpConfig): PublicClient {
  return createPublicClient({
    chain: pvpChain(config),
    transport: http(config.rpcUrl, { batch: { batchSize: 40, wait: 10 } }),
  });
}

export function makePvpBrowserWallet(
  config: ReadyPvpConfig,
  provider: EthereumProvider,
): WalletClient {
  return createWalletClient({
    chain: pvpChain(config),
    transport: custom(provider as EIP1193Provider),
  });
}

export async function ensurePvpChain(
  provider: EthereumProvider,
  config: ReadyPvpConfig,
): Promise<void> {
  const hexChainId = `0x${config.chainId.toString(16)}`;
  const current = (await provider.request({ method: 'eth_chainId' })) as string | undefined;
  if (current && Number.parseInt(current, 16) === config.chainId) return;

  try {
    await provider.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: hexChainId }],
    });
  } catch (error) {
    if (errorCode(error) !== 4902) throw error;
    const meta = pvpChainMeta(config.chainId);
    try {
      await provider.request({
        method: 'wallet_addEthereumChain',
        params: [
          {
            chainId: hexChainId,
            chainName: meta.name,
            nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
            rpcUrls: [config.rpcUrl],
            ...(meta.explorerUrl ? { blockExplorerUrls: [meta.explorerUrl] } : {}),
          },
        ],
      });
    } catch (addError) {
      const msg = addError instanceof Error ? addError.message : String(addError ?? '');
      if (isNonHttpsLanRpc(config.rpcUrl) && /invalid url|https|rpc/i.test(msg)) {
        throw new Error(
          `Your wallet blocked auto-adding non-HTTPS RPC (${config.rpcUrl}). Add ${meta.name} (Chain ID ${config.chainId}) manually in your wallet settings, or connect over an HTTPS Base Sepolia deployment.`,
        );
      }
      throw addError;
    }
  }
}

function isNonHttpsLanRpc(rpcUrl: string): boolean {
  try {
    const u = new URL(rpcUrl);
    return (
      u.protocol === 'http:' &&
      u.hostname !== '127.0.0.1' &&
      u.hostname !== 'localhost' &&
      u.hostname !== '[::1]'
    );
  } catch {
    return false;
  }
}

export async function loadChainSnapshot(
  publicClient: PublicClient,
  config: ReadyPvpConfig,
  account: Address,
): Promise<PvpChainSnapshot> {
  const code = await publicClient.getCode({ address: config.escrow });
  if (!code || code === '0x') {
    throw new Error('No Escrow contract deployed at VITE_PVP_ESCROW_ADDRESS.');
  }
  const chainId = await publicClient.getChainId();
  if (chainId !== config.chainId) {
    throw new Error(`RPC is on chain ${chainId}, but this page expects chain ${config.chainId}.`);
  }

  const [escrowUsdc, paused, claimable, decimals, usdcBalance, allowance, block] =
    await Promise.all([
      publicClient.readContract({
        address: config.escrow,
        abi: escrowAbi,
        functionName: 'usdc',
      }),
      publicClient.readContract({
        address: config.escrow,
        abi: escrowAbi,
        functionName: 'paused',
      }),
      publicClient.readContract({
        address: config.escrow,
        abi: escrowAbi,
        functionName: 'claimable',
        args: [account],
      }),
      publicClient.readContract({
        address: config.usdc,
        abi: usdcAbi,
        functionName: 'decimals',
      }),
      publicClient.readContract({
        address: config.usdc,
        abi: usdcAbi,
        functionName: 'balanceOf',
        args: [account],
      }),
      publicClient.readContract({
        address: config.usdc,
        abi: usdcAbi,
        functionName: 'allowance',
        args: [account, config.escrow],
      }),
      publicClient.getBlock(),
    ]);

  if (escrowUsdc.toLowerCase() !== config.usdc.toLowerCase()) {
    throw new Error('VITE_PVP_USDC_ADDRESS does not match Escrow.usdc().');
  }

  const { tokenName, tokenVersion, eip3009Supported } = await probeEip3009(
    publicClient,
    config.usdc,
    account,
  );

  return {
    chainId,
    blockTime: block.timestamp,
    paused,
    usdcBalance,
    claimable,
    allowance,
    decimals: Number(decimals),
    tokenName,
    tokenVersion,
    eip3009Supported,
  };
}

async function probeEip3009(
  publicClient: PublicClient,
  usdcAddress: Address,
  account: Address,
): Promise<{ tokenName: string; tokenVersion: string; eip3009Supported: boolean }> {
  let tokenName = 'USD Coin';
  let tokenVersion = '2';
  try {
    tokenName = await publicClient.readContract({
      address: usdcAddress,
      abi: usdcAbi,
      functionName: 'name',
    });
  } catch {
    return { tokenName, tokenVersion, eip3009Supported: false };
  }

  try {
    tokenVersion = await publicClient.readContract({
      address: usdcAddress,
      abi: usdcAbi,
      functionName: 'version',
    });
  } catch {
    tokenVersion = '2';
  }

  try {
    await Promise.all([
      publicClient.readContract({
        address: usdcAddress,
        abi: usdcAbi,
        functionName: 'DOMAIN_SEPARATOR',
      }),
      publicClient.readContract({
        address: usdcAddress,
        abi: usdcAbi,
        functionName: 'authorizationState',
        args: [account, zeroHash],
      }),
    ]);
    return { tokenName, tokenVersion, eip3009Supported: true };
  } catch {
    return { tokenName, tokenVersion, eip3009Supported: false };
  }
}

export async function readOnChainDirectTicket(
  publicClient: PublicClient,
  config: ReadyPvpConfig,
  ticketId: number,
): Promise<OnChainDirectTicket | null> {
  const row = await publicClient.readContract({
    address: config.escrow,
    abi: escrowAbi,
    functionName: 'tickets',
    args: [BigInt(ticketId)],
  });
  const status = Number(row[1]);
  const isDirect = Boolean(row[2]);
  if (status === 0 || !isDirect) return null;
  return {
    ticketId,
    wallet: row[0],
    status,
    isDirect,
    invitedOpponent: row[4],
    matchId: Number(row[7]),
    tierUnits: Number(row[8]),
  };
}

export async function readTicketCommit(
  publicClient: PublicClient,
  config: ReadyPvpConfig,
  ticketId: number,
): Promise<Hex> {
  const row = await publicClient.readContract({
    address: config.escrow,
    abi: escrowAbi,
    functionName: 'tickets',
    args: [BigInt(ticketId)],
  });
  return row[9];
}

interface TxCtx {
  publicClient: PublicClient;
  walletClient: WalletClient;
  config: ReadyPvpConfig;
  account: Address;
  snapshot: PvpChainSnapshot;
}

interface AuthSig {
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
  v: number;
  r: Hex;
  s: Hex;
}

async function prepareSeed(ctx: TxCtx): Promise<{
  predictedTicketId: bigint;
  seedSig: Hex;
  commit: Hex;
}> {
  const predictedTicketId = await ctx.publicClient.readContract({
    address: ctx.config.escrow,
    abi: escrowAbi,
    functionName: 'nextTicketId',
  });
  const message = formatRevealMessage(
    ctx.config.chainId,
    ctx.config.escrow,
    predictedTicketId,
  );
  const seedSig = await ctx.walletClient.signMessage({
    account: ctx.account,
    message,
  });
  const commit = keccak256(seedSig);
  return { predictedTicketId, seedSig, commit };
}

async function trySignEip3009(ctx: TxCtx, tierUnits: bigint): Promise<AuthSig | null> {
  if (!ctx.snapshot.eip3009Supported) return null;
  const block = await ctx.publicClient.getBlock();
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const baseTime = block.timestamp > nowSec ? block.timestamp : nowSec;
  const validAfter = 0n;
  const validBefore = baseTime + 3600n;
  const nonce = randomBytes32();

  try {
    const authSig = await ctx.walletClient.signTypedData({
      account: ctx.account,
      domain: {
        name: ctx.snapshot.tokenName,
        version: ctx.snapshot.tokenVersion,
        chainId: BigInt(ctx.config.chainId),
        verifyingContract: ctx.config.usdc,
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
        from: ctx.account,
        to: ctx.config.escrow,
        value: tierUnits,
        validAfter,
        validBefore,
        nonce,
      },
    });
    const parsed = parseSignature(authSig);
    const v =
      parsed.v === 27n || parsed.v === 28n
        ? Number(parsed.v)
        : parsed.v === 0n || parsed.v === 1n
          ? Number(parsed.v) + 27
          : (parsed.yParity ?? 0) + 27;
    return { validAfter, validBefore, nonce, v, r: parsed.r, s: parsed.s };
  } catch (error) {
    if (isUserRejection(error)) throw error;
    if (isUnsupportedTypedDataError(error)) return null;
    throw error;
  }
}

async function ensureExactTierAllowance(ctx: TxCtx, tierUnits: bigint): Promise<void> {
  const current = await ctx.publicClient.readContract({
    address: ctx.config.usdc,
    abi: usdcAbi,
    functionName: 'allowance',
    args: [ctx.account, ctx.config.escrow],
  });
  if (current >= tierUnits) return;
  await sendContractTx(ctx, ctx.config.usdc, usdcAbi, 'approve', [ctx.config.escrow, tierUnits]);
}

export async function joinPublicQueue(
  ctx: TxCtx,
  tierUnits: number,
): Promise<{ ticketId: number; seedSig: Hex; txHash: Hex }> {
  const amount = BigInt(tierUnits);
  const { predictedTicketId, seedSig, commit } = await prepareSeed(ctx);
  const auth = await trySignEip3009(ctx, amount);

  let receipt: TransactionReceipt;
  if (auth) {
    receipt = await sendContractTx(ctx, ctx.config.escrow, escrowAbi, 'joinWithAuthorization', [
      amount,
      commit,
      auth.validAfter,
      auth.validBefore,
      auth.nonce,
      auth.v,
      auth.r,
      auth.s,
    ]);
  } else {
    await ensureExactTierAllowance(ctx, amount);
    receipt = await sendContractTx(ctx, ctx.config.escrow, escrowAbi, 'join', [amount, commit]);
  }

  const emittedTicketId = decodeQueuedTicketId(receipt);
  verifyPredictedTicketId(emittedTicketId, predictedTicketId, 'queue');
  saveSeedSig(
    seedStorageKey(ctx.config.chainId, ctx.config.escrow, ctx.account, emittedTicketId),
    seedSig,
  );
  return {
    ticketId: Number(emittedTicketId),
    seedSig,
    txHash: receipt.transactionHash,
  };
}

export async function createDirectInvite(
  ctx: TxCtx,
  tierUnits: number,
  opponent: Address,
): Promise<{ ticketId: number; seedSig: Hex; txHash: Hex }> {
  const amount = BigInt(tierUnits);
  const { predictedTicketId, seedSig, commit } = await prepareSeed(ctx);
  const auth = await trySignEip3009(ctx, amount);

  let receipt: TransactionReceipt;
  if (auth) {
    receipt = await sendContractTx(
      ctx,
      ctx.config.escrow,
      escrowAbi,
      'createDirectWithAuthorization',
      [
        amount,
        commit,
        opponent,
        auth.validAfter,
        auth.validBefore,
        auth.nonce,
        auth.v,
        auth.r,
        auth.s,
      ],
    );
  } else {
    await ensureExactTierAllowance(ctx, amount);
    receipt = await sendContractTx(ctx, ctx.config.escrow, escrowAbi, 'createDirect', [
      amount,
      commit,
      opponent,
    ]);
  }

  const emittedTicketId = decodeDirectCreatedTicketId(receipt);
  verifyPredictedTicketId(emittedTicketId, predictedTicketId, 'createDirect');
  saveSeedSig(
    seedStorageKey(ctx.config.chainId, ctx.config.escrow, ctx.account, emittedTicketId),
    seedSig,
  );
  return {
    ticketId: Number(emittedTicketId),
    seedSig,
    txHash: receipt.transactionHash,
  };
}

export async function joinDirectInvite(
  ctx: TxCtx,
  creatorTicketId: number,
  tierUnits: number,
): Promise<{ matchId: number; joinerTicketId: number; seedSig: Hex; txHash: Hex }> {
  const amount = BigInt(tierUnits);
  const { predictedTicketId, seedSig, commit } = await prepareSeed(ctx);
  const auth = await trySignEip3009(ctx, amount);

  let receipt: TransactionReceipt;
  if (auth) {
    receipt = await sendContractTx(
      ctx,
      ctx.config.escrow,
      escrowAbi,
      'joinDirectWithAuthorization',
      [
        BigInt(creatorTicketId),
        commit,
        auth.validAfter,
        auth.validBefore,
        auth.nonce,
        auth.v,
        auth.r,
        auth.s,
      ],
    );
  } else {
    await ensureExactTierAllowance(ctx, amount);
    receipt = await sendContractTx(ctx, ctx.config.escrow, escrowAbi, 'joinDirect', [
      BigInt(creatorTicketId),
      commit,
    ]);
  }

  const joined = decodeDirectJoined(receipt);
  verifyPredictedTicketId(joined.joinerTicketId, predictedTicketId, 'joinDirect', joined.matchId);
  saveSeedSig(
    seedStorageKey(ctx.config.chainId, ctx.config.escrow, ctx.account, joined.joinerTicketId),
    seedSig,
  );
  return {
    matchId: Number(joined.matchId),
    joinerTicketId: Number(joined.joinerTicketId),
    seedSig,
    txHash: receipt.transactionHash,
  };
}

export async function cancelTicketAndClaim(ctx: TxCtx, ticketId: number): Promise<bigint> {
  await sendContractTx(ctx, ctx.config.escrow, escrowAbi, 'cancel', [BigInt(ticketId)]);
  return claimIfPositive(ctx);
}

export async function settleMatchAndClaim(
  ctx: TxCtx,
  matchId: number,
  sigNewer: Hex,
  sigOlder: Hex,
  actions: readonly SettleActionArg[],
): Promise<bigint> {
  await sendContractTx(ctx, ctx.config.escrow, escrowAbi, 'settle', [
    BigInt(matchId),
    sigNewer,
    sigOlder,
    actions,
  ]);
  return claimIfPositive(ctx);
}

export async function refundMatchAndClaim(ctx: TxCtx, matchId: number): Promise<bigint> {
  await sendContractTx(ctx, ctx.config.escrow, escrowAbi, 'refundMatch', [BigInt(matchId)]);
  return claimIfPositive(ctx);
}

export async function claimIfPositive(ctx: TxCtx): Promise<bigint> {
  const amount = await ctx.publicClient.readContract({
    address: ctx.config.escrow,
    abi: escrowAbi,
    functionName: 'claimable',
    args: [ctx.account],
  });
  if (amount <= 0n) return 0n;
  await sendContractTx(ctx, ctx.config.escrow, escrowAbi, 'claim', []);
  return amount;
}

export async function mintTestUsdc(ctx: TxCtx, amount: bigint): Promise<void> {
  if (ctx.config.chainId !== ANVIL_CHAIN_ID) {
    throw new Error('Test USDC faucet is only available on Anvil chain 31337.');
  }
  await sendContractTx(ctx, ctx.config.usdc, usdcAbi, 'mint', [ctx.account, amount]);
}

async function sendContractTx(
  ctx: TxCtx,
  to: Address,
  abi: typeof escrowAbi | typeof usdcAbi,
  functionName: string,
  args: readonly unknown[],
): Promise<TransactionReceipt> {
  const data = encodeFunctionData({
    abi,
    functionName,
    args,
  } as unknown as Parameters<typeof encodeFunctionData>[0]);

  const chain = ctx.publicClient.chain;
  if (!chain) throw new Error('Public client has no chain configured.');

  const hash = await ctx.walletClient.sendTransaction({
    account: ctx.account,
    to,
    data,
    chain,
  });
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error('Transaction reverted on-chain.');
  }
  return receipt;
}

function decodeQueuedTicketId(receipt: TransactionReceipt): bigint {
  for (const log of receipt.logs) {
    if (log.topics.length === 0) continue;
    try {
      const decoded = decodeEventLog({
        abi: escrowAbi,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (decoded.eventName === 'Queued') return decoded.args.ticketId;
    } catch {
      // Ignore unrelated logs
    }
  }
  throw new Error('Join transaction did not emit Queued.');
}

function decodeDirectCreatedTicketId(receipt: TransactionReceipt): bigint {
  for (const log of receipt.logs) {
    if (log.topics.length === 0) continue;
    try {
      const decoded = decodeEventLog({
        abi: escrowAbi,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (decoded.eventName === 'DirectCreated') return decoded.args.ticketId;
    } catch {
      // Ignore unrelated logs
    }
  }
  throw new Error('Direct create transaction did not emit DirectCreated.');
}

function decodeDirectJoined(receipt: TransactionReceipt): {
  matchId: bigint;
  joinerTicketId: bigint;
} {
  for (const log of receipt.logs) {
    if (log.topics.length === 0) continue;
    try {
      const decoded = decodeEventLog({
        abi: escrowAbi,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (decoded.eventName === 'DirectJoined') {
        return {
          matchId: decoded.args.matchId,
          joinerTicketId: decoded.args.joinerTicketId,
        };
      }
    } catch {
      // Ignore unrelated logs
    }
  }
  throw new Error('Direct join transaction did not emit DirectJoined.');
}

function verifyPredictedTicketId(
  actual: bigint,
  predicted: bigint,
  mode: 'queue' | 'createDirect' | 'joinDirect',
  matchId?: bigint,
): void {
  if (actual !== predicted) {
    if (mode === 'joinDirect') {
      const matchLabel = matchId !== undefined ? `Match #${matchId.toString()}` : 'this match';
      throw new Error(
        `Ticket #${actual.toString()} was mined while seed signature was bound to #${predicted.toString()}. Direct join paired ${matchLabel} immediately, so cancel() does not apply; call refundMatch() after 10 minutes to reclaim your stake.`,
      );
    }
    throw new Error(
      `Ticket #${actual.toString()} was mined while seed signature was bound to #${predicted.toString()}. Cancel ticket #${actual.toString()} immediately to reclaim your stake.`,
    );
  }
}

function randomBytes32(): Hex {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = '0x';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex as Hex;
}

export function pvpErrorText(error: unknown): string {
  if (isUserRejection(error)) {
    return 'Wallet request was rejected.';
  }
  if (error instanceof BaseError) {
    const revert = error.walk((item) => item instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName ?? '';
      if (name && REVERT_TEXT[name]) return REVERT_TEXT[name];
      if (name) return name;
    }
    const httpFailure = error.walk((item) => item instanceof HttpRequestError);
    if (httpFailure instanceof HttpRequestError) {
      const status = httpFailure.status ? ` (HTTP ${httpFailure.status})` : '';
      return `Can't reach the blockchain RPC${status}. Balances and tables may be stale; retrying automatically.`;
    }
    return error.shortMessage || error.message;
  }
  if (error instanceof Error && error.message) return error.message;
  return 'Something went wrong.';
}

function isUserRejection(error: unknown): boolean {
  if (error instanceof BaseError) {
    const rejected = error.walk((item) => item instanceof UserRejectedRequestError);
    if (rejected) return true;
  }
  return errorCode(error) === 4001;
}

function isUnsupportedTypedDataError(error: unknown): boolean {
  const code = errorCode(error);
  if (code === -32601 || code === -32004) return true;
  const msg = error instanceof Error ? error.message.toLowerCase() : '';
  return (
    msg.includes('eth_signtypeddata') ||
    msg.includes('signTypedData'.toLowerCase()) ||
    msg.includes('method not found') ||
    msg.includes('not supported')
  );
}

function errorCode(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  if ('code' in error && typeof (error as { code?: unknown }).code === 'number') {
    return (error as { code: number }).code;
  }
  if ('cause' in error) {
    return errorCode((error as { cause?: unknown }).cause);
  }
  return null;
}
