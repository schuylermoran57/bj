import { isAddress, type Address } from 'viem';

export const ANVIL_CHAIN_ID = 31337;
export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const BASE_MAINNET_CHAIN_ID = 8453;

export interface PvpChainMeta {
  name: string;
  shortLabel: string;
  explorerUrl: string | null;
}

export function pvpChainMeta(chainId: number): PvpChainMeta {
  if (chainId === ANVIL_CHAIN_ID) {
    return { name: 'Anvil', shortLabel: 'Anvil · 31337', explorerUrl: null };
  }
  if (chainId === BASE_SEPOLIA_CHAIN_ID) {
    return {
      name: 'Base Sepolia',
      shortLabel: 'Base Sepolia · 84532',
      explorerUrl: 'https://sepolia.basescan.org',
    };
  }
  if (chainId === BASE_MAINNET_CHAIN_ID) {
    return {
      name: 'Base',
      shortLabel: 'Base · 8453',
      explorerUrl: 'https://basescan.org',
    };
  }
  return { name: `Chain ${chainId}`, shortLabel: `Chain ${chainId}`, explorerUrl: null };
}

export interface PvpConfig {
  chainId: number;
  rpcUrl: string;
  escrow: Address | null;
  usdc: Address | null;
  problem: string | null;
}

export interface ReadyPvpConfig extends PvpConfig {
  escrow: Address;
  usdc: Address;
  problem: null;
}

export type PvpEnvSource = Readonly<Record<string, string | boolean | undefined>>;

function readString(value: string | boolean | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readAddress(value: string): Address | null {
  if (!value) return null;
  return isAddress(value) ? value : null;
}

export function loadPvpConfig(
  env: PvpEnvSource = (import.meta as unknown as { env?: PvpEnvSource }).env ?? {},
): PvpConfig {
  const rawChain = readString(env.VITE_PVP_CHAIN_ID);
  const parsedChain = rawChain ? Number(rawChain) : ANVIL_CHAIN_ID;
  const validChain = Number.isInteger(parsedChain) && parsedChain > 0;
  const chainId = validChain ? parsedChain : ANVIL_CHAIN_ID;

  const escrowRaw = readString(env.VITE_PVP_ESCROW_ADDRESS);
  const usdcRaw = readString(env.VITE_PVP_USDC_ADDRESS);
  const escrow = readAddress(escrowRaw);
  const usdc = readAddress(usdcRaw);

  const problems: string[] = [];
  if (rawChain && !validChain) problems.push('VITE_PVP_CHAIN_ID must be a positive integer.');
  if (escrowRaw && !escrow) problems.push('VITE_PVP_ESCROW_ADDRESS is not a valid address.');
  if (usdcRaw && !usdc) problems.push('VITE_PVP_USDC_ADDRESS is not a valid address.');

  return {
    chainId,
    rpcUrl: readString(env.VITE_PVP_RPC_URL) || 'http://127.0.0.1:8545',
    escrow,
    usdc,
    problem: problems.length > 0 ? problems.join(' ') : null,
  };
}

export function pvpConfigReady(config: PvpConfig): config is ReadyPvpConfig {
  return config.escrow !== null && config.usdc !== null && config.problem === null;
}
