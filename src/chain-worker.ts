import type pg from 'pg';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { indexOnce, sanitizeRpcError } from './chain/indexer.ts';
import { submitLockPairs, submitSettles } from './chain/submit.ts';
import { loadDotEnv } from './config.ts';
import { createPool, migrate } from './db/pool.ts';
import { PVP_SQL } from './db/pvp-schema.ts';

const ADVISORY_LOCK_KEY = 704163;
const DEFAULT_POLL_MS = 2_000;
const DEFAULT_BLOCKS_BACK = 6;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

interface WorkerConfig {
  databaseUrl: string;
  chainId: number;
  rpcUrl: string;
  escrowAddress: Address;
  usdcAddress: Address;
  submitterKey: Hex;
  pollMs: number;
  startBlock: bigint;
  blocksBack: number;
  confirmations: number | undefined;
}

function requiredEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim() ?? '';
  if (!value) {
    throw new Error(`Missing required environment variable ${key}`);
  }
  return value;
}

function parseWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const databaseUrl = requiredEnv(env, 'PVP_DATABASE_URL');
  const chainIdRaw = requiredEnv(env, 'PVP_CHAIN_ID');
  const rpcUrl = requiredEnv(env, 'PVP_RPC_URL');
  const escrowRaw = requiredEnv(env, 'PVP_ESCROW_ADDRESS');
  const usdcRaw = requiredEnv(env, 'PVP_USDC_ADDRESS');
  const submitterKeyRaw = requiredEnv(env, 'PVP_SUBMITTER_KEY');

  const chainId = Number(chainIdRaw);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error('PVP_CHAIN_ID must be a positive integer');
  }

  let parsedRpc: URL;
  try {
    parsedRpc = new URL(rpcUrl);
  } catch {
    throw new Error('PVP_RPC_URL must be a valid URL');
  }
  if (parsedRpc.protocol !== 'http:' && parsedRpc.protocol !== 'https:') {
    throw new Error('PVP_RPC_URL must use http or https');
  }

  if (!ADDRESS_RE.test(escrowRaw)) {
    throw new Error('PVP_ESCROW_ADDRESS must be a 20-byte 0x-hex address');
  }
  if (!ADDRESS_RE.test(usdcRaw)) {
    throw new Error('PVP_USDC_ADDRESS must be a 20-byte 0x-hex address');
  }
  if (!PRIVATE_KEY_RE.test(submitterKeyRaw)) {
    throw new Error('PVP_SUBMITTER_KEY must be a 32-byte 0x-hex private key');
  }

  const pollRaw = env.PVP_WORKER_POLL_MS?.trim();
  const pollMs = pollRaw ? Number(pollRaw) : DEFAULT_POLL_MS;
  if (!Number.isSafeInteger(pollMs) || pollMs < 100) {
    throw new Error('PVP_WORKER_POLL_MS must be an integer >= 100');
  }

  const startRaw = env.PVP_START_BLOCK?.trim();
  const startBlock = startRaw ? BigInt(startRaw) : 0n;
  if (startBlock < 0n) {
    throw new Error('PVP_START_BLOCK must be >= 0');
  }

  const blocksBackRaw = env.PVP_WORKER_BLOCKS_BACK?.trim();
  const blocksBack = blocksBackRaw ? Number(blocksBackRaw) : DEFAULT_BLOCKS_BACK;
  if (!Number.isSafeInteger(blocksBack) || blocksBack < 0) {
    throw new Error('PVP_WORKER_BLOCKS_BACK must be a non-negative integer');
  }

  const confRaw = env.PVP_CONFIRMATIONS?.trim();
  const confirmations = confRaw !== undefined && confRaw !== '' ? Number(confRaw) : undefined;
  if (confirmations !== undefined && (!Number.isSafeInteger(confirmations) || confirmations < 0)) {
    throw new Error('PVP_CONFIRMATIONS must be a non-negative integer');
  }

  return {
    databaseUrl,
    chainId,
    rpcUrl,
    escrowAddress: escrowRaw.toLowerCase() as Address,
    usdcAddress: usdcRaw.toLowerCase() as Address,
    submitterKey: submitterKeyRaw as Hex,
    pollMs,
    startBlock,
    blocksBack,
    confirmations,
  };
}

loadDotEnv();

let config: WorkerConfig;
try {
  config = parseWorkerConfig();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Chain worker configuration error: ${message}`);
  process.exit(1);
}

const chain = defineChain({
  id: config.chainId,
  name: config.chainId === 31337 ? 'Anvil' : `Chain ${config.chainId}`,
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [config.rpcUrl] } },
});

const account = privateKeyToAccount(config.submitterKey);
const secrets = [config.submitterKey, config.databaseUrl, config.rpcUrl] as const;

const publicClient = createPublicClient({
  chain,
  transport: http(config.rpcUrl),
});

const walletClient = createWalletClient({
  chain,
  transport: http(config.rpcUrl),
});

const pool = createPool(config.databaseUrl);

console.log(
  `PvP chain worker started chainId=${config.chainId} escrow=${config.escrowAddress} usdc=${config.usdcAddress} submitter=${account.address.toLowerCase()}`,
);

let stopping = false;
let migrated = false;
let lockClient: pg.PoolClient | null = null;
let hasLock = false;
let waitingLogged = false;
let sleepWakeup: (() => void) | null = null;
let inFlightPass: Promise<void> | null = null;

function interruptibleSleep(ms: number): Promise<void> {
  if (stopping) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sleepWakeup = null;
      resolve();
    }, ms);
    sleepWakeup = () => {
      clearTimeout(timer);
      sleepWakeup = null;
      resolve();
    };
  });
}

function releaseLockClient(destroyOnError = false): void {
  const client = lockClient;
  lockClient = null;
  hasLock = false;
  if (!client) return;
  try {
    client.release(destroyOnError);
  } catch {
    // Ignore release errors during reconnect or shutdown.
  }
}

async function ensureLeaderLock(): Promise<boolean> {
  if (!lockClient) {
    const client = await pool.connect();
    client.on('error', (error) => {
      console.warn(`Leader lock Postgres client error: ${sanitizeRpcError(error, secrets)}`);
      if (lockClient === client) {
        releaseLockClient(true);
      }
    });
    client.on('end', () => {
      if (lockClient === client) {
        releaseLockClient(true);
      }
    });
    lockClient = client;
    hasLock = false;
  }

  if (hasLock) return true;

  const res = await lockClient.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_lock($1) AS locked',
    [ADVISORY_LOCK_KEY],
  );
  hasLock = Boolean(res.rows[0]?.locked);
  if (hasLock) {
    waitingLogged = false;
    console.log(`Acquired leader advisory lock ${ADVISORY_LOCK_KEY}`);
    return true;
  }

  if (!waitingLogged) {
    console.log(`Waiting for leader advisory lock ${ADVISORY_LOCK_KEY}...`);
    waitingLogged = true;
  }
  return false;
}

let shutdownPromise: Promise<void> | null = null;

async function shutdown(signal: string): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    stopping = true;
    console.log(`Shutting down chain worker (${signal})...`);
    sleepWakeup?.();

    if (inFlightPass) {
      try {
        await inFlightPass;
      } catch {
        // Worker pass errors are already logged by the loop wrapper.
      }
    }

    if (lockClient && hasLock) {
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
      } catch {
        // Connection will release session lock upon close anyway.
      }
    }
    releaseLockClient(false);
    await pool.end();
    process.exit(0);
  })();
  return shutdownPromise;
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

async function runWorkerPass(): Promise<void> {
  const isLeader = await ensureLeaderLock();
  if (!isLeader || stopping) return;

  if (!migrated) {
    await migrate(pool, PVP_SQL);
    migrated = true;
  }
  if (stopping) return;

  const indexed = await indexOnce({
    pool,
    publicClient,
    chainId: config.chainId,
    escrowAddress: config.escrowAddress,
    startBlock: config.startBlock,
    blocksBack: config.blocksBack,
    ...(config.confirmations !== undefined ? { confirmations: config.confirmations } : {}),
  });
  if (stopping) return;

  const paired = await submitLockPairs({
    pool,
    publicClient,
    walletClient,
    account,
    chainId: config.chainId,
    escrowAddress: config.escrowAddress,
    secrets,
  });
  if (stopping) return;

  const settled = await submitSettles({
    pool,
    publicClient,
    walletClient,
    account,
    chainId: config.chainId,
    escrowAddress: config.escrowAddress,
    secrets,
  });

  console.log(
    `cursor=${indexed.cursorAfter} target=${indexed.targetBlock} applied=${indexed.applied} paired=${paired} settled=${settled}`,
  );
}

while (!stopping) {
  const pass = runWorkerPass().catch((error) => {
    console.error(`Worker pass failed: ${sanitizeRpcError(error, secrets)}`);
    if (!hasLock) {
      releaseLockClient(true);
    }
  });
  inFlightPass = pass;
  try {
    await pass;
  } finally {
    if (inFlightPass === pass) {
      inFlightPass = null;
    }
  }

  if (!stopping) {
    await interruptibleSleep(config.pollMs);
  }
}
