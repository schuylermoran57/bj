/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_RPS_CHAIN_ID?: string;
  readonly VITE_RPS_RPC_URL?: string;
  readonly VITE_RPS_ADDRESS?: string;
  readonly VITE_USDC_ADDRESS?: string;
  readonly VITE_PVP_CHAIN_ID?: string;
  readonly VITE_PVP_RPC_URL?: string;
  readonly VITE_PVP_ESCROW_ADDRESS?: string;
  readonly VITE_PVP_USDC_ADDRESS?: string;
}

interface EthereumProvider {
  request(args: { method: string; params?: readonly unknown[] | object }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

interface Window {
  ethereum?: EthereumProvider;
}
