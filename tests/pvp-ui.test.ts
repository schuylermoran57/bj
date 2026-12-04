import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  parseAbiParameters,
  type Hex,
  zeroHash,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { PVP_TIERS_USDC, PVP_TIER_UNITS } from '../src/game/pvp.ts';
import { hexToBytes, bytesToHex } from '../src/game/keccak.ts';
import { escrowAbi, usdcAbi } from '../web/src/pvp/abi.ts';
import {
  ensurePvpChain,
  joinDirectInvite,
  joinPublicQueue,
  pvpChain,
  pvpErrorText,
  type EthereumProvider,
  type PvpChainSnapshot,
} from '../web/src/pvp/chain.ts';
import {
  BASE_MAINNET_CHAIN_ID,
  BASE_SEPOLIA_CHAIN_ID,
  loadPvpConfig,
  pvpChainMeta,
  pvpConfigReady,
  type ReadyPvpConfig,
} from '../web/src/pvp/config.ts';
import {
  buildDirectInviteUrl,
  buildQueueChallengeUrl,
  copyText,
  formatInviteMessage,
  parseDirectInviteParams,
  parseInviteInput,
  parseQueueChallengeParams,
  shareInviteLink,
  shareQueueChallenge,
} from '../web/src/pvp/invite.ts';
import { injectPvpOpenGraph } from '../src/app.ts';
import { encodeQr, renderQrSvg } from '../web/src/pvp/qr.ts';
import { loadSeedSig, saveSeedSig, seedStorageKey } from '../web/src/pvp/seed-store.ts';
import { formatUnits, render, type PvpViewModel } from '../web/src/pvp/view.ts';
import { buildWalletDeepLinks, hasInjectedEthereum, isIosDevice } from '../web/src/pvp/wallets.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ESCROW = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const;
const USDC = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512' as const;
const ALICE = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const BOB = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as const;

function baseModel(overrides: Partial<PvpViewModel> = {}): PvpViewModel {
  return {
    config: {
      chainId: 31337,
      rpcUrl: 'http://127.0.0.1:8545',
      escrow: ESCROW,
      usdc: USDC,
      problem: null,
    },
    ready: true,
    hasEthereum: true,
    isIos: false,
    currentUrl: 'https://freebj.example/pvp',
    account: ALICE,
    sessionWallet: ALICE.toLowerCase(),
    snapshot: {
      chainId: 31337,
      blockTime: 1_700_000_000n,
      paused: false,
      usdcBalance: 1_000_000_000n,
      claimable: 0n,
      allowance: 0n,
      decimals: 6,
      tokenName: 'Mock USDC',
      tokenVersion: '2',
      eip3009Supported: true,
    },
    queue: {
      wallet: ALICE.toLowerCase(),
      tiers: PVP_TIER_UNITS.map((tierUnits) => ({ tierUnits, queuedCount: 0, place: null })),
      openTicket: null,
      activeMatch: null,
    },
    direct: {
      wallet: ALICE.toLowerCase(),
      incoming: [],
      outgoing: [],
      activeMatches: [],
    },
    activeMatch: null,
    pinnedMatchId: null,
    selectedTierIndex: 0,
    lobbyTab: 'queue',
    opponentInput: '',
    inviteLookupInput: '',
    inviteParams: null,
    lookupTicket: null,
    onChainDirectTicket: null,
    inviteLookupError: null,
    pendingTicket: null,
    pendingDirectJoinMatchId: null,
    missingLocalSeedTicketIds: [],
    error: null,
    notice: null,
    busy: false,
    ...overrides,
  };
}

function hasFinderAt(modules: Uint8Array, size: number, top: number, left: number): boolean {
  for (let dy = 0; dy < 7; dy += 1) {
    for (let dx = 0; dx < 7; dx += 1) {
      const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      const expected = dist === 0 || dist === 1 || dist === 3 ? 1 : 0;
      if (modules[(top + dy) * size + (left + dx)] !== expected) return false;
    }
  }
  return true;
}

describe('pvp config and seed store', () => {
  it('validates VITE_PVP_* env variables cleanly', () => {
    const missing = loadPvpConfig({});
    expect(pvpConfigReady(missing)).toBe(false);

    const bad = loadPvpConfig({
      VITE_PVP_CHAIN_ID: 'abc',
      VITE_PVP_ESCROW_ADDRESS: 'not-an-address',
      VITE_PVP_USDC_ADDRESS: USDC,
    });
    expect(pvpConfigReady(bad)).toBe(false);
    expect(bad.problem).toContain('VITE_PVP_CHAIN_ID');
    expect(bad.problem).toContain('VITE_PVP_ESCROW_ADDRESS');

    const ok = loadPvpConfig({
      VITE_PVP_CHAIN_ID: '31337',
      VITE_PVP_RPC_URL: 'http://127.0.0.1:8545',
      VITE_PVP_ESCROW_ADDRESS: ESCROW,
      VITE_PVP_USDC_ADDRESS: USDC,
    });
    expect(pvpConfigReady(ok)).toBe(true);
    expect(ok.escrow).toBe(ESCROW);
  });

  it('persists and loads 65-byte seed signatures per chain/escrow/wallet/ticket', () => {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const key = seedStorageKey(31337, ESCROW, ALICE, 42);
    const sig = (`0x${'ab'.repeat(65)}`) as `0x${string}`;
    saveSeedSig(key, sig, mockStorage);
    expect(loadSeedSig(key, mockStorage)).toBe(sig);

    store.set('bad', '0x1234');
    expect(loadSeedSig('bad', mockStorage)).toBeNull();
  });
});

describe('pure QR SVG generator', () => {
  it('encodes short, medium, v7+ Golay, and v10 payloads deterministically', () => {
    const shortQr = encodeQr('https://x.co/pvp?direct=1');
    expect(shortQr.version).toBe(2);
    expect(shortQr.size).toBe(25);
    expect(shortQr.ecc).toBe('M');

    const mediumUrl = buildDirectInviteUrl('https://freebj.example/pvp', {
      ticketId: 42,
      tierUsdc: 10000,
      creator: ALICE,
    });
    const mediumQr = encodeQr(mediumUrl);
    expect(mediumQr.version).toBe(6);
    expect(mediumQr.size).toBe(41);
    expect(encodeQr(mediumUrl).modules).toEqual(mediumQr.modules);

    const v8Payload = 'https://freebj.example/pvp?direct=999999&tier=10000&creator=' + ALICE + '&pad=' + 'x'.repeat(35);
    const v8Qr = encodeQr(v8Payload);
    expect(v8Qr.version).toBeGreaterThanOrEqual(7);
    expect(v8Qr.size).toBe(4 * v8Qr.version + 17);

    const v10LowEcc = encodeQr('a'.repeat(240));
    expect(v10LowEcc.version).toBe(10);
    expect(v10LowEcc.ecc).toBe('L');
    expect(v10LowEcc.size).toBe(57);

    for (const qr of [shortQr, mediumQr, v8Qr, v10LowEcc]) {
      expect(hasFinderAt(qr.modules, qr.size, 0, 0)).toBe(true);
      expect(hasFinderAt(qr.modules, qr.size, 0, qr.size - 7)).toBe(true);
      expect(hasFinderAt(qr.modules, qr.size, qr.size - 7, 0)).toBe(true);
      // Dark module at (size - 8, 8)
      expect(qr.modules[(qr.size - 8) * qr.size + 8]).toBe(1);
      // Timing row 6 & col 6
      for (let i = 8; i < qr.size - 8; i += 1) {
        expect(qr.modules[6 * qr.size + i]).toBe(i % 2 === 0 ? 1 : 0);
        expect(qr.modules[i * qr.size + 6]).toBe(i % 2 === 0 ? 1 : 0);
      }
    }

    expect(() => encodeQr('x'.repeat(272))).toThrow(/capacity/i);
  });

  it('renders CSP-safe inline SVG with quiet zone and no style attribute or external URLs', () => {
    const svg = renderQrSvg('https://freebj.example/pvp?direct=7&tier=20&creator=' + ALICE);
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain('data-testid="direct-qr-svg"');
    expect(svg).toContain('<rect width="100%" height="100%" fill="#ffffff"/>');
    expect(svg).toContain('<path d="M');
    expect(svg).not.toContain('style=');
    const svgWithoutXmlns = svg.replace('xmlns="http://www.w3.org/2000/svg"', '');
    expect(svgWithoutXmlns).not.toContain('http://');
    expect(svgWithoutXmlns).not.toContain('https://');
  });
});

describe('invite URLs, Share/AirDrop, and iOS wallet deep-links', () => {
  it('builds and parses direct invite URLs and pasted inputs', () => {
    const url = buildDirectInviteUrl('https://freebj.example/pvp?foo=bar#hash', {
      ticketId: 42,
      tierUsdc: 1000,
      creator: ALICE,
    });
    expect(url).toBe(
      `https://freebj.example/pvp?direct=42&tier=1000&creator=${ALICE.toLowerCase()}`,
    );

    const parsed = parseDirectInviteParams(new URL(url).search);
    expect(parsed).toEqual({
      ticketId: 42,
      tierUsdc: 1000,
      creator: ALICE.toLowerCase(),
    });

    expect(parseDirectInviteParams('?direct=0')).toBeNull();
    expect(parseDirectInviteParams('?direct=abc')).toBeNull();
    expect(parseDirectInviteParams('?direct=12&tier=999&creator=bad')).toEqual({
      ticketId: 12,
      tierUsdc: null,
      creator: null,
    });

    expect(parseInviteInput('42')).toBe(42);
    expect(parseInviteInput(url)).toBe(42);
    expect(parseInviteInput('?direct=99')).toBe(99);
    expect(parseInviteInput('?direct=99#top')).toBe(99);
    expect(parseInviteInput('example.com/pvp?direct=42#top')).toBe(42);
    expect(parseInviteInput('example.com/pvp#direct=42')).toBeNull();
    expect(parseInviteInput('not-a-ticket')).toBeNull();
  });

  it('handles navigator.share, AbortError, and clipboard fallback', async () => {
    const shareMock = vi.fn(async () => undefined);
    const clipMock = vi.fn(async () => undefined);
    const url = 'https://freebj.example/pvp?direct=42&tier=20&creator=' + ALICE.toLowerCase();

    const shared = await shareInviteLink(url, 20, 42, {
      navigator: { share: shareMock, clipboard: { writeText: clipMock } as unknown as Clipboard },
    });
    expect(shared).toBe('shared');
    expect(shareMock).toHaveBeenCalledWith({
      title: 'Free BJ PvP Invite',
      text: 'Join my $20 USDC heads-up Blackjack match (Ticket #42)',
      url,
    });
    expect(clipMock).not.toHaveBeenCalled();

    const abortErr = new Error('User cancelled');
    abortErr.name = 'AbortError';
    const cancelled = await shareInviteLink(url, 20, 42, {
      navigator: {
        share: vi.fn(async () => {
          throw abortErr;
        }),
        clipboard: { writeText: clipMock } as unknown as Clipboard,
      },
    });
    expect(cancelled).toBe('cancelled');
    expect(clipMock).not.toHaveBeenCalled();

    const copied = await shareInviteLink(url, 20, 42, {
      navigator: { clipboard: { writeText: clipMock } as unknown as Clipboard },
    });
    expect(copied).toBe('copied');
    expect(clipMock).toHaveBeenCalledWith(url);

    expect(await copyText(url, { navigator: {} })).toBe(false);
  });

  it('builds wallet deep-links preserving ?direct= query params and detects iOS', () => {
    expect(hasInjectedEthereum({})).toBe(false);
    expect(hasInjectedEthereum({ ethereum: {} })).toBe(true);
    expect(
      isIosDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)' }),
    ).toBe(true);
    expect(isIosDevice({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe(false);

    const target = `https://app.example.com/pvp?direct=42&tier=50&creator=${ALICE.toLowerCase()}`;
    const links = buildWalletDeepLinks(target);
    expect(links.map((l) => l.id)).toEqual(['metamask', 'coinbase', 'rainbow', 'trust']);

    const mm = links.find((l) => l.id === 'metamask')!;
    expect(mm.href).toBe(
      `https://metamask.app.link/dapp/app.example.com/pvp?direct=42&tier=50&creator=${ALICE.toLowerCase()}`,
    );

    const cb = links.find((l) => l.id === 'coinbase')!;
    expect(new URL(cb.href).searchParams.get('cb_url')).toBe(target);

    const rb = links.find((l) => l.id === 'rainbow')!;
    expect(new URL(rb.href).searchParams.get('url')).toBe(target);

    const tw = links.find((l) => l.id === 'trust')!;
    expect(new URL(tw.href).searchParams.get('url')).toBe(target);
  });
});

describe('view rendering and HTML/CSS mobile invariants', () => {
  it('renders no-wallet iOS guidance preserving ?direct= link', () => {
    const currentUrl = `https://freebj.example/pvp?direct=7&tier=50&creator=${ALICE.toLowerCase()}`;
    const html = render(
      baseModel({
        hasEthereum: false,
        isIos: true,
        account: null,
        sessionWallet: null,
        currentUrl,
        inviteParams: { ticketId: 7, tierUsdc: 50, creator: ALICE.toLowerCase() },
      }),
    );
    expect(html).toContain('data-testid="ios-wallet-guide"');
    expect(html).toContain('data-testid="direct-invite-preview"');
    expect(html).toContain('https://metamask.app.link/dapp/freebj.example/pvp?direct=7');
    expect(html).not.toContain('style=');
  });

  it('renders outgoing direct invite with inline QR SVG and Share/Copy/Cancel buttons', () => {
    const html = render(
      baseModel({
        lobbyTab: 'direct',
        direct: {
          wallet: ALICE.toLowerCase(),
          incoming: [],
          outgoing: [
            {
              ticketId: 11,
              chainId: 31337,
              contract: ESCROW.toLowerCase(),
              tierUnits: 20_000_000,
              creatorWallet: ALICE.toLowerCase(),
              invitedWallet: BOB.toLowerCase(),
              status: 'queued',
              matchId: null,
              queuedAt: new Date().toISOString(),
            },
          ],
          activeMatches: [],
        },
      }),
    );
    expect(html).toContain('data-testid="direct-invite-card"');
    expect(html).toContain('data-testid="direct-qr-svg"');
    expect(html).toContain('data-testid="share-invite"');
    expect(html).toContain('data-testid="copy-invite"');
    expect(html).toContain('data-testid="cancel-direct-11"');
    expect(html).not.toContain('style=');
  });

  it('degrades cleanly to fallback note when invite URL exceeds 271-byte QR capacity', () => {
    const longOriginUrl = `https://${'a'.repeat(240)}.example/pvp`;
    const html = render(
      baseModel({
        currentUrl: longOriginUrl,
        lobbyTab: 'direct',
        direct: {
          wallet: ALICE.toLowerCase(),
          incoming: [],
          outgoing: [
            {
              ticketId: 12,
              chainId: 31337,
              contract: ESCROW.toLowerCase(),
              tierUnits: 20_000_000,
              creatorWallet: ALICE.toLowerCase(),
              invitedWallet: BOB.toLowerCase(),
              status: 'queued',
              matchId: null,
              queuedAt: new Date().toISOString(),
            },
          ],
          activeMatches: [],
        },
      }),
    );
    expect(html).toContain('data-testid="direct-invite-card"');
    expect(html).toContain('data-testid="direct-qr-fallback"');
    expect(html).toContain('Share / AirDrop');
    expect(html).toContain('Copy Link');
    expect(html).toContain('data-testid="share-invite"');
    expect(html).toContain('data-testid="copy-invite"');
    expect(html).not.toContain('data-testid="direct-qr-svg"');
    expect(html).not.toContain('style=');
  });

  it('renders acting state with hidden dealer hole, Hit disabled at 21, and sticky dock buttons', () => {
    const html = render(
      baseModel({
        activeMatch: {
          matchId: 5,
          chainId: 31337,
          contract: ESCROW.toLowerCase(),
          mode: 'direct',
          tierUnits: 20_000_000,
          status: 'acting',
          mySeat: 0,
          seatToAct: 0,
          walletNewer: ALICE.toLowerCase(),
          walletOlder: BOB.toLowerCase(),
          ticketNewer: 2,
          ticketOlder: 1,
          refundAfter: new Date(Date.now() + 300_000).toISOString(),
          withinRefundWindow: true,
          result: null,
          feeUnits: null,
          payoutNewer: null,
          payoutOlder: null,
          settleTx: null,
          createdAt: new Date().toISOString(),
          newerRevealed: true,
          olderRevealed: true,
          state: {
            done: false,
            seatToAct: 0,
            nextNonce: 0,
            seat0: {
              cards: [
                { id: 0, rank: 'A', suit: 'S' },
                { id: 12, rank: 'K', suit: 'S' },
              ],
              total: 21,
              soft: true,
              busted: false,
              natural: true,
              stood: false,
              rank: null,
            },
            seat1: {
              cards: [
                { id: 1, rank: '2', suit: 'S' },
                { id: 2, rank: '3', suit: 'S' },
              ],
              total: 5,
              soft: false,
              busted: false,
              natural: false,
              stood: false,
              rank: null,
            },
            dealerUp: { id: 9, rank: '10', suit: 'S' },
            dealerCards: [{ id: 9, rank: '10', suit: 'S' }],
            dealerTotal: null,
            dealerSoft: false,
            dealerNatural: null,
            visibleCardIds: [0, 1, 9, 12, 2],
            visibleCardsHash: ('0x' + '11'.repeat(32)) as `0x${string}`,
            result: null,
          },
        },
      }),
    );
    expect(html).toContain('data-testid="dealer-hole-hidden"');
    expect(html).toContain('data-testid="pvp-hit" disabled');
    expect(html).toContain('data-testid="pvp-stand"');
    expect(html).not.toContain('style=');
  });

  it('renders ready fee breakdown for win (0.1%) and push (0%)', () => {
    const winHtml = render(
      baseModel({
        activeMatch: {
          matchId: 6,
          chainId: 31337,
          contract: ESCROW.toLowerCase(),
          mode: 'queue',
          tierUnits: 20_000_000,
          status: 'ready',
          mySeat: 0,
          seatToAct: null,
          walletNewer: ALICE.toLowerCase(),
          walletOlder: BOB.toLowerCase(),
          ticketNewer: 4,
          ticketOlder: 3,
          refundAfter: new Date(Date.now() + 300_000).toISOString(),
          withinRefundWindow: true,
          result: 'newer',
          feeUnits: 40_000,
          payoutNewer: 39_960_000,
          payoutOlder: 0,
          settleTx: null,
          createdAt: new Date().toISOString(),
          newerRevealed: true,
          olderRevealed: true,
          sigNewer: ('0x' + 'aa'.repeat(65)) as `0x${string}`,
          sigOlder: ('0x' + 'bb'.repeat(65)) as `0x${string}`,
          actions: [],
          state: null,
        },
      }),
    );
    expect(winHtml).toContain('You Win!');
    expect(winHtml).toContain('0.1% fee: $0.04');
    expect(winHtml).toContain('Winner payout: $39.96');

    const pushHtml = render(
      baseModel({
        activeMatch: {
          matchId: 7,
          chainId: 31337,
          contract: ESCROW.toLowerCase(),
          mode: 'queue',
          tierUnits: 20_000_000,
          status: 'ready',
          mySeat: 0,
          seatToAct: null,
          walletNewer: ALICE.toLowerCase(),
          walletOlder: BOB.toLowerCase(),
          ticketNewer: 6,
          ticketOlder: 5,
          refundAfter: new Date(Date.now() + 300_000).toISOString(),
          withinRefundWindow: true,
          result: 'push',
          feeUnits: 0,
          payoutNewer: 20_000_000,
          payoutOlder: 20_000_000,
          settleTx: null,
          createdAt: new Date().toISOString(),
          newerRevealed: true,
          olderRevealed: true,
          sigNewer: ('0x' + 'aa'.repeat(65)) as `0x${string}`,
          sigOlder: ('0x' + 'bb'.repeat(65)) as `0x${string}`,
          actions: [],
          state: null,
        },
      }),
    );
    expect(pushHtml).toContain('Push — Fee: $0.00 (0% on push)');
  });

  it('verifies web/pvp.html and web/src/pvp.css satisfy mobile iOS Safari invariants', () => {
    const html = readFileSync(resolve(ROOT, 'web/pvp.html'), 'utf8');
    expect(html).toContain('viewport-fit=cover');
    expect(html).toContain('/src/pvp.ts');
    expect(html).not.toContain('style=');

    const css = readFileSync(resolve(ROOT, 'web/src/pvp.css'), 'utf8');
    expect(css).toContain('env(safe-area-inset-top)');
    expect(css).toContain('env(safe-area-inset-bottom)');
    expect(css).toContain('env(safe-area-inset-left)');
    expect(css).toContain('env(safe-area-inset-right)');
    expect(css).toContain('overflow-x: clip');
    expect(css).toContain('touch-action: manipulation');
    expect(css).toContain('font-size: 16px');
    expect(css).toContain('min-height: 44px');
    expect(css).toContain('min-height: 52px');
    expect(css).toMatch(/\.pvp-app\s+\.pvp-tier-btn[^{]*\{[^}]*display:\s*grid;/);
    expect(css).toContain(':where(.pvp-app button, .pvp-wallet-link)');
    expect(css).not.toMatch(/^\s*\.pvp-app\s+button\s*(?:,|\{)/m);
    expect(css).toMatch(/\.pvp-banner-msg[^{]*\{[^}]*overflow-wrap:\s*anywhere;/);
    expect(css).toMatch(/\.pvp-banner-msg[^{]*\{[^}]*word-break:\s*break-word;/);
    expect(css).toContain('.pvp-app .note');
    expect(css).toContain('.pvp-app .alert');
    expect(PVP_TIERS_USDC).toEqual([1, 5, 10, 20, 50, 100, 1000, 5000, 10000]);
  });
});

describe('Tier 5 Test B1 — qr.ts capacity boundaries, UTF-8, BCH/Golay bits & XSS escaping', () => {
  function bchFormatRemainder(code15: number): number {
    let rem = code15;
    for (let bit = 14; bit >= 10; bit -= 1) {
      if ((rem >>> bit) & 1) {
        rem ^= 0x537 << (bit - 10);
      }
    }
    return rem;
  }

  function golayVersionRemainder(code18: number): number {
    let rem = code18;
    for (let bit = 17; bit >= 12; bit -= 1) {
      if ((rem >>> bit) & 1) {
        rem ^= 0x1f25 << (bit - 12);
      }
    }
    return rem;
  }

  it('enforces exact byte capacity transitions across v1..v10 M and v10 L, and rejects >271 UTF-8 bytes', () => {
    const boundaries: Array<[number, number, 'M' | 'L', number]> = [
      [14, 1, 'M', 21],
      [26, 2, 'M', 25],
      [42, 3, 'M', 29],
      [62, 4, 'M', 33],
      [84, 5, 'M', 37],
      [106, 6, 'M', 41],
      [122, 7, 'M', 45],
      [152, 8, 'M', 49],
      [180, 9, 'M', 53],
      [213, 10, 'M', 57],
      [271, 10, 'L', 57],
    ];
    for (const [len, version, ecc, size] of boundaries) {
      const qr = encodeQr('a'.repeat(len));
      expect(qr.version).toBe(version);
      expect(qr.ecc).toBe(ecc);
      expect(qr.size).toBe(size);
    }

    expect(() => encodeQr('a'.repeat(272))).toThrow(/capacity/i);
    // 91 * 3-byte UTF-8 chars = 273 bytes (> 271), even though JS string .length === 91
    const multiByte = '♠'.repeat(91);
    expect(multiByte.length).toBe(91);
    expect(() => encodeQr(multiByte)).toThrow(/capacity/i);
  });

  it('writes valid BCH(15,5) format bits and Golay(18,6) version bits into QR modules', () => {
    for (const payload of ['https://freebj.example/pvp?direct=1', 'a'.repeat(130), 'a'.repeat(240)]) {
      const qr = encodeQr(payload);
      const n = qr.size;
      const bitAt = (r: number, c: number) => qr.modules[r * n + c]!;

      let fmtTopLeft = 0;
      for (let i = 0; i <= 5; i += 1) fmtTopLeft |= bitAt(i, 8) << i;
      fmtTopLeft |= bitAt(7, 8) << 6;
      fmtTopLeft |= bitAt(8, 8) << 7;
      fmtTopLeft |= bitAt(8, 7) << 8;
      for (let i = 9; i < 15; i += 1) fmtTopLeft |= bitAt(8, 14 - i) << i;

      let fmtSplit = 0;
      for (let i = 0; i < 8; i += 1) fmtSplit |= bitAt(8, n - 1 - i) << i;
      for (let i = 8; i < 15; i += 1) fmtSplit |= bitAt(n - 15 + i, 8) << i;

      expect(fmtTopLeft).toBe(fmtSplit);
      const unmaskedFmt = fmtTopLeft ^ 0x5412;
      expect(bchFormatRemainder(unmaskedFmt)).toBe(0);
      const expectedEccBits = qr.ecc === 'M' ? 0b00 : 0b01;
      expect(unmaskedFmt >>> 10).toBe((expectedEccBits << 3) | qr.mask);

      if (qr.version >= 7) {
        let verTR = 0;
        let verBL = 0;
        for (let i = 0; i < 18; i += 1) {
          const a = n - 11 + (i % 3);
          const b = Math.floor(i / 3);
          verTR |= bitAt(b, a) << i;
          verBL |= bitAt(a, b) << i;
        }
        expect(verTR).toBe(verBL);
        expect(verTR >>> 12).toBe(qr.version);
        expect(golayVersionRemainder(verTR)).toBe(0);
      }
    }
  });

  it('escapes XSS payloads in label, className, and testId attributes of renderQrSvg', () => {
    const xss = '"> <script>alert(1)</script>';
    const svg = renderQrSvg('https://freebj.example/pvp?direct=7', {
      label: xss,
      className: xss,
      testId: xss,
    });
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('"> <script>');
    expect(svg).toContain('&quot;&gt; &lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('Tier 5 Test B2 — wallets.ts & invite.ts edge cases', () => {
  it('detects iPadOS desktop-mode vs macOS and preserves ports/paths/queries/hashes in deep links', () => {
    expect(isIosDevice({ userAgent: 'Mozilla/5.0', platform: 'MacIntel', maxTouchPoints: 5 })).toBe(true);
    expect(isIosDevice({ userAgent: 'Mozilla/5.0', platform: 'MacIntel', maxTouchPoints: 0 })).toBe(false);

    expect(() => buildWalletDeepLinks('not-a-url')).toThrow();
    const target = `https://app.example.com:8443/sub/pvp?direct=7&tier=50&creator=${ALICE.toLowerCase()}#invite`;
    const links = buildWalletDeepLinks(target);
    expect(links.find((l) => l.id === 'metamask')!.href).toBe(
      `https://metamask.app.link/dapp/app.example.com:8443/sub/pvp?direct=7&tier=50&creator=${ALICE.toLowerCase()}#invite`,
    );
    expect(new URL(links.find((l) => l.id === 'coinbase')!.href).searchParams.get('cb_url')).toBe(target);
    expect(new URL(links.find((l) => l.id === 'rainbow')!.href).searchParams.get('url')).toBe(target);
    expect(new URL(links.find((l) => l.id === 'trust')!.href).searchParams.get('url')).toBe(target);
  });

  it('falls back to clipboard on non-AbortError share rejection, returns manual when clipboard fails, and validates invite inputs', async () => {
    const url = `https://freebj.example/pvp?direct=7&tier=20&creator=${ALICE.toLowerCase()}`;
    const clipOk = vi.fn(async () => undefined);
    const nonAbortShare = vi.fn(async () => {
      throw new Error('Share sheet unavailable');
    });

    expect(
      await shareInviteLink(url, 20, 7, {
        navigator: { share: nonAbortShare, clipboard: { writeText: clipOk } as unknown as Clipboard },
      }),
    ).toBe('copied');
    expect(clipOk).toHaveBeenCalledWith(url);

    const clipFail = vi.fn(async () => {
      throw new Error('Permission denied');
    });
    expect(
      await shareInviteLink(url, 20, 7, {
        navigator: { share: nonAbortShare, clipboard: { writeText: clipFail } as unknown as Clipboard },
      }),
    ).toBe('manual');
    expect(
      await copyText(url, { navigator: { clipboard: { writeText: clipFail } as unknown as Clipboard } }),
    ).toBe(false);

    for (const bad of ['0', '-5', '01', '9007199254740992', '', '   ', '?direct=01']) {
      expect(parseInviteInput(bad)).toBeNull();
    }
    expect(parseInviteInput('http://127.0.0.1:8080/pvp/?direct=7&tier=20')).toBe(7);
  });
});

describe('Tier 5 Test B3 — view.ts XSS escaping, state machine & Bug 3 regression', () => {
  it('escapes HTML/attribute XSS payloads across all user-controlled fields', () => {
    const payload = '<img src=x onerror=alert(1)>" onmouseover="alert(1)';
    const lobbyHtml = render(
      baseModel({
        lobbyTab: 'direct',
        error: payload,
        notice: payload,
        opponentInput: payload,
        inviteLookupInput: payload,
        inviteLookupError: payload,
        currentUrl: `https://freebj.example/pvp?x=${encodeURIComponent(payload)}`,
      }),
    );
    expect(lobbyHtml).not.toContain('<img');
    expect(lobbyHtml).not.toContain('" onmouseover="');
    expect(lobbyHtml).toContain('&lt;img src=x onerror=alert(1)&gt;&quot; onmouseover=&quot;alert(1)');
  });

  it('covers setup, disconnected, auth-needed, paused, open/pending tickets, wrongWallet (Bug 3), reveal/refund/refunded, self-play, and formatUnits', () => {
    expect(formatUnits(0n, 6)).toBe('0.00');
    expect(formatUnits(19_980_000_000n, 6)).toBe('19,980.00');

    const setupHtml = render(
      baseModel({
        ready: false,
        config: { chainId: 31337, rpcUrl: '', escrow: null, usdc: null, problem: 'Missing VITE_PVP_ESCROW_ADDRESS' },
      }),
    );
    expect(setupHtml).toContain('data-testid="setup"');
    expect(setupHtml).toContain('Missing VITE_PVP_ESCROW_ADDRESS');
    expect(setupHtml).not.toContain('style=');

    const disconnectedHtml = render(baseModel({ account: null, sessionWallet: null }));
    expect(disconnectedHtml).toContain('data-testid="connect-primary"');
    expect(disconnectedHtml).toContain('data-testid="dock-connect"');

    const authHtml = render(baseModel({ sessionWallet: null }));
    expect(authHtml).toContain('data-testid="login-primary"');
    expect(authHtml).toContain('data-testid="dock-login"');

    const pausedHtml = render(
      baseModel({
        snapshot: { ...baseModel().snapshot!, paused: true },
        queue: {
          wallet: ALICE.toLowerCase(),
          tiers: PVP_TIER_UNITS.map((tierUnits, i) => ({
            tierUnits,
            queuedCount: i === 0 ? 1 : 0,
            place: i === 0 ? 0 : null,
          })),
          openTicket: {
            ticketId: 15,
            chainId: 31337,
            contract: ESCROW.toLowerCase(),
            wallet: ALICE.toLowerCase(),
            mode: 'queue',
            tierUnits: 20_000_000,
            queueIndex: 1,
            status: 'queued',
            matchId: null,
            queuedAt: new Date().toISOString(),
          },
          activeMatch: null,
        },
      }),
    );
    expect(pausedHtml).toContain('data-testid="paused-banner"');
    expect(pausedHtml).toContain('data-testid="open-ticket"');
    expect(pausedHtml).toContain('Next up');
    expect(pausedHtml).toContain('data-testid="cancel-ticket"');
    expect(pausedHtml).not.toContain('data-testid="cancel-ticket" disabled');

    const pausedIdleHtml = render(
      baseModel({ snapshot: { ...baseModel().snapshot!, paused: true } }),
    );
    expect(pausedIdleHtml).toContain('data-testid="join-queue" disabled');
    expect(pausedIdleHtml).toContain('data-testid="dock-join-queue" disabled');

    const ahead2Html = render(
      baseModel({
        queue: {
          wallet: ALICE.toLowerCase(),
          tiers: PVP_TIER_UNITS.map((tierUnits, i) => ({
            tierUnits,
            queuedCount: i === 0 ? 3 : 0,
            place: i === 0 ? 2 : null,
          })),
          openTicket: null,
          activeMatch: null,
        },
        pendingTicket: { mode: 'queue', ticketId: 21, tierUnits: 20_000_000 },
      }),
    );
    expect(ahead2Html).toContain('2 ahead');
    expect(ahead2Html).toContain('data-testid="pending-ticket"');

    const pendingDirectHtml = render(
      baseModel({
        lobbyTab: 'direct',
        pendingTicket: { mode: 'direct', ticketId: 22, tierUnits: 20_000_000, invitedOpponent: BOB },
        pendingDirectJoinMatchId: 9,
      }),
    );
    expect(pendingDirectHtml).toContain('data-testid="pending-direct-match"');
    expect(pendingDirectHtml).toContain('data-testid="direct-invite-card"');

    // Wrong wallet on queued AND paired direct invite preview (Bug 3 regression)
    const wrongWalletQueued = render(
      baseModel({
        inviteParams: { ticketId: 30, tierUsdc: 20, creator: BOB.toLowerCase() },
        onChainDirectTicket: {
          ticketId: 30,
          wallet: BOB,
          status: 1,
          isDirect: true,
          invitedOpponent: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
          matchId: 0,
          tierUnits: 20_000_000,
        },
      }),
    );
    expect(wrongWalletQueued).toContain('not the invited wallet');
    expect(wrongWalletQueued).not.toContain('data-testid="join-direct"');
    expect(wrongWalletQueued).not.toContain('data-testid="dock-join-direct"');

    const wrongWalletPaired = render(
      baseModel({
        inviteParams: { ticketId: 31, tierUsdc: 20, creator: BOB.toLowerCase() },
        onChainDirectTicket: {
          ticketId: 31,
          wallet: BOB,
          status: 2,
          isDirect: true,
          invitedOpponent: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
          matchId: 88,
          tierUnits: 20_000_000,
        },
      }),
    );
    expect(wrongWalletPaired).toContain('not the invited wallet');
    expect(wrongWalletPaired).not.toContain('data-testid="open-invited-match"');

    const invitedPaired = render(
      baseModel({
        inviteParams: { ticketId: 31, tierUsdc: 20, creator: BOB.toLowerCase() },
        onChainDirectTicket: {
          ticketId: 31,
          wallet: BOB,
          status: 2,
          isDirect: true,
          invitedOpponent: ALICE,
          matchId: 88,
          tierUnits: 20_000_000,
        },
      }),
    );
    expect(invitedPaired).toContain('data-testid="open-invited-match"');

    const resignHtml = render(
      baseModel({
        missingLocalSeedTicketIds: [12],
        activeMatch: {
          matchId: 12,
          chainId: 31337,
          contract: ESCROW.toLowerCase(),
          mode: 'queue',
          tierUnits: 20_000_000,
          status: 'reveal',
          mySeat: 0,
          seatToAct: null,
          walletNewer: ALICE.toLowerCase(),
          walletOlder: BOB.toLowerCase(),
          ticketNewer: 12,
          ticketOlder: 11,
          refundAfter: new Date(Date.now() + 300_000).toISOString(),
          withinRefundWindow: true,
          result: null,
          feeUnits: null,
          payoutNewer: null,
          payoutOlder: null,
          settleTx: null,
          createdAt: new Date().toISOString(),
          newerRevealed: false,
          olderRevealed: true,
          state: null,
        },
      }),
    );
    expect(resignHtml).toContain('data-testid="resign-reveal"');
    expect(resignHtml).toContain('data-testid="dock-reveal"');
    expect(resignHtml).toContain('Re-sign &amp; Reveal');

    const expiredActingHtml = render(
      baseModel({
        activeMatch: {
          matchId: 13,
          chainId: 31337,
          contract: ESCROW.toLowerCase(),
          mode: 'queue',
          tierUnits: 20_000_000,
          status: 'acting',
          mySeat: 1,
          seatToAct: 1,
          walletNewer: ALICE.toLowerCase(),
          walletOlder: ALICE.toLowerCase(),
          ticketNewer: 14,
          ticketOlder: 13,
          refundAfter: new Date(Date.now() - 10_000).toISOString(),
          withinRefundWindow: false,
          result: null,
          feeUnits: null,
          payoutNewer: null,
          payoutOlder: null,
          settleTx: null,
          createdAt: new Date().toISOString(),
          newerRevealed: true,
          olderRevealed: true,
          state: {
            done: false,
            seatToAct: 1,
            nextNonce: 1,
            seat0: { cards: [{ id: 1, rank: '2', suit: 'S' }, { id: 2, rank: '3', suit: 'S' }], total: 5, soft: false, busted: false, natural: false, stood: true, rank: null },
            seat1: { cards: [{ id: 3, rank: '4', suit: 'S' }, { id: 4, rank: '5', suit: 'S' }], total: 9, soft: false, busted: false, natural: false, stood: false, rank: null },
            dealerUp: { id: 5, rank: '6', suit: 'S' },
            dealerCards: [{ id: 5, rank: '6', suit: 'S' }],
            dealerTotal: null,
            dealerSoft: false,
            dealerNatural: null,
            visibleCardIds: [1, 3, 5, 2, 4],
            visibleCardsHash: ('0x' + '22'.repeat(32)) as `0x${string}`,
            result: null,
          },
        },
      }),
    );
    expect(expiredActingHtml).toContain('Seat 0 (You · Newer)');
    expect(expiredActingHtml).toContain('Seat 1 (You · Older)');
    expect(expiredActingHtml).toContain('data-testid="inline-hit" disabled');
    expect(expiredActingHtml).toContain('data-testid="inline-stand" disabled');
    expect(expiredActingHtml).toContain('data-testid="refund-match"');
    expect(expiredActingHtml).toContain('data-testid="dock-refund"');

    const selfActingHtml = render(
      baseModel({
        activeMatch: {
          matchId: 14,
          chainId: 31337,
          contract: ESCROW.toLowerCase(),
          mode: 'queue',
          tierUnits: 20_000_000,
          status: 'acting',
          mySeat: 1,
          seatToAct: 1,
          walletNewer: ALICE.toLowerCase(),
          walletOlder: ALICE.toLowerCase(),
          ticketNewer: 16,
          ticketOlder: 15,
          refundAfter: new Date(Date.now() + 300_000).toISOString(),
          withinRefundWindow: true,
          result: null,
          feeUnits: null,
          payoutNewer: null,
          payoutOlder: null,
          settleTx: null,
          createdAt: new Date().toISOString(),
          newerRevealed: true,
          olderRevealed: true,
          state: {
            done: false,
            seatToAct: 1,
            nextNonce: 1,
            seat0: { cards: [{ id: 1, rank: '2', suit: 'S' }, { id: 2, rank: '3', suit: 'S' }], total: 5, soft: false, busted: false, natural: false, stood: true, rank: null },
            seat1: { cards: [{ id: 3, rank: '4', suit: 'S' }, { id: 4, rank: '5', suit: 'S' }], total: 9, soft: false, busted: false, natural: false, stood: false, rank: null },
            dealerUp: { id: 5, rank: '6', suit: 'S' },
            dealerCards: [{ id: 5, rank: '6', suit: 'S' }],
            dealerTotal: null,
            dealerSoft: false,
            dealerNatural: null,
            visibleCardIds: [1, 3, 5, 2, 4],
            visibleCardsHash: ('0x' + '22'.repeat(32)) as `0x${string}`,
            result: null,
          },
        },
      }),
    );
    expect(selfActingHtml).toContain('Acting for Seat 1');

    const selfRefundedHtml = render(
      baseModel({
        snapshot: { ...baseModel().snapshot!, claimable: 20_000_000n },
        activeMatch: {
          matchId: 15,
          chainId: 31337,
          contract: ESCROW.toLowerCase(),
          mode: 'queue',
          tierUnits: 20_000_000,
          status: 'refunded',
          mySeat: 0,
          seatToAct: null,
          walletNewer: ALICE.toLowerCase(),
          walletOlder: ALICE.toLowerCase(),
          ticketNewer: 18,
          ticketOlder: 17,
          refundAfter: new Date(Date.now() - 10_000).toISOString(),
          withinRefundWindow: false,
          result: null,
          feeUnits: 0,
          payoutNewer: 20_000_000,
          payoutOlder: 20_000_000,
          settleTx: null,
          createdAt: new Date().toISOString(),
          newerRevealed: true,
          olderRevealed: true,
          sigNewer: ('0x' + 'aa'.repeat(65)) as `0x${string}`,
          sigOlder: ('0x' + 'bb'.repeat(65)) as `0x${string}`,
          actions: [],
          state: null,
        },
      }),
    );
    expect(selfRefundedHtml).toContain('Match Refunded');
    expect(selfRefundedHtml).toContain('Fee: $0.00');
    expect(selfRefundedHtml).toContain('data-testid="claim-settled"');
    expect(selfRefundedHtml).toContain('data-testid="dock-claim"');
    expect(selfRefundedHtml).toContain('data-testid="back-to-lobby"');

    const selfWinHtml = render(
      baseModel({
        activeMatch: {
          matchId: 16,
          chainId: 31337,
          contract: ESCROW.toLowerCase(),
          mode: 'queue',
          tierUnits: 20_000_000,
          status: 'ready',
          mySeat: 0,
          seatToAct: null,
          walletNewer: ALICE.toLowerCase(),
          walletOlder: ALICE.toLowerCase(),
          ticketNewer: 20,
          ticketOlder: 19,
          refundAfter: new Date(Date.now() + 300_000).toISOString(),
          withinRefundWindow: true,
          result: 'newer',
          feeUnits: 40_000,
          payoutNewer: 39_960_000,
          payoutOlder: 0,
          settleTx: null,
          createdAt: new Date().toISOString(),
          newerRevealed: true,
          olderRevealed: true,
          sigNewer: ('0x' + 'aa'.repeat(65)) as `0x${string}`,
          sigOlder: ('0x' + 'bb'.repeat(65)) as `0x${string}`,
          actions: [],
          state: null,
        },
      }),
    );
    expect(selfWinHtml).toContain('Seat 0 Wins');
  });
});

describe('Tier 5 Test B4 — web/src/pvp/chain.ts EIP-1193 & viem transport tests + Bug 1 regression', () => {
  const combinedAbi = [...escrowAbi, ...usdcAbi] as const;
  const aliceAccount = privateKeyToAccount(
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  );
  const readyConfig: ReadyPvpConfig = {
    chainId: 31337,
    rpcUrl: 'http://127.0.0.1:8545',
    escrow: ESCROW,
    usdc: USDC,
    problem: null,
  };
  const baseSnap: PvpChainSnapshot = {
    chainId: 31337,
    blockTime: 1_700_000_000n,
    paused: false,
    usdcBalance: 1_000_000_000n,
    claimable: 0n,
    allowance: 0n,
    decimals: 6,
    tokenName: 'Mock USDC',
    tokenVersion: '2',
    eip3009Supported: true,
  };

  function makeRpcReceipt(txHash: Hex, logAddress: Hex, topics: readonly Hex[], data: Hex) {
    return {
      blockHash: zeroHash,
      blockNumber: '0x1',
      contractAddress: null,
      cumulativeGasUsed: '0x5208',
      effectiveGasPrice: '0x3b9aca00',
      from: aliceAccount.address,
      gasUsed: '0x5208',
      logs: [
        {
          address: logAddress,
          topics: [...topics],
          data,
          blockHash: zeroHash,
          blockNumber: '0x1',
          logIndex: '0x0',
          removed: false,
          transactionHash: txHash,
          transactionIndex: '0x0',
        },
      ],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: '0x1',
      to: logAddress,
      transactionHash: txHash,
      transactionIndex: '0x0',
      type: '0x2',
    };
  }

  function makeClients(opts: {
    predictedTicketId?: bigint;
    emittedTicketId?: bigint;
    allowance?: bigint;
    compactEip3009V?: boolean;
    typedDataError?: { code: number; message: string };
    mode?: 'queue' | 'joinDirect';
  }) {
    const sentTxs: Array<{ to: string; data: Hex; fnName: string; args: readonly unknown[] }> = [];
    const receipts = new Map<Hex, ReturnType<typeof makeRpcReceipt>>();
    let txCounter = 1;

    const handler: EthereumProvider = {
      async request({ method, params }) {
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_getBlockByNumber') {
          return {
            hash: zeroHash,
            parentHash: zeroHash,
            sha3Uncles: zeroHash,
            miner: aliceAccount.address,
            stateRoot: zeroHash,
            transactionsRoot: zeroHash,
            receiptsRoot: zeroHash,
            logsBloom: `0x${'00'.repeat(256)}`,
            difficulty: '0x0',
            number: '0x1',
            gasLimit: '0x1c9c380',
            gasUsed: '0x0',
            timestamp: '0x6553f100',
            extraData: '0x',
            mixHash: zeroHash,
            nonce: '0x0000000000000000',
            baseFeePerGas: '0x3b9aca00',
            transactions: [],
            uncles: [],
          };
        }
        if (method === 'eth_call') {
          const callParams = (params as [{ data: Hex }])[0];
          const decoded = decodeFunctionData({
            abi: combinedAbi,
            data: callParams.data,
          });
          if (decoded.functionName === 'nextTicketId') {
            return encodeFunctionResult({
              abi: escrowAbi,
              functionName: 'nextTicketId',
              result: opts.predictedTicketId ?? 7n,
            });
          }
          if (decoded.functionName === 'allowance') {
            return encodeFunctionResult({
              abi: usdcAbi,
              functionName: 'allowance',
              result: opts.allowance ?? 0n,
            });
          }
          throw new Error(`Unexpected eth_call: ${decoded.functionName}`);
        }
        if (method === 'personal_sign') {
          const [msgHex] = params as [Hex, string];
          return aliceAccount.signMessage({ message: { raw: msgHex } });
        }
        if (method === 'eth_signTypedData_v4') {
          if (opts.typedDataError) {
            const err = new Error(opts.typedDataError.message) as Error & { code: number };
            err.code = opts.typedDataError.code;
            throw err;
          }
          const [, rawJson] = params as [string, string];
          const typed = JSON.parse(rawJson) as Parameters<typeof aliceAccount.signTypedData>[0];
          const sig = await aliceAccount.signTypedData(typed);
          if (!opts.compactEip3009V) return sig;
          const bytes = hexToBytes(sig, 65);
          bytes[64] = bytes[64] === 27 ? 0 : 1;
          return bytesToHex(bytes);
        }
        if (method === 'eth_sendTransaction') {
          const txReq = (params as [{ to: Hex; data: Hex }])[0];
          const decoded = decodeFunctionData({
            abi: combinedAbi,
            data: txReq.data,
          });
          sentTxs.push({
            to: txReq.to,
            data: txReq.data,
            fnName: decoded.functionName,
            args: (decoded.args ?? []) as readonly unknown[],
          });
          const txHash = `0x${String(txCounter++).padStart(64, '0')}` as Hex;
          const emittedTicketId = opts.emittedTicketId ?? opts.predictedTicketId ?? 7n;
          if (decoded.functionName === 'approve') {
            receipts.set(txHash, makeRpcReceipt(txHash, USDC, [], '0x'));
          } else if (opts.mode === 'joinDirect') {
            const topics = encodeEventTopics({
              abi: escrowAbi,
              eventName: 'DirectJoined',
              args: { matchId: 3n, creatorTicketId: 5n, joinerTicketId: emittedTicketId },
            }) as Hex[];
            const data = encodeAbiParameters(parseAbiParameters('address, bytes32'), [
              aliceAccount.address,
              zeroHash,
            ]);
            receipts.set(txHash, makeRpcReceipt(txHash, ESCROW, topics, data));
          } else {
            const topics = encodeEventTopics({
              abi: escrowAbi,
              eventName: 'Queued',
              args: { ticketId: emittedTicketId, wallet: aliceAccount.address },
            }) as Hex[];
            const data = encodeAbiParameters(parseAbiParameters('uint256, bytes32, uint64'), [
              20_000_000n,
              zeroHash,
              1n,
            ]);
            receipts.set(txHash, makeRpcReceipt(txHash, ESCROW, topics, data));
          }
          return txHash;
        }
        if (method === 'eth_getTransactionReceipt') {
          const [hash] = params as [Hex];
          return receipts.get(hash) ?? null;
        }
        throw new Error(`Unhandled RPC method: ${method}`);
      },
    };

    const chain = pvpChain(readyConfig);
    const publicClient = createPublicClient({ chain, transport: custom(handler) });
    const walletClient = createWalletClient({ chain, transport: custom(handler) });
    return {
      sentTxs,
      ctx: {
        publicClient,
        walletClient,
        config: readyConfig,
        account: aliceAccount.address,
        snapshot: baseSnap,
      },
    };
  }

  it('ensurePvpChain falls back to wallet_addEthereumChain on 4902', async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const provider: EthereumProvider = {
      async request({ method, params }) {
        calls.push({ method, params });
        if (method === 'eth_chainId') return '0x1';
        if (method === 'wallet_switchEthereumChain') {
          const err = new Error('Unrecognized chain ID') as Error & { code: number };
          err.code = 4902;
          throw err;
        }
        if (method === 'wallet_addEthereumChain') return null;
        throw new Error(`Unexpected: ${method}`);
      },
    };

    await ensurePvpChain(provider, readyConfig);
    expect(calls.map((c) => c.method)).toEqual([
      'eth_chainId',
      'wallet_switchEthereumChain',
      'wallet_addEthereumChain',
    ]);
    const addParams = (calls[2]!.params as Array<{ chainId: string; rpcUrls: string[] }>)[0]!;
    expect(addParams.chainId).toBe('0x7a69');
    expect(addParams.rpcUrls).toEqual(['http://127.0.0.1:8545']);
  });

  it('normalizes EIP-3009 v=0/1 to 27/28 (Bug 1 regression), falls back on -32601, and rethrows 4001', async () => {
    // 1. Bug 1 regression: wallet returns v = 0 or v = 1 -> joinWithAuthorization receives 27 or 28
    const compact = makeClients({ compactEip3009V: true });
    const joined = await joinPublicQueue(compact.ctx, 20_000_000);
    expect(joined.ticketId).toBe(7);
    expect(compact.sentTxs).toHaveLength(1);
    expect(compact.sentTxs[0]!.fnName).toBe('joinWithAuthorization');
    const vArg = Number(compact.sentTxs[0]!.args[5]);
    expect(vArg === 27 || vArg === 28).toBe(true);

    // 2. -32601 unsupported eth_signTypedData_v4 -> falls back to approve + join and saves seed sig
    const store = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    };
    try {
      const fallback = makeClients({
        typedDataError: { code: -32601, message: 'Method not found' },
      });
      const res = await joinPublicQueue(fallback.ctx, 20_000_000);
      expect(res.ticketId).toBe(7);
      expect(fallback.sentTxs.map((t) => t.fnName)).toEqual(['approve', 'join']);
      const saved = store.get(seedStorageKey(31337, ESCROW, aliceAccount.address, 7));
      expect(saved).toBe(res.seedSig.toLowerCase());
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }

    // 3. 4001 user rejection -> rethrows instead of falling back to approve + join
    const rejected = makeClients({
      typedDataError: { code: 4001, message: 'User rejected request' },
    });
    await expect(joinPublicQueue(rejected.ctx, 20_000_000)).rejects.toThrow(/User rejected/);
    expect(rejected.sentTxs).toHaveLength(0);
  });

  it('reports cancel() vs refundMatch() on verifyPredictedTicketId mismatch and maps all revert texts', async () => {
    const queueRace = makeClients({ predictedTicketId: 7n, emittedTicketId: 8n, mode: 'queue' });
    await expect(joinPublicQueue(queueRace.ctx, 20_000_000)).rejects.toThrow(/Cancel ticket #8/);

    const directRace = makeClients({
      predictedTicketId: 9n,
      emittedTicketId: 10n,
      mode: 'joinDirect',
    });
    await expect(joinDirectInvite(directRace.ctx, 5, 20_000_000)).rejects.toThrow(
      /Match #3.*refundMatch\(\)/,
    );

    expect(pvpErrorText({ code: 4001 })).toBe('Wallet request was rejected.');
    const mappedErrors = [
      ['EnforcedPause', /paused/i],
      ['NotInvitedOpponent', /not the invited friend/i],
      ['TooEarly', /10-minute refund window/i],
      ['InvalidSignature', /EIP-3009/i],
      ['BadReveal', /commit/i],
      ['BadActionSig', /action signature/i],
    ] as const;
    for (const [errorName, pattern] of mappedErrors) {
      const reverted = new ContractFunctionRevertedError({
        abi: combinedAbi,
        data: encodeErrorResult({ abi: combinedAbi, errorName }),
        functionName: 'join',
      });
      const wrapped = new BaseError('Reverted', { cause: reverted });
      expect(pvpErrorText(wrapped)).toMatch(pattern);
    }
  });

  it('exposes Base Sepolia / Base metadata, actionable non-HTTPS LAN RPC error, and history UI', async () => {
    expect(pvpChainMeta(BASE_SEPOLIA_CHAIN_ID)).toEqual({
      name: 'Base Sepolia',
      shortLabel: 'Base Sepolia · 84532',
      explorerUrl: 'https://sepolia.basescan.org',
    });
    expect(pvpChainMeta(BASE_MAINNET_CHAIN_ID)).toEqual({
      name: 'Base',
      shortLabel: 'Base · 8453',
      explorerUrl: 'https://basescan.org',
    });

    const lanConfig: ReadyPvpConfig = {
      chainId: 31337,
      rpcUrl: 'http://192.168.1.50:8545',
      escrow: ESCROW,
      usdc: USDC,
      problem: null,
    };
    const rejectingProvider: EthereumProvider = {
      request: async ({ method }) => {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'wallet_switchEthereumChain') throw { code: 4902, message: 'Unknown chain' };
        if (method === 'wallet_addEthereumChain') throw new Error('Invalid URL');
        return null;
      },
    };
    await expect(ensurePvpChain(rejectingProvider, lanConfig)).rejects.toThrow(
      /non-HTTPS RPC.*192\.168\.1\.50:8545/i,
    );

    const html = render(
      baseModel({
        config: {
          chainId: BASE_SEPOLIA_CHAIN_ID,
          rpcUrl: 'https://sepolia.base.org',
          escrow: ESCROW,
          usdc: USDC,
          problem: null,
        },
        history: {
          wallet: ALICE.toLowerCase(),
          stats: { matchesPlayed: 2, wins: 1, losses: 0, pushes: 1, refunds: 0, netUnits: 19_960_000 },
          matches: [
            {
              matchId: 12,
              chainId: BASE_SEPOLIA_CHAIN_ID,
              contract: ESCROW.toLowerCase(),
              mode: 'queue',
              tierUnits: 20_000_000,
              status: 'settled',
              mySeat: 0,
              opponent: BOB.toLowerCase(),
              outcome: 'win',
              netUnits: 19_960_000,
              feeUnits: 40_000,
              settleTx: `0x${'ab'.repeat(32)}`,
              createdAt: '2026-12-01T10:00:00.000Z',
            },
          ],
        },
        soundMuted: true,
      }),
    );
    expect(html).toContain('Base Sepolia · 84532');
    expect(html).toContain('data-testid="pvp-history"');
    expect(html).toContain('1W · 0L · 1P');
    expect(html).toContain('+$19.96 USDC');
    expect(html).toContain('https://sepolia.basescan.org/tx/');
    expect(html).toContain('data-testid="sound-toggle"');
    expect(html).toContain('Sound Off');
  });

  it('builds and parses zero-address queue challenge invite links, messages, banners, and OG tags', async () => {
    const qUrl = buildQueueChallengeUrl('https://freebj.example/pvp?old=1#x', {
      tierUsdc: 5,
      creator: ALICE,
      ticketId: 7,
    });
    expect(qUrl).toBe(
      `https://freebj.example/pvp?challenge=1&tier=5&from=${ALICE.toLowerCase()}&ticket=7`,
    );

    const parsed = parseQueueChallengeParams(new URL(qUrl).search);
    expect(parsed).toEqual({
      tierUsdc: 5,
      creator: ALICE.toLowerCase(),
      ticketId: 7,
    });
    expect(parseQueueChallengeParams('?direct=7&tier=5')).toBeNull();

    const msg = formatInviteMessage({
      mode: 'queue',
      inviteUrl: qUrl,
      tierUsdc: 5,
      ticketId: 7,
    });
    expect(msg).toContain('Play me heads-up Blackjack for $5 USDC on Base!');
    expect(msg).toContain('Ticket #7');
    expect(msg).toContain(qUrl);

    const writeText = vi.fn().mockResolvedValue(undefined);
    const shareOutcome = await shareQueueChallenge(qUrl, 5, 7, {
      navigator: { clipboard: { writeText } as unknown as Clipboard },
    });
    expect(shareOutcome).toBe('copied');
    expect(writeText).toHaveBeenCalledWith(msg);

    const htmlQueued = render(
      baseModel({
        queue: {
          wallet: ALICE.toLowerCase(),
          tiers: PVP_TIER_UNITS.map((tierUnits) => ({
            tierUnits,
            queuedCount: tierUnits === 5_000_000 ? 1 : 0,
            place: tierUnits === 5_000_000 ? 0 : null,
          })),
          openTicket: {
            ticketId: 7,
            chainId: 31337,
            contract: ESCROW.toLowerCase(),
            wallet: ALICE.toLowerCase(),
            mode: 'queue',
            tierUnits: 5_000_000,
            queueIndex: 1,
            status: 'queued',
            matchId: null,
            queuedAt: '2026-12-03T00:00:00Z',
          },
          activeMatch: null,
        },
      }),
    );
    expect(htmlQueued).toContain('data-testid="copy-queue-invite-msg"');
    expect(htmlQueued).toContain('data-testid="share-queue-invite"');
    expect(htmlQueued).toContain('data-testid="copy-my-wallet"');

    const htmlChallenged = render(
      baseModel({
        account: BOB,
        sessionWallet: BOB.toLowerCase(),
        challengeParams: parsed,
        queue: {
          wallet: BOB.toLowerCase(),
          tiers: PVP_TIER_UNITS.map((tierUnits) => ({
            tierUnits,
            queuedCount: tierUnits === 5_000_000 ? 1 : 0,
            place: null,
          })),
          openTicket: null,
          activeMatch: null,
        },
      }),
    );
    expect(htmlChallenged).toContain('data-testid="queue-challenge-banner"');
    expect(htmlChallenged).toContain('1 player waiting in the $5 queue right now!');

    const ogHtml = injectPvpOpenGraph(
      '<!doctype html><html><head><title>Free BJ PvP</title></head><body></body></html>',
      qUrl,
    );
    expect(ogHtml).toContain('content="$5 USDC Heads-Up Blackjack Challenge"');
    expect(ogHtml).toContain('Ticket #7');
  });
});
