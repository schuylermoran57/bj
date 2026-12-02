export interface WalletDeepLink {
  id: 'metamask' | 'coinbase' | 'rainbow' | 'trust';
  name: string;
  href: string;
}

export function hasInjectedEthereum(
  win: { ethereum?: unknown } = (globalThis as { window?: { ethereum?: unknown } }).window ?? {},
): boolean {
  return typeof win.ethereum === 'object' && win.ethereum !== null;
}

export function isIosDevice(
  nav: { userAgent?: string; platform?: string; maxTouchPoints?: number } = globalThis.navigator ?? {},
): boolean {
  const ua = nav.userAgent ?? '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1;
}

export function buildWalletDeepLinks(targetUrl: string): WalletDeepLink[] {
  const parsed = new URL(targetUrl);
  const withoutScheme = `${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
  const full = parsed.toString();

  return [
    {
      id: 'metamask',
      name: 'Open in MetaMask',
      href: `https://metamask.app.link/dapp/${withoutScheme}`,
    },
    {
      id: 'coinbase',
      name: 'Open in Coinbase Wallet',
      href: `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(full)}`,
    },
    {
      id: 'rainbow',
      name: 'Open in Rainbow',
      href: `https://rnbwapp.com/dapp?url=${encodeURIComponent(full)}`,
    },
    {
      id: 'trust',
      name: 'Open in Trust Wallet',
      href: `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(full)}`,
    },
  ];
}
