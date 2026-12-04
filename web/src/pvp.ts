import {
  getAddress,
  isAddress,
  keccak256,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import {
  computeActionStructHash,
  formatRevealMessage,
  PVP_TIERS_USDC,
  PVP_TIER_UNITS,
  visibleCardsHash,
  type PvpActionKind,
} from '../../src/game/pvp.ts';
import { formatPvpSiweMessage, randomSiweNonce } from '../../src/auth/siwe-message.ts';
import './styles.css';
import './pvp.css';
import {
  ApiError,
  getDirect,
  getDirectTicket,
  getHistory,
  getMatch,
  getQueue,
  loginSession,
  logoutSession,
  postAction,
  postReveal,
  type MatchView,
  type PvpScope,
} from './pvp/api.ts';
import {
  cancelTicketAndClaim,
  claimIfPositive,
  createDirectInvite,
  ensurePvpChain,
  joinDirectInvite,
  joinPublicQueue,
  loadChainSnapshot,
  makePvpBrowserWallet,
  makePvpPublicClient,
  mintTestUsdc,
  pvpErrorText,
  readOnChainDirectTicket,
  readTicketCommit,
  refundMatchAndClaim,
  settleMatchAndClaim,
} from './pvp/chain.ts';
import { ANVIL_CHAIN_ID, loadPvpConfig, pvpConfigReady } from './pvp/config.ts';
import {
  buildDirectInviteUrl,
  copyText,
  formatInviteMessage,
  parseDirectInviteParams,
  parseInviteInput,
  parseQueueChallengeParams,
  shareInviteLink,
  shareQueueChallenge,
} from './pvp/invite.ts';
import { loadSeedSig, saveSeedSig, seedStorageKey } from './pvp/seed-store.ts';
import {
  isPvpSoundMuted,
  playCardDealSfx,
  playHitSfx,
  playLoseSfx,
  playPushSfx,
  playStandSfx,
  playWinSfx,
  togglePvpSoundMuted,
} from './pvp/sound.ts';
import { render, sameAddress, type PvpViewModel } from './pvp/view.ts';
import { hasInjectedEthereum, isIosDevice } from './pvp/wallets.ts';

const rootElement = document.querySelector('#app');
if (!rootElement) throw new Error('Missing #app');
const root: Element = rootElement;

const config = loadPvpConfig(import.meta.env);
const readyConfig = pvpConfigReady(config) ? config : null;
const initialInvite = parseDirectInviteParams(window.location.search);
const initialChallenge = initialInvite
  ? null
  : parseQueueChallengeParams(window.location.search);
const defaultTierIdx =
  config.chainId === ANVIL_CHAIN_ID
    ? Math.max(0, (PVP_TIERS_USDC as readonly number[]).indexOf(20))
    : 0;
const requestedTierUsdc = initialInvite?.tierUsdc ?? initialChallenge?.tierUsdc ?? null;
const initialTierIdx =
  requestedTierUsdc !== null && requestedTierUsdc !== undefined
    ? Math.max(0, (PVP_TIERS_USDC as readonly number[]).indexOf(requestedTierUsdc))
    : defaultTierIdx;

const state: PvpViewModel = {
  config,
  ready: readyConfig !== null,
  hasEthereum: hasInjectedEthereum(),
  isIos: isIosDevice(),
  currentUrl: window.location.href,
  account: null,
  sessionWallet: null,
  snapshot: null,
  queue: null,
  direct: null,
  history: null,
  activeMatch: null,
  pinnedMatchId: null,
  selectedTierIndex: initialTierIdx,
  lobbyTab: initialInvite ? 'direct' : 'queue',
  opponentInput: '',
  inviteLookupInput: '',
  inviteParams: initialInvite,
  challengeParams: initialChallenge,
  lookupTicket: null,
  onChainDirectTicket: null,
  inviteLookupError: null,
  pendingTicket: null,
  pendingDirectJoinMatchId: null,
  missingLocalSeedTicketIds: [],
  soundMuted: isPvpSoundMuted(),
  error: null,
  notice: null,
  busy: false,
};

let publicClient: PublicClient | null = null;
let walletClient: WalletClient | null = null;
let generation = 0;
let lastRenderedHtml = '';
let errorSource: 'action' | 'poll' | null = null;
const autoRevealAttempted = new Set<string>();
const dealtSoundPlayed = new Set<number>();
const outcomeSoundPlayed = new Set<number>();

function setActionError(message: string): void {
  state.error = message;
  errorSource = 'action';
}

function setPollError(message: string): void {
  state.error = message;
  errorSource = 'poll';
}

function clearPollError(): void {
  if (errorSource === 'poll') {
    state.error = null;
    errorSource = null;
  }
}

function clearError(): void {
  state.error = null;
  errorSource = null;
}

function paint(force = false): void {
  state.hasEthereum = hasInjectedEthereum();
  state.currentUrl = window.location.href;
  const html = render(state);
  if (!force && html === lastRenderedHtml) return;

  const active = document.activeElement;
  const focusedField =
    active instanceof HTMLInputElement && root.contains(active)
      ? active.dataset.field ?? null
      : null;
  const selStart = active instanceof HTMLInputElement ? active.selectionStart : null;
  const selEnd = active instanceof HTMLInputElement ? active.selectionEnd : null;

  lastRenderedHtml = html;
  root.innerHTML = html;

  if (focusedField) {
    const restored = root.querySelector<HTMLInputElement>(`input[data-field="${focusedField}"]`);
    if (restored) {
      restored.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          restored.setSelectionRange(selStart, selEnd);
        } catch {
          // Ignore selection errors on unsupported input types.
        }
      }
    }
  }
}

root.addEventListener('input', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  if (target.dataset.field === 'opponent') {
    state.opponentInput = target.value;
  } else if (target.dataset.field === 'invite-lookup') {
    state.inviteLookupInput = target.value;
  }
});

root.addEventListener('click', (event) => {
  const button = (event.target as Element | null)?.closest('button');
  if (!(button instanceof HTMLButtonElement) || button.disabled) return;
  const action = button.dataset.action;
  if (!action) return;

  if (action === 'toggle-sound') {
    state.soundMuted = togglePvpSoundMuted();
    paint(true);
    return;
  }

  // Invoke navigator.share synchronously inside user gesture before any await.
  if (action === 'share-invite') {
    const url = button.dataset.inviteUrl ?? '';
    const tierUsdc = Number(button.dataset.tierUsdc ?? '20');
    const ticketId = Number(button.dataset.ticketId ?? '0');
    if (url && ticketId > 0) {
      void shareInviteLink(url, tierUsdc, ticketId).then((outcome) => {
        if (outcome === 'shared') state.notice = `Shared invite #${ticketId}.`;
        else if (outcome === 'copied') state.notice = 'Invite link copied to clipboard.';
        else if (outcome === 'manual') state.notice = 'Copy the invite link shown above.';
        paint();
      });
    }
    return;
  }

  if (action === 'share-queue-invite') {
    const url = button.dataset.inviteUrl ?? '';
    const tierUsdc = Number(button.dataset.tierUsdc ?? '1');
    const rawTicket = Number(button.dataset.ticketId ?? '0');
    const ticketId = Number.isSafeInteger(rawTicket) && rawTicket > 0 ? rawTicket : null;
    if (url) {
      void shareQueueChallenge(url, tierUsdc, ticketId).then((outcome) => {
        if (outcome === 'shared') state.notice = 'Challenge invite shared!';
        else if (outcome === 'copied') state.notice = 'Invite message + link copied to clipboard!';
        else if (outcome === 'manual') state.notice = `Share link: ${url}`;
        paint();
      });
    }
    return;
  }

  if (action === 'copy-invite-msg') {
    const url = button.dataset.inviteUrl ?? '';
    const mode = button.dataset.mode === 'direct' ? 'direct' : 'queue';
    const tierUsdc = Number(button.dataset.tierUsdc ?? '1');
    const rawTicket = Number(button.dataset.ticketId ?? '0');
    const ticketId = Number.isSafeInteger(rawTicket) && rawTicket > 0 ? rawTicket : null;
    if (url) {
      const msg = formatInviteMessage({ mode, inviteUrl: url, tierUsdc, ticketId });
      void copyText(msg).then((ok) => {
        state.notice = ok
          ? 'Invite message + link copied! Paste it into iMessage, Telegram, or Discord.'
          : `Clipboard unavailable. Copy manually: ${msg}`;
        paint();
      });
    }
    return;
  }

  if (action === 'copy-my-wallet') {
    const wallet = button.dataset.wallet ?? state.account ?? '';
    if (wallet) {
      void copyText(wallet).then((ok) => {
        state.notice = ok
          ? `Copied your wallet address (${wallet.slice(0, 6)}…${wallet.slice(-4)}).`
          : `Wallet: ${wallet}`;
        paint();
      });
    }
    return;
  }

  if (action === 'copy-invite' || action === 'copy-dapp-url') {
    const url =
      action === 'copy-invite' ? (button.dataset.inviteUrl ?? '') : window.location.href;
    if (url) {
      void copyText(url).then((ok) => {
        state.notice = ok
          ? 'Link copied to clipboard.'
          : 'Clipboard unavailable. Copy the URL manually.';
        paint();
      });
    }
    return;
  }

  if (state.busy) return;

  if (action === 'tab') {
    const tab = button.dataset.tab;
    if (tab === 'queue' || tab === 'direct') {
      state.lobbyTab = tab;
      clearError();
      paint();
    }
    return;
  }

  if (action === 'select-tier') {
    const idx = Number(button.dataset.tierIndex ?? '0');
    if (Number.isInteger(idx) && idx >= 0 && idx < PVP_TIER_UNITS.length) {
      state.selectedTierIndex = idx;
      paint();
    }
    return;
  }

  if (action === 'dismiss-challenge') {
    state.challengeParams = null;
    paint();
    return;
  }

  if (action === 'dismiss-invite') {
    generation += 1;
    state.inviteParams = null;
    state.lookupTicket = null;
    state.onChainDirectTicket = null;
    state.inviteLookupError = null;
    paint();
    return;
  }

  if (action === 'open-match') {
    const matchId = Number(button.dataset.matchId ?? '0');
    if (matchId > 0) {
      state.pinnedMatchId = matchId;
      clearError();
      void run(() => refreshAll());
    }
    return;
  }

  if (action === 'back-to-lobby') {
    if (
      state.lookupTicket?.matchId !== null &&
      state.lookupTicket?.matchId === state.pinnedMatchId
    ) {
      state.inviteParams = null;
      state.lookupTicket = null;
      state.onChainDirectTicket = null;
      state.inviteLookupError = null;
    }
    state.pinnedMatchId = null;
    state.activeMatch = null;
    state.missingLocalSeedTicketIds = [];
    clearError();
    state.notice = null;
    void run(() => refreshAll());
    return;
  }

  void run(() => handleAction(action, button));
});

async function boot(): Promise<void> {
  paint(true);
  if (!readyConfig) return;
  publicClient = makePvpPublicClient(readyConfig);

  const provider = window.ethereum;
  if (provider) {
    walletClient = makePvpBrowserWallet(readyConfig, provider);
    attachProviderListeners(provider);
    try {
      const accounts = (await provider.request({ method: 'eth_accounts' })) as readonly string[];
      const first = accounts[0];
      if (first && isAddress(first)) {
        state.account = first;
      }
    } catch {
      // Wallet not unlocked yet.
    }
  }

  await refreshAll();

  window.setInterval(() => {
    if (state.busy || document.hidden) return;
    void refreshAll();
  }, 1000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.busy) void refreshAll();
  });
}

function attachProviderListeners(provider: EthereumProvider): void {
  if (typeof provider.on !== 'function') return;
  provider.on('accountsChanged', (accountsUnknown: unknown) => {
    const accounts = Array.isArray(accountsUnknown) ? accountsUnknown : [];
    const next = typeof accounts[0] === 'string' && isAddress(accounts[0]) ? accounts[0] : null;
    if (next && state.account && sameAddress(next, state.account)) return;
    state.account = next;
    state.sessionWallet = null;
    state.snapshot = null;
    state.queue = null;
    state.direct = null;
    state.history = null;
    state.activeMatch = null;
    state.pinnedMatchId = null;
    state.pendingTicket = null;
    state.pendingDirectJoinMatchId = null;
    state.missingLocalSeedTicketIds = [];
    clearError();
    autoRevealAttempted.clear();
    void refreshAll();
  });

  provider.on('chainChanged', () => {
    state.snapshot = null;
    void refreshAll();
  });
}

async function handleAction(action: string, button: HTMLButtonElement): Promise<void> {
  if (!readyConfig) return;

  if (action === 'connect') {
    await connectWallet();
    return;
  }
  if (action === 'login') {
    await signIn();
    return;
  }
  if (action === 'logout') {
    await logoutSession();
    state.sessionWallet = null;
    state.queue = null;
    state.direct = null;
    state.history = null;
    state.activeMatch = null;
    state.pinnedMatchId = null;
    state.pendingTicket = null;
    state.pendingDirectJoinMatchId = null;
    state.missingLocalSeedTicketIds = [];
    autoRevealAttempted.clear();
    state.notice = 'Signed out.';
    return;
  }

  const provider = window.ethereum;
  if (provider) {
    await ensurePvpChain(provider, readyConfig);
  }

  if (action === 'faucet') {
    const ctx = requireChainCtx();
    await mintTestUsdc(ctx, 100_000n * 1_000_000n);
    state.notice = 'Minted 100,000 test USDC.';
    return;
  }

  if (action === 'claim') {
    const ctx = requireChainCtx();
    const claimed = await claimIfPositive(ctx);
    state.notice = claimed > 0n ? 'Claimed USDC payout.' : 'Nothing to claim.';
    return;
  }

  if (action === 'join-queue') {
    const ctx = requireChainCtx();
    const tierUnits = PVP_TIER_UNITS[state.selectedTierIndex]!;
    const res = await joinPublicQueue(ctx, tierUnits);
    state.pendingTicket = { mode: 'queue', ticketId: res.ticketId, tierUnits };
    state.notice = `Joined queue with Ticket #${res.ticketId}.`;
    return;
  }

  if (action === 'create-direct') {
    const ctx = requireChainCtx();
    const opponentRaw = state.opponentInput.trim();
    if (!isAddress(opponentRaw)) {
      throw new Error('Enter a valid 0x friend wallet address.');
    }
    if (sameAddress(opponentRaw, ctx.account)) {
      throw new Error('Friend address must be different from your wallet.');
    }
    const tierUnits = PVP_TIER_UNITS[state.selectedTierIndex]!;
    const res = await createDirectInvite(ctx, tierUnits, opponentRaw);
    state.pendingTicket = {
      mode: 'direct',
      ticketId: res.ticketId,
      tierUnits,
      invitedOpponent: opponentRaw.toLowerCase(),
    };
    const tierUsdc = Math.round(tierUnits / 1_000_000);
    const inviteUrl = buildDirectInviteUrl(window.location.href, {
      ticketId: res.ticketId,
      tierUsdc,
      creator: ctx.account,
    });
    state.notice = `Direct invite #${res.ticketId} created. Share the QR code or link: ${inviteUrl}`;
    return;
  }

  if (action === 'join-direct') {
    const ctx = requireChainCtx();
    const ticketId = Number(button.dataset.ticketId ?? '0');
    const tierUnits = Number(button.dataset.tierUnits ?? '0');
    if (!ticketId || !tierUnits) throw new Error('Missing direct ticket details.');
    const res = await joinDirectInvite(ctx, ticketId, tierUnits);
    state.pendingDirectJoinMatchId = res.matchId;
    state.pinnedMatchId = res.matchId;
    state.inviteParams = null;
    state.lookupTicket = null;
    state.onChainDirectTicket = null;
    state.notice = `Joined direct match #${res.matchId} (Ticket #${res.joinerTicketId}).`;
    return;
  }

  if (action === 'cancel-ticket') {
    const ctx = requireChainCtx();
    const ticketId = Number(button.dataset.ticketId ?? '0');
    if (!ticketId) throw new Error('Missing ticket id.');
    await cancelTicketAndClaim(ctx, ticketId);
    if (state.pendingTicket?.ticketId === ticketId) state.pendingTicket = null;
    state.notice = `Cancelled Ticket #${ticketId} and claimed stake.`;
    return;
  }

  if (action === 'lookup-invite') {
    const ticketId = parseInviteInput(state.inviteLookupInput);
    if (!ticketId) {
      state.inviteLookupError = 'Enter a valid ticket number or ?direct= invite URL.';
      return;
    }
    state.inviteLookupError = null;
    state.inviteParams = { ticketId, tierUsdc: null, creator: null };
    await loadInviteTicket(ticketId, generation);
    return;
  }

  if (action === 'reveal-match') {
    await manualReveal();
    return;
  }

  if (action === 'hit' || action === 'stand') {
    await submitPlayAction(action);
    if (action === 'hit') playHitSfx();
    else playStandSfx();
    return;
  }

  if (action === 'settle') {
    const ctx = requireChainCtx();
    const match = state.activeMatch;
    if (!match || match.status !== 'ready' || !match.sigNewer || !match.sigOlder) {
      throw new Error('Match is not ready to settle.');
    }
    const actions = (match.actions ?? []).map((a) => ({
      seat: a.seat,
      kind: a.kind === 'stand' ? 0 : 1,
      sig: a.signature as Hex,
    }));
    const claimed = await settleMatchAndClaim(
      ctx,
      match.matchId,
      match.sigNewer as Hex,
      match.sigOlder as Hex,
      actions,
    );
    state.notice =
      claimed > 0n
        ? `Match #${match.matchId} settled and payout claimed.`
        : `Match #${match.matchId} settled on-chain.`;
    return;
  }

  if (action === 'refund') {
    const ctx = requireChainCtx();
    const match = state.activeMatch;
    if (!match) throw new Error('No active match.');
    await refundMatchAndClaim(ctx, match.matchId);
    state.notice = `Match #${match.matchId} refunded and claimed.`;
  }
}

async function connectWallet(): Promise<void> {
  if (!readyConfig) return;
  const provider = window.ethereum;
  if (!provider) throw new Error('No browser wallet detected.');
  walletClient = makePvpBrowserWallet(readyConfig, provider);
  const accounts = (await provider.request({
    method: 'eth_requestAccounts',
  })) as readonly string[];
  const first = accounts[0];
  if (!first || !isAddress(first)) {
    throw new Error('Wallet did not return a valid address.');
  }
  await ensurePvpChain(provider, readyConfig);
  state.account = first;
  state.notice = null;
}

async function signIn(): Promise<void> {
  if (!readyConfig || !walletClient || !state.account) {
    throw new Error('Connect your wallet first.');
  }
  if (window.ethereum) {
    await ensurePvpChain(window.ethereum, readyConfig);
  }
  const issuedAt = new Date().toISOString();
  const message = formatPvpSiweMessage({
    domain: window.location.host,
    address: getAddress(state.account),
    uri: window.location.origin,
    chainId: readyConfig.chainId,
    nonce: randomSiweNonce(),
    issuedAt,
  });
  const signature = await walletClient.signMessage({
    account: state.account,
    message,
  });
  const res = await loginSession({
    address: state.account,
    message,
    signature,
    issuedAt,
  });
  state.sessionWallet = res.wallet;
  state.notice = 'Signed in to PvP table.';
}

async function run(work: () => Promise<void>): Promise<void> {
  if (state.busy) return;
  generation += 1;
  state.busy = true;
  clearError();
  paint(true);
  let failed: string | null = null;
  try {
    await work();
  } catch (error) {
    failed = pvpErrorText(error);
  }
  state.busy = false;
  await refreshAll();
  if (failed) {
    setActionError(failed);
    paint(true);
  }
}

async function refreshAll(): Promise<void> {
  if (!readyConfig || !publicClient) return;
  const gen = ++generation;
  const scope: PvpScope = { chainId: readyConfig.chainId, escrow: readyConfig.escrow };
  let pollFailed = false;
  let snapshotError: string | null = null;

  if (state.account) {
    try {
      const snap = await loadChainSnapshot(publicClient, readyConfig, state.account);
      if (gen !== generation) return;
      state.snapshot = snap;
    } catch (error) {
      if (gen !== generation) return;
      // Keep going: the PvP session lives in a server cookie, so an RPC outage
      // must not hide a valid sign-in (that caused an endless Sign In loop).
      snapshotError = pvpErrorText(error);
      pollFailed = true;
    }
  }

  // Always probe public queue if we have an account (cookie may already exist across reloads).
  if (state.account) {
    try {
      const [queueRes, directRes, historyRes] = await Promise.all([
        getQueue(scope),
        getDirect(scope),
        getHistory(scope).catch(() => state.history ?? null),
      ]);
      if (gen !== generation) return;
      if (!sameAddress(queueRes.wallet, state.account)) {
        state.sessionWallet = null;
        state.queue = null;
        state.direct = null;
        state.history = null;
        state.activeMatch = null;
        state.pinnedMatchId = null;
        clearPollError();
        paint();
        return;
      }

      state.sessionWallet = queueRes.wallet;
      state.queue = queueRes;
      state.direct = directRes;
      state.history = historyRes;

      if (
        state.pendingTicket &&
        ((state.pendingTicket.mode === 'queue' && queueRes.openTicket?.ticketId === state.pendingTicket.ticketId) ||
          (state.pendingTicket.mode === 'direct' &&
            directRes.outgoing.some((t) => t.ticketId === state.pendingTicket?.ticketId)))
      ) {
        state.pendingTicket = null;
      }

      const nextPinned = pickActiveMatchId(state.pinnedMatchId, queueRes, directRes);
      state.pinnedMatchId = nextPinned;

      if (nextPinned !== null) {
        try {
          const matchView = await getMatch(scope, nextPinned);
          if (gen !== generation) return;
          state.activeMatch = matchView;
          maybePlayMatchAudio(matchView);
          state.pendingDirectJoinMatchId = null;
          if (state.pendingTicket && (matchView.ticketNewer === state.pendingTicket.ticketId || matchView.ticketOlder === state.pendingTicket.ticketId)) {
            state.pendingTicket = null;
          }
          const revealFailed = await maybeAutoReveal(scope, matchView, gen);
          if (gen !== generation) return;
          if (revealFailed) pollFailed = true;
        } catch (error) {
          if (gen !== generation) return;
          if (error instanceof ApiError && error.status === 404 && state.pendingDirectJoinMatchId === nextPinned) {
            state.activeMatch = null;
          } else if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
            state.pinnedMatchId = null;
            state.activeMatch = null;
            state.missingLocalSeedTicketIds = [];
            throw error;
          } else {
            throw error;
          }
        }
      } else {
        state.activeMatch = null;
        state.missingLocalSeedTicketIds = [];
      }

      if (state.inviteParams && !state.activeMatch) {
        await loadInviteTicket(state.inviteParams.ticketId, gen);
        if (gen !== generation) return;
      }
    } catch (error) {
      if (gen !== generation) return;
      if (error instanceof ApiError && error.status === 401) {
        state.sessionWallet = null;
        state.queue = null;
        state.direct = null;
        state.history = null;
        state.activeMatch = null;
        state.pinnedMatchId = null;
        clearPollError();
      } else {
        pollFailed = true;
        setPollError(pvpErrorText(error));
      }
    }
  } else if (state.inviteParams) {
    try {
      const chainTicket = await readOnChainDirectTicket(
        publicClient,
        readyConfig,
        state.inviteParams.ticketId,
      );
      if (gen !== generation) return;
      state.onChainDirectTicket = chainTicket;
    } catch {
      if (gen !== generation) return;
      // Ignore read errors before wallet connect.
    }
  }

  if (gen !== generation) return;
  if (snapshotError) {
    setPollError(snapshotError);
  } else if (!pollFailed) {
    clearPollError();
  }
  paint();
}

async function loadInviteTicket(ticketId: number, gen: number = generation): Promise<void> {
  if (!readyConfig || !publicClient) return;
  const scope: PvpScope = { chainId: readyConfig.chainId, escrow: readyConfig.escrow };
  try {
    const ticket = await getDirectTicket(scope, ticketId);
    if (gen !== generation) return;
    state.lookupTicket = ticket;
    state.onChainDirectTicket = null;
    state.inviteLookupError = null;
    if (ticket.status === 'paired' && ticket.matchId !== null) {
      state.pinnedMatchId = ticket.matchId;
    }
  } catch (error) {
    if (gen !== generation) return;
    if (error instanceof ApiError && error.status === 403) {
      const chainTicket = await readOnChainDirectTicket(publicClient, readyConfig, ticketId);
      if (gen !== generation) return;
      state.lookupTicket = null;
      state.onChainDirectTicket = chainTicket;
      state.inviteLookupError = 'This direct invite is addressed to a different wallet.';
      return;
    }
    if (error instanceof ApiError && error.status === 404) {
      const chainTicket = await readOnChainDirectTicket(publicClient, readyConfig, ticketId);
      if (gen !== generation) return;
      state.lookupTicket = null;
      state.onChainDirectTicket = chainTicket;
      state.inviteLookupError = chainTicket
        ? null
        : `Direct invite #${ticketId} was not found.`;
      return;
    }
    throw error;
  }
}

async function maybeAutoReveal(scope: PvpScope, match: MatchView, gen: number): Promise<boolean> {
  if (!readyConfig || !state.account || match.status !== 'reveal') {
    state.missingLocalSeedTicketIds = [];
    return false;
  }
  const ownedTickets = ownedUnrevealedTickets(match, state.account);
  const missing: number[] = [];
  let hadError = false;

  for (const ticketId of ownedTickets) {
    const storageKey = seedStorageKey(
      readyConfig.chainId,
      readyConfig.escrow,
      state.account,
      ticketId,
    );
    const seedSig = loadSeedSig(storageKey);
    if (!seedSig) {
      missing.push(ticketId);
      continue;
    }
    const attemptKey = `${readyConfig.chainId}:${readyConfig.escrow.toLowerCase()}:${match.matchId}:${ticketId}`;
    if (autoRevealAttempted.has(attemptKey)) continue;
    autoRevealAttempted.add(attemptKey);

    try {
      const updated = await postReveal(
        scope,
        match.matchId,
        sameAddress(match.walletNewer, match.walletOlder)
          ? { signature: seedSig, ticketId }
          : { signature: seedSig },
      );
      if (gen !== generation) return hadError;
      state.activeMatch = updated;
      match = updated;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        if (gen !== generation) return hadError;
        try {
          const refreshed = await getMatch(scope, match.matchId);
          if (gen !== generation) return hadError;
          state.activeMatch = refreshed;
          match = refreshed;
          if (match.status !== 'reveal') {
            state.missingLocalSeedTicketIds = [];
            return hadError;
          }
        } catch {
          if (gen !== generation) return hadError;
        }
        continue;
      }
      autoRevealAttempted.delete(attemptKey);
      if (gen !== generation) return hadError;
      hadError = true;
      setPollError(pvpErrorText(error));
    }
  }

  if (gen !== generation) return hadError;
  state.missingLocalSeedTicketIds = missing;
  return hadError;
}

async function manualReveal(): Promise<void> {
  if (!readyConfig || !publicClient || !walletClient || !state.account || !state.activeMatch) {
    throw new Error('No active match to reveal.');
  }
  let match = state.activeMatch;
  if (match.status !== 'reveal') return;
  const scope: PvpScope = { chainId: readyConfig.chainId, escrow: readyConfig.escrow };
  const isSelfPlay = sameAddress(match.walletNewer, match.walletOlder);
  const tickets = ownedUnrevealedTickets(match, state.account);
  if (tickets.length === 0) return;

  for (const ticketId of tickets) {
    const storageKey = seedStorageKey(
      readyConfig.chainId,
      readyConfig.escrow,
      state.account,
      ticketId,
    );
    let seedSig = loadSeedSig(storageKey);
    if (!seedSig) {
      const msg = formatRevealMessage(readyConfig.chainId, readyConfig.escrow, ticketId);
      seedSig = await walletClient.signMessage({ account: state.account, message: msg });
      const expectedCommit = await readTicketCommit(publicClient, readyConfig, ticketId);
      if (keccak256(seedSig).toLowerCase() !== expectedCommit.toLowerCase()) {
        throw new Error(
          `Re-signed reveal for Ticket #${ticketId} does not match the on-chain commit. Open the browser that originally joined, or refund after 10 minutes.`,
        );
      }
      saveSeedSig(storageKey, seedSig);
    }
    match = await postReveal(
      scope,
      match.matchId,
      isSelfPlay ? { signature: seedSig, ticketId } : { signature: seedSig },
    );
    state.activeMatch = match;
  }

  state.missingLocalSeedTicketIds = [];
  state.notice = 'Reveal submitted.';
}

async function submitPlayAction(kind: PvpActionKind): Promise<void> {
  if (!readyConfig || !walletClient || !state.account || !state.activeMatch) {
    throw new Error('No active match.');
  }
  const match = state.activeMatch;
  if (match.status !== 'acting' || !match.state) {
    throw new Error('Match is not in acting phase.');
  }
  if (!match.withinRefundWindow) {
    throw new Error('Match refund window has elapsed. Use Refund Match.');
  }

  const isSelfPlay = sameAddress(match.walletNewer, match.walletOlder);
  const actingSeat = isSelfPlay ? match.seatToAct : match.mySeat;
  if (actingSeat === null || actingSeat !== match.seatToAct) {
    throw new Error('Wait for your turn.');
  }

  const computedHash = visibleCardsHash(match.state.visibleCardIds);
  if (computedHash.toLowerCase() !== match.state.visibleCardsHash.toLowerCase()) {
    throw new Error('Server visible cards hash mismatch; refusing to sign action.');
  }

  const structHash = computeActionStructHash({
    chainId: readyConfig.chainId,
    escrowAddress: readyConfig.escrow,
    matchId: String(match.matchId),
    nonce: match.state.nextNonce,
    seat: actingSeat,
    kind,
    visibleCardsHash: computedHash,
  });

  const signature = await walletClient.signMessage({
    account: state.account,
    message: { raw: structHash },
  });

  const scope: PvpScope = { chainId: readyConfig.chainId, escrow: readyConfig.escrow };
  state.activeMatch = await postAction(scope, match.matchId, {
    nonce: match.state.nextNonce,
    kind,
    visibleCommit: computedHash,
    signature,
  });
  state.notice = kind === 'hit' ? 'Hit submitted.' : 'Stood.';
}

function ownedUnrevealedTickets(match: MatchView, account: string): number[] {
  const isSelfPlay = sameAddress(match.walletNewer, match.walletOlder);
  const out: number[] = [];
  if (isSelfPlay) {
    if (!match.newerRevealed) out.push(match.ticketNewer);
    if (!match.olderRevealed) out.push(match.ticketOlder);
    return out;
  }
  if (sameAddress(match.walletNewer, account) && !match.newerRevealed) {
    out.push(match.ticketNewer);
  } else if (sameAddress(match.walletOlder, account) && !match.olderRevealed) {
    out.push(match.ticketOlder);
  }
  return out;
}

function pickActiveMatchId(
  currentPinned: number | null,
  queue: { activeMatch: { matchId: number } | null },
  direct: { activeMatches: { matchId: number }[] },
): number | null {
  if (currentPinned !== null) return currentPinned;
  if (direct.activeMatches.length > 0) return direct.activeMatches[0]!.matchId;
  if (queue.activeMatch) return queue.activeMatch.matchId;
  return null;
}

function requireChainCtx() {
  if (!readyConfig || !publicClient || !walletClient || !state.account || !state.snapshot) {
    throw new Error('Connect and sign in before sending a transaction.');
  }
  if (readyConfig.chainId !== ANVIL_CHAIN_ID && state.snapshot.chainId !== readyConfig.chainId) {
    throw new Error('Switch to the configured network first.');
  }
  return {
    publicClient,
    walletClient,
    config: readyConfig,
    account: state.account,
    snapshot: state.snapshot,
  };
}

function maybePlayMatchAudio(match: MatchView): void {
  if (match.state && !dealtSoundPlayed.has(match.matchId)) {
    dealtSoundPlayed.add(match.matchId);
    playCardDealSfx();
  }
  if (
    (match.status === 'ready' || match.status === 'settled') &&
    match.result &&
    !outcomeSoundPlayed.has(match.matchId)
  ) {
    outcomeSoundPlayed.add(match.matchId);
    if (match.result === 'push') {
      playPushSfx();
    } else if (sameAddress(match.walletNewer, match.walletOlder)) {
      playWinSfx();
    } else {
      const winnerSeat = match.result === 'newer' ? 0 : 1;
      if (winnerSeat === match.mySeat) playWinSfx();
      else playLoseSfx();
    }
  }
}

void boot();
