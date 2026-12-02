import type { Hex } from 'viem';

const SIG65_RE = /^0x[0-9a-fA-F]{130}$/;

export function seedStorageKey(
  chainId: number,
  escrow: string,
  wallet: string,
  ticketId: string | number | bigint,
): string {
  return `freebj.pvp.seed.v1:${chainId}:${escrow.toLowerCase()}:${wallet.toLowerCase()}:${ticketId.toString()}`;
}

export function saveSeedSig(
  key: string,
  signature: Hex,
  storage: Pick<Storage, 'setItem'> | null = defaultStorage(),
): void {
  if (!storage || !SIG65_RE.test(signature)) return;
  try {
    storage.setItem(key, signature.toLowerCase());
  } catch {
    // Ignore storage quota / private-browsing errors.
  }
}

export function loadSeedSig(
  key: string,
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): Hex | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw || !SIG65_RE.test(raw)) return null;
    return raw.toLowerCase() as Hex;
  } catch {
    return null;
  }
}

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}
