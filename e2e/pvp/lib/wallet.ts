import type { Browser, BrowserContext, Page } from 'playwright';
import { type Address, type Chain, type Hex, type WalletClient } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { makeWallet } from './chain.ts';

export const IPHONE_14_VIEWPORT = { width: 390, height: 844 } as const;
export const IPHONE_SE_VIEWPORT = { width: 375, height: 667 } as const;
export const IPHONE_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

export interface WalletBridgeOptions {
  account?: PrivateKeyAccount;
  chain?: Chain;
  rpcUrl?: string;
  injectEthereum?: boolean;
  startDisconnected?: boolean;
  initialChainId?: number;
  disableTypedData?: boolean;
  shareMode?: 'spy' | 'unavailable';
  clipboardMode?: 'spy' | 'unavailable';
  viewport?: { width: number; height: number };
  userAgent?: string;
  isMobile?: boolean;
  hasTouch?: boolean;
}

export interface WalletPageHandle {
  context: BrowserContext;
  page: Page;
  pageErrors: string[];
  consoleErrors: string[];
  switches: number[];
  setDisableTypedData: (val: boolean) => void;
  setRejectNextSign: (val: boolean) => void;
  setRejectNextTx: (val: boolean) => void;
  getSharedCalls: () => Promise<{ title?: string; text?: string; url?: string }[]>;
  getCopiedTexts: () => Promise<string[]>;
  close: () => Promise<void>;
}

export async function openWalletPage(
  browser: Browser,
  opts: WalletBridgeOptions = {},
): Promise<WalletPageHandle> {
  const viewport = opts.viewport ?? IPHONE_14_VIEWPORT;
  const context = await browser.newContext({
    viewport,
    isMobile: opts.isMobile ?? true,
    hasTouch: opts.hasTouch ?? true,
    userAgent: opts.userAgent ?? IPHONE_SAFARI_UA,
    locale: 'en-US',
  });

  const page = await context.newPage();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const switches: number[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  let currentChainId = opts.initialChainId ?? 31337;
  let disableTypedData = opts.disableTypedData ?? false;
  let rejectNextSign = false;
  let rejectNextTx = false;

  const shareMode = opts.shareMode ?? 'spy';
  const clipboardMode = opts.clipboardMode ?? 'spy';

  await page.addInitScript({
    content: `
      (function (cfg) {
        globalThis.__pvpShareCalls = [];
        globalThis.__pvpCopyCalls = [];

        if (cfg.shareMode === 'spy') {
          Object.defineProperty(globalThis.navigator, 'share', {
            configurable: true,
            value: function (data) {
              globalThis.__pvpShareCalls.push(data);
              return Promise.resolve();
            },
          });
        } else {
          Object.defineProperty(globalThis.navigator, 'share', {
            configurable: true,
            value: undefined,
          });
        }

        if (cfg.clipboardMode === 'spy') {
          Object.defineProperty(globalThis.navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: function (text) {
                globalThis.__pvpCopyCalls.push(text);
                return Promise.resolve();
              },
            },
          });
        } else {
          Object.defineProperty(globalThis.navigator, 'clipboard', {
            configurable: true,
            value: undefined,
          });
        }
      })(${JSON.stringify({ shareMode, clipboardMode })});
    `,
  });

  if (opts.injectEthereum !== false) {
    if (!opts.account || !opts.chain || !opts.rpcUrl) {
      throw new Error('openWalletPage requires account, chain, and rpcUrl when injectEthereum !== false');
    }
    const account = opts.account;
    const chain = opts.chain;
    const rpcUrl = opts.rpcUrl;
    const walletClient: WalletClient = makeWallet(chain, rpcUrl, account);

    let connected = !(opts.startDisconnected ?? false);

    await page.exposeFunction(
      '__e2eEthRequest',
      async (method: string, params: unknown[] = []): Promise<unknown> => {
        switch (method) {
          case 'eth_accounts':
            return connected ? [account.address] : [];

          case 'eth_requestAccounts':
            connected = true;
            return [account.address];

          case 'eth_chainId':
            return `0x${currentChainId.toString(16)}`;

          case 'net_version':
            return String(currentChainId);

          case 'wallet_switchEthereumChain': {
            const first = (params[0] ?? {}) as { chainId?: string };
            if (first.chainId) {
              currentChainId = Number.parseInt(first.chainId, 16);
              switches.push(currentChainId);
            }
            return null;
          }

          case 'wallet_addEthereumChain': {
            const first = (params[0] ?? {}) as { chainId?: string };
            if (first.chainId) {
              currentChainId = Number.parseInt(first.chainId, 16);
              switches.push(currentChainId);
            }
            return null;
          }

          case 'personal_sign': {
            if (rejectNextSign) {
              rejectNextSign = false;
              const err = new Error('User rejected the request.') as Error & { code: number };
              err.code = 4001;
              throw err;
            }
            const dataHex = String(params[0] ?? '0x') as Hex;
            return account.signMessage({ message: { raw: dataHex } });
          }

          case 'eth_signTypedData_v4': {
            if (disableTypedData) {
              const err = new Error('eth_signTypedData_v4 is not supported') as Error & {
                code: number;
              };
              err.code = -32601;
              throw err;
            }
            if (rejectNextSign) {
              rejectNextSign = false;
              const err = new Error('User rejected the request.') as Error & { code: number };
              err.code = 4001;
              throw err;
            }
            const rawJson = String(params[1] ?? '{}');
            const parsed = JSON.parse(rawJson) as {
              domain: Record<string, unknown>;
              types: Record<string, { name: string; type: string }[]>;
              primaryType: string;
              message: Record<string, unknown>;
            };
            const filteredTypes: Record<string, { name: string; type: string }[]> = {};
            for (const [k, v] of Object.entries(parsed.types)) {
              if (k !== 'EIP712Domain') filteredTypes[k] = v;
            }
            const domain = {
              ...parsed.domain,
              ...(parsed.domain.chainId !== undefined
                ? { chainId: BigInt(parsed.domain.chainId as string | number | bigint) }
                : {}),
            };
            return walletClient.signTypedData({
              account,
              domain: domain as never,
              types: filteredTypes,
              primaryType: parsed.primaryType,
              message: parsed.message,
            });
          }

          case 'eth_sendTransaction': {
            if (rejectNextTx) {
              rejectNextTx = false;
              const err = new Error('User rejected transaction.') as Error & { code: number };
              err.code = 4001;
              throw err;
            }
            const tx = (params[0] ?? {}) as {
              to?: Address;
              data?: Hex;
              value?: Hex;
            };
            return walletClient.sendTransaction({
              account,
              chain,
              to: tx.to ?? null,
              data: tx.data ?? '0x',
              ...(tx.value ? { value: BigInt(tx.value) } : {}),
            });
          }

          default: {
            const resp = await fetch(rpcUrl, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            });
            const json = (await resp.json()) as {
              result?: unknown;
              error?: { code?: number; message?: string };
            };
            if (json.error) {
              const err = new Error(json.error.message ?? 'RPC error') as Error & { code?: number };
              if (json.error.code !== undefined) err.code = json.error.code;
              throw err;
            }
            return json.result;
          }
        }
      },
    );

    await page.addInitScript({
      content: `
        (function () {
          var listeners = new Map();
          globalThis.ethereum = {
            isMetaMask: true,
            request: function (args) {
              var method = args.method;
              var params = args.params || [];
              return Promise.resolve()
                .then(function () {
                  return globalThis.__e2eEthRequest(method, params);
                })
                .catch(function (err) {
                  var msg = err && err.message ? err.message : String(err);
                  var wrapped = new Error(msg);
                  if (msg.indexOf('User rejected') !== -1) wrapped.code = 4001;
                  else if (msg.indexOf('not supported') !== -1) wrapped.code = -32601;
                  throw wrapped;
                });
            },
            on: function (event, fn) {
              var set = listeners.get(event);
              if (!set) {
                set = new Set();
                listeners.set(event, set);
              }
              set.add(fn);
            },
            removeListener: function (event, fn) {
              var set = listeners.get(event);
              if (set) set.delete(fn);
            },
          };
        })();
      `,
    });
  }

  return {
    context,
    page,
    pageErrors,
    consoleErrors,
    switches,
    setDisableTypedData: (val: boolean) => {
      disableTypedData = val;
    },
    setRejectNextSign: (val: boolean) => {
      rejectNextSign = val;
    },
    setRejectNextTx: (val: boolean) => {
      rejectNextTx = val;
    },
    getSharedCalls: async () =>
      page.evaluate(() => {
        const w = globalThis as unknown as {
          __pvpShareCalls?: { title?: string; text?: string; url?: string }[];
        };
        return w.__pvpShareCalls ?? [];
      }),
    getCopiedTexts: async () =>
      page.evaluate(() => {
        const w = globalThis as unknown as { __pvpCopyCalls?: string[] };
        return w.__pvpCopyCalls ?? [];
      }),
    close: async () => {
      await context.close();
    },
  };
}
