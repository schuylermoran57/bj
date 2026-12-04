import type { Address } from 'viem';
import { cardLabel } from '../../../src/game/cards.ts';
import {
  PVP_TIERS_USDC,
  PVP_TIER_UNITS,
  type PvpCard,
  type PvpSeat,
  type PvpSeatState,
} from '../../../src/game/pvp.ts';
import type {
  DirectResponse,
  DirectTicketView,
  HistoryResponse,
  MatchView,
  QueueResponse,
} from './api.ts';
import type { OnChainDirectTicket, PvpChainSnapshot } from './chain.ts';
import { ANVIL_CHAIN_ID, pvpChainMeta, type PvpConfig } from './config.ts';
import {
  buildDirectInviteUrl,
  buildQueueChallengeUrl,
  type DirectInviteParams,
  type QueueChallengeParams,
} from './invite.ts';
import { renderQrSvg } from './qr.ts';
import { buildWalletDeepLinks } from './wallets.ts';

export type LobbyTab = 'queue' | 'direct';

export interface PendingTicketNotice {
  mode: 'queue' | 'direct';
  ticketId: number;
  tierUnits: number;
  invitedOpponent?: string;
}

export interface PvpViewModel {
  config: PvpConfig;
  ready: boolean;
  hasEthereum: boolean;
  isIos: boolean;
  currentUrl: string;
  account: Address | null;
  sessionWallet: string | null;
  snapshot: PvpChainSnapshot | null;
  queue: QueueResponse | null;
  direct: DirectResponse | null;
  history?: HistoryResponse | null;
  activeMatch: MatchView | null;
  pinnedMatchId: number | null;
  selectedTierIndex: number;
  lobbyTab: LobbyTab;
  opponentInput: string;
  inviteLookupInput: string;
  inviteParams: DirectInviteParams | null;
  challengeParams?: QueueChallengeParams | null;
  lookupTicket: DirectTicketView | null;
  onChainDirectTicket: OnChainDirectTicket | null;
  inviteLookupError: string | null;
  pendingTicket: PendingTicketNotice | null;
  pendingDirectJoinMatchId: number | null;
  missingLocalSeedTicketIds: number[];
  soundMuted?: boolean;
  error: string | null;
  notice: string | null;
  busy: boolean;
}

export function render(model: PvpViewModel): string {
  if (!model.ready) return renderSetup(model);

  const body = !model.hasEthereum
    ? renderNoWallet(model)
    : !model.account
      ? renderDisconnected(model)
      : !isSessionValid(model)
        ? renderAuthNeeded(model)
        : model.activeMatch
          ? renderMatchView(model, model.activeMatch)
          : renderLobby(model);

  return `<div class="pvp-shell">
    <main class="app pvp-app" data-testid="${model.activeMatch ? 'match-screen' : 'pvp-ready'}">
      ${renderHeader(model)}
      <p class="alert pvp-banner-msg" data-testid="error">${escapeHtml(model.error ?? '')}</p>
      <p class="note pvp-banner-msg" data-testid="notice">${escapeHtml(model.notice ?? '')}</p>
      ${body}
      <footer class="footer pvp-footer">
        <span>Six decks · Dealer stands soft 17 · 0.1% win fee · 0% push fee</span>
      </footer>
    </main>
    ${renderDock(model)}
  </div>`;
}

function renderSetup(model: PvpViewModel): string {
  const problem =
    model.config.problem ??
    'PvP contract addresses are not configured. Deploy Escrow and sync VITE_PVP_* variables into .env.local.';
  return `<main class="app pvp-app" data-testid="setup">
    <header class="top pvp-top">
      <div class="brand">
        <h1>FREE BJ PVP</h1>
        <p>Heads-up USDC Blackjack · Setup required</p>
      </div>
      <div class="stack">
        <p class="fine"><a href="/">Practice table</a></p>
      </div>
    </header>
    <section class="felt pvp-felt">
      <p class="alert" data-testid="error">${escapeHtml(problem)}</p>
      <ol class="setup-steps">
        <li><code>anvil --host 127.0.0.1 --port 8545 --chain-id 31337</code></li>
        <li><code>npm run pvp:deploy</code></li>
        <li><code>npm run pvp:env</code></li>
        <li>Restart Vite/server and open <code>/pvp</code>.</li>
      </ol>
    </section>
  </main>`;
}

function renderHeader(model: PvpViewModel): string {
  const snap = model.snapshot;
  const decimals = snap?.decimals ?? 6;
  const usdcText = snap ? formatUnits(snap.usdcBalance, decimals) : '—';
  const claimText = snap ? formatUnits(snap.claimable, decimals) : '0.00';
  const chainLabel = pvpChainMeta(model.config.chainId).shortLabel;
  const isAnvil = model.config.chainId === ANVIL_CHAIN_ID;
  const authed = isSessionValid(model);
  const soundMuted = Boolean(model.soundMuted);

  return `<header class="top pvp-top">
    <div class="brand">
      <h1>FREE BJ PVP</h1>
      <p>Heads-up USDC Blackjack · ${escapeHtml(chainLabel)}</p>
      <p class="fine pvp-nav-links"><a href="/">Free practice table</a> · <a href="/rps">RPS</a></p>
    </div>
    <div class="stack pvp-stack">
      <div class="pvp-balances">
        <div>
          <span class="pvp-stat-label">USDC Balance</span>
          <strong data-testid="usdc-balance">$${escapeHtml(usdcText)}</strong>
        </div>
        <div>
          <span class="pvp-stat-label">Claimable</span>
          <strong data-testid="claimable-balance">$${escapeHtml(claimText)}</strong>
        </div>
      </div>
      <p class="fine pvp-mono" data-testid="wallet-address">${
        model.account ? escapeHtml(shortAddress(model.account)) : 'Wallet not connected'
      }</p>
      <div class="session-actions pvp-header-actions">
        ${
          model.hasEthereum && !model.account
            ? `<button class="deal" type="button" data-action="connect" data-testid="connect-wallet" ${disabledAttr(model.busy)}>Connect Wallet</button>`
            : ''
        }
        ${
          model.account && !authed
            ? `<button class="deal" type="button" data-action="login" data-testid="login-button" ${disabledAttr(model.busy)}>Sign In</button>`
            : ''
        }
        ${
          model.account && isAnvil
            ? `<button class="ghost" type="button" data-action="faucet" data-testid="faucet" ${disabledAttr(model.busy)}>Mint 100k USDC</button>`
            : ''
        }
        ${
          snap && snap.claimable > 0n
            ? `<button class="deal" type="button" data-action="claim" data-testid="claim-payout" ${disabledAttr(model.busy)}>Claim $${escapeHtml(claimText)}</button>`
            : ''
        }
        ${
          model.account
            ? `<button class="ghost" type="button" data-action="copy-my-wallet" data-wallet="${escapeHtml(model.account)}" data-testid="copy-my-wallet">Copy My 0x…</button>`
            : ''
        }
        ${
          authed
            ? `<button class="ghost" type="button" data-action="logout" data-testid="logout-button" ${disabledAttr(model.busy)}>Sign Out</button>`
            : ''
        }
        <button class="ghost" type="button" data-action="toggle-sound" data-testid="sound-toggle" aria-label="${soundMuted ? 'Unmute sound effects' : 'Mute sound effects'}">${soundMuted ? 'Sound Off' : 'Sound On'}</button>
      </div>
    </div>
  </header>`;
}

function renderNoWallet(model: PvpViewModel): string {
  const links = buildWalletDeepLinks(model.currentUrl);
  const iosNote = model.isIos
    ? 'iPhone Safari does not inject a wallet extension. Open this exact link inside your wallet app browser:'
    : 'No browser wallet detected. Open this page in a wallet app browser or install a browser wallet extension:';

  return `<div class="pvp-single-col">
    ${renderInvitePreviewBanner(model)}
    ${renderQueueChallengeBanner(model)}
    <section class="panel pvp-panel" data-testid="ios-wallet-guide">
      <h2>Open in a Wallet Browser</h2>
      <p class="fine">${escapeHtml(iosNote)}</p>
      <div class="pvp-wallet-links">
        ${links
          .map(
            (link) =>
              `<a class="pvp-wallet-link" href="${escapeHtml(link.href)}" target="_blank" rel="noopener noreferrer" data-testid="wallet-link-${link.id}">${escapeHtml(link.name)}</a>`,
          )
          .join('')}
      </div>
      <div class="pvp-inline-actions">
        <button class="ghost" type="button" data-action="copy-dapp-url" data-testid="copy-dapp-url">Copy Page Link</button>
      </div>
    </section>
  </div>`;
}

function renderDisconnected(model: PvpViewModel): string {
  return `<div class="pvp-single-col">
    ${renderInvitePreviewBanner(model)}
    ${renderQueueChallengeBanner(model)}
    <section class="felt pvp-felt pvp-card-panel">
      <h2>Connect Your Wallet</h2>
      <p>Connect your Ethereum wallet on chain ${model.config.chainId} to join the public queue or play a friend directly.</p>
      <div class="pvp-inline-actions">
        <button class="deal" type="button" data-action="connect" data-testid="connect-primary" ${disabledAttr(model.busy)}>Connect Wallet</button>
      </div>
    </section>
  </div>`;
}

function renderAuthNeeded(model: PvpViewModel): string {
  return `<div class="pvp-single-col">
    ${renderInvitePreviewBanner(model)}
    ${renderQueueChallengeBanner(model)}
    <section class="felt pvp-felt pvp-card-panel">
      <h2>Sign In to PvP Table</h2>
      <p>Sign a one-time login message with <span class="pvp-mono">${escapeHtml(shortAddress(model.account ?? ''))}</span> to read queue state, reveals, and direct invites.</p>
      <div class="pvp-inline-actions">
        <button class="deal" type="button" data-action="login" data-testid="login-primary" ${disabledAttr(model.busy)}>Sign In</button>
      </div>
    </section>
  </div>`;
}

function renderLobby(model: PvpViewModel): string {
  const pausedBanner = model.snapshot?.paused
    ? '<p class="alert" data-testid="paused-banner">Table joins are paused by owner. Existing matches, cancels, settles, refunds, and claims still work.</p>'
    : '';

  const pendingJoinBanner =
    model.pendingDirectJoinMatchId !== null
      ? `<p class="note" data-testid="pending-direct-match">Direct match #${model.pendingDirectJoinMatchId} mined on-chain — waiting for chain worker indexing…</p>`
      : '';

  return `<div class="pvp-lobby">
    ${pausedBanner}
    ${pendingJoinBanner}
    ${renderInvitePreviewBanner(model)}
    ${renderQueueChallengeBanner(model)}
    <div class="pvp-tabs" role="tablist" aria-label="Match mode">
      <button class="pvp-tab" type="button" role="tab" aria-selected="${model.lobbyTab === 'queue'}" data-action="tab" data-tab="queue" data-testid="tab-queue">Public Queue</button>
      <button class="pvp-tab" type="button" role="tab" aria-selected="${model.lobbyTab === 'direct'}" data-action="tab" data-tab="direct" data-testid="tab-direct">Play a Friend</button>
    </div>
    ${model.lobbyTab === 'queue' ? renderQueueTab(model) : renderDirectTab(model)}
    ${renderHistorySection(model)}
  </div>`;
}

function renderHistorySection(model: PvpViewModel): string {
  const history = model.history;
  if (!history || (history.stats.matchesPlayed === 0 && history.matches.length === 0)) {
    return '';
  }
  const { stats, matches } = history;
  const decimals = model.snapshot?.decimals ?? 6;
  const netAbs = BigInt(Math.abs(stats.netUnits));
  const netSign = stats.netUnits > 0 ? '+' : stats.netUnits < 0 ? '-' : '';
  const netCls = stats.netUnits > 0 ? 'pvp-net-pos' : stats.netUnits < 0 ? 'pvp-net-neg' : '';
  const explorer = pvpChainMeta(model.config.chainId).explorerUrl;

  return `<section class="panel pvp-panel pvp-history-panel" data-testid="pvp-history">
    <div class="pvp-history-head">
      <div>
        <h2>Your PvP Record</h2>
        <p class="fine" data-testid="pvp-history-summary">${stats.wins}W · ${stats.losses}L · ${stats.pushes}P${stats.refunds > 0 ? ` · ${stats.refunds} Refunded` : ''}</p>
      </div>
      <strong class="pvp-mono ${netCls}" data-testid="pvp-history-net">${netSign}$${escapeHtml(formatUnits(netAbs, decimals))} USDC</strong>
    </div>
    <div class="pvp-list">
      ${matches
        .slice(0, 10)
        .map((m) => {
          const badge =
            m.outcome === 'win'
              ? 'WIN'
              : m.outcome === 'lose'
                ? 'LOSS'
                : m.outcome === 'push'
                  ? 'PUSH'
                  : m.outcome === 'refunded'
                    ? 'REFUND'
                    : 'SELF';
          const rowNetSign = m.netUnits > 0 ? '+' : m.netUnits < 0 ? '-' : '';
          const rowNetText = `${rowNetSign}$${formatUnits(BigInt(Math.abs(m.netUnits)), decimals)}`;
          const txLink =
            explorer && m.settleTx
              ? ` · <a href="${escapeHtml(explorer)}/tx/${escapeHtml(m.settleTx)}" target="_blank" rel="noopener noreferrer">Tx</a>`
              : '';
          return `<div class="pvp-list-item pvp-history-row" data-testid="history-match-${m.matchId}">
            <div>
              <strong>Match #${m.matchId} · $${formatWholeUsdc(m.tierUnits)} ${m.mode === 'direct' ? 'Direct' : 'Queue'}</strong>
              <p class="fine">vs <span class="pvp-mono">${escapeHtml(shortAddress(m.opponent))}</span>${txLink}</p>
            </div>
            <div class="pvp-history-outcome">
              <span class="pvp-badge pvp-badge-${escapeHtml(m.outcome)}">${badge}</span>
              <span class="pvp-mono fine">${escapeHtml(rowNetText)}</span>
            </div>
          </div>`;
        })
        .join('')}
    </div>
  </section>`;
}

function renderQueueTab(model: PvpViewModel): string {
  const openTicket = model.queue?.openTicket ?? null;
  const pendingQueue =
    !openTicket && model.pendingTicket?.mode === 'queue' ? model.pendingTicket : null;
  const hasQueuedOrActive =
    openTicket !== null ||
    pendingQueue !== null ||
    (model.queue?.activeMatch ?? null) !== null;
  const paused = model.snapshot?.paused ?? false;
  const selectedTierUnits = PVP_TIER_UNITS[model.selectedTierIndex]!;
  const selectedTierUsdc = PVP_TIERS_USDC[model.selectedTierIndex]!;
  const balance = model.snapshot?.usdcBalance ?? 0n;
  const enoughBalance = balance >= BigInt(selectedTierUnits);

  return `<section class="felt pvp-felt pvp-card-panel">
    <div class="pvp-section-head">
      <h2>Public FIFO Queue</h2>
      <p class="fine">Select a fixed USDC tier. Newer ticket acts first (Seat 0).</p>
    </div>
    <div class="pvp-tier-grid" role="group" aria-label="USDC stake tiers">
      ${PVP_TIERS_USDC.map((usdc, idx) => {
        const units = PVP_TIER_UNITS[idx]!;
        const tierInfo = model.queue?.tiers.find((t) => t.tierUnits === units);
        const count = tierInfo?.queuedCount ?? 0;
        const selected = idx === model.selectedTierIndex;
        const placeText =
          tierInfo?.place === 0
            ? 'Next up'
            : tierInfo?.place !== null && tierInfo?.place !== undefined
              ? `${tierInfo.place} ahead`
              : `${count} in line`;
        return `<button class="pvp-tier-btn" type="button" data-action="select-tier" data-tier-index="${idx}" data-testid="tier-${usdc}" aria-pressed="${selected}" ${disabledAttr(model.busy)}>
          <strong>$${usdc.toLocaleString('en-US')}</strong>
          <span>${escapeHtml(placeText)}</span>
        </button>`;
      }).join('')}
    </div>
    ${
      openTicket
        ? (() => {
            const openTierUsdc = Math.round(openTicket.tierUnits / 1_000_000);
            const qInviteUrl = buildQueueChallengeUrl(model.currentUrl, {
              tierUsdc: openTierUsdc,
              creator: model.account,
              ticketId: openTicket.ticketId,
            });
            return `<div class="match-panel pvp-ticket-box" data-testid="open-ticket">
            <h3>Open Queue Ticket #${openTicket.ticketId}</h3>
            <p>Stake: <strong>$${formatWholeUsdc(openTicket.tierUnits)} USDC</strong></p>
            <p class="fine">${escapeHtml(formatQueuePlace(model.queue, openTicket.tierUnits))} — send this invite link to a friend to match immediately:</p>
            <div class="pvp-inline-actions">
              <button class="deal" type="button" data-action="copy-invite-msg" data-mode="queue" data-invite-url="${escapeHtml(qInviteUrl)}" data-tier-usdc="${openTierUsdc}" data-ticket-id="${openTicket.ticketId}" data-testid="copy-queue-invite-msg">Copy Invite Message</button>
              <button class="ghost" type="button" data-action="share-queue-invite" data-invite-url="${escapeHtml(qInviteUrl)}" data-tier-usdc="${openTierUsdc}" data-ticket-id="${openTicket.ticketId}" data-testid="share-queue-invite">Share Invite</button>
              <button class="action danger" type="button" data-action="cancel-ticket" data-ticket-id="${openTicket.ticketId}" data-testid="cancel-ticket" ${disabledAttr(model.busy)}>Cancel &amp; Claim</button>
            </div>
          </div>`;
          })()
        : pendingQueue
          ? (() => {
              const pendTierUsdc = Math.round(pendingQueue.tierUnits / 1_000_000);
              const qInviteUrl = buildQueueChallengeUrl(model.currentUrl, {
                tierUsdc: pendTierUsdc,
                creator: model.account,
                ticketId: pendingQueue.ticketId,
              });
              return `<div class="match-panel pvp-ticket-box" data-testid="pending-ticket">
              <h3>Queue Ticket #${pendingQueue.ticketId} Confirmed</h3>
              <p class="fine">Stake $${formatWholeUsdc(pendingQueue.tierUnits)} USDC locked. Waiting for chain worker indexing… Text a friend to jump in:</p>
              <div class="pvp-inline-actions">
                <button class="deal" type="button" data-action="copy-invite-msg" data-mode="queue" data-invite-url="${escapeHtml(qInviteUrl)}" data-tier-usdc="${pendTierUsdc}" data-ticket-id="${pendingQueue.ticketId}" data-testid="copy-pending-invite-msg">Copy Invite Message</button>
                <button class="ghost" type="button" data-action="share-queue-invite" data-invite-url="${escapeHtml(qInviteUrl)}" data-tier-usdc="${pendTierUsdc}" data-ticket-id="${pendingQueue.ticketId}">Share Invite</button>
              </div>
            </div>`;
            })()
          : (() => {
              const preInviteUrl = buildQueueChallengeUrl(model.currentUrl, {
                tierUsdc: selectedTierUsdc,
                creator: model.account,
              });
              return `<div class="pvp-inline-actions">
              <button class="deal pvp-cta" type="button" data-action="join-queue" data-testid="join-queue" ${disabledAttr(model.busy || paused || hasQueuedOrActive || !enoughBalance)}>
                ${enoughBalance ? `Join $${selectedTierUsdc.toLocaleString('en-US')} Queue` : `Need $${selectedTierUsdc.toLocaleString('en-US')} USDC`}
              </button>
              <button class="ghost" type="button" data-action="copy-invite-msg" data-mode="queue" data-invite-url="${escapeHtml(preInviteUrl)}" data-tier-usdc="${selectedTierUsdc}" data-testid="copy-prequeue-invite">Copy $${selectedTierUsdc.toLocaleString('en-US')} Invite Message</button>
            </div>`;
            })()
    }
  </section>`;
}

function renderDirectTab(model: PvpViewModel): string {
  const selectedTierUnits = PVP_TIER_UNITS[model.selectedTierIndex]!;
  const selectedTierUsdc = PVP_TIERS_USDC[model.selectedTierIndex]!;
  const paused = model.snapshot?.paused ?? false;
  const balance = model.snapshot?.usdcBalance ?? 0n;
  const enoughBalance = balance >= BigInt(selectedTierUnits);
  const outgoing = model.direct?.outgoing ?? [];
  const incoming = model.direct?.incoming ?? [];
  const activeDirect = model.direct?.activeMatches ?? [];
  const pendingDirect =
    model.pendingTicket?.mode === 'direct' &&
    !outgoing.some((t) => t.ticketId === model.pendingTicket?.ticketId)
      ? model.pendingTicket
      : null;

  return `<div class="pvp-direct-stack">
    <section class="felt pvp-felt pvp-card-panel">
      <div class="pvp-section-head">
        <h2>Play a Friend (Direct)</h2>
        <p class="fine">Invite one specific wallet. Direct matches never enter the public queue.</p>
      </div>
      <div class="pvp-tier-grid" role="group" aria-label="Direct stake tiers">
        ${PVP_TIERS_USDC.map((usdc, idx) => {
          const selected = idx === model.selectedTierIndex;
          return `<button class="pvp-tier-btn" type="button" data-action="select-tier" data-tier-index="${idx}" data-testid="direct-tier-${usdc}" aria-pressed="${selected}" ${disabledAttr(model.busy)}>
            <strong>$${usdc.toLocaleString('en-US')}</strong>
            <span>USDC</span>
          </button>`;
        }).join('')}
      </div>
      <label class="pvp-field">
        <span>Friend Wallet Address</span>
        <input class="pvp-input" type="text" data-field="opponent" data-testid="opponent-address" placeholder="0x... friend wallet address" value="${escapeHtml(model.opponentInput)}" autocomplete="off" autocapitalize="none" spellcheck="false" />
      </label>
      <div class="pvp-inline-actions">
        <button class="deal pvp-cta" type="button" data-action="create-direct" data-testid="create-direct" ${disabledAttr(model.busy || paused || !enoughBalance)}>
          ${enoughBalance ? `Create Direct Invite ($${selectedTierUsdc.toLocaleString('en-US')})` : `Need $${selectedTierUsdc.toLocaleString('en-US')} USDC`}
        </button>
      </div>
    </section>

    ${
      activeDirect.length > 0
        ? `<section class="panel pvp-panel" data-testid="active-direct-matches">
            <h2>Active Direct Matches</h2>
            <div class="pvp-list">
              ${activeDirect
                .map(
                  (m) => `<div class="pvp-list-item">
                    <div>
                      <strong>Match #${m.matchId} · $${formatWholeUsdc(m.tierUnits)} USDC</strong>
                      <p class="fine">Status: ${escapeHtml(m.status)}</p>
                    </div>
                    <button class="deal" type="button" data-action="open-match" data-match-id="${m.matchId}" data-testid="open-match-${m.matchId}">Open Match</button>
                  </div>`,
                )
                .join('')}
            </div>
          </section>`
        : ''
    }

    <section class="panel pvp-panel" data-testid="incoming-invites">
      <h2>Incoming Friend Invites</h2>
      ${
        incoming.length === 0
          ? '<p class="fine">No pending invites addressed to your wallet.</p>'
          : `<div class="pvp-list">
              ${incoming.map((t) => renderIncomingCard(t, model)).join('')}
            </div>`
      }
    </section>

    <section class="panel pvp-panel" data-testid="outgoing-invites">
      <h2>Your Outgoing Invites</h2>
      ${
        outgoing.length === 0 && !pendingDirect
          ? '<p class="fine">Create a direct invite above to generate a QR code and AirDrop/Share link.</p>'
          : `<div class="pvp-list">
              ${
                pendingDirect
                  ? renderInviteShareCard(
                      {
                        ticketId: pendingDirect.ticketId,
                        tierUnits: pendingDirect.tierUnits,
                        creatorWallet: model.account ?? '',
                        invitedWallet: pendingDirect.invitedOpponent ?? '',
                        pendingIndexing: true,
                      },
                      model,
                    )
                  : ''
              }
              ${outgoing
                .map((t) =>
                  renderInviteShareCard(
                    {
                      ticketId: t.ticketId,
                      tierUnits: t.tierUnits,
                      creatorWallet: t.creatorWallet,
                      invitedWallet: t.invitedWallet ?? '',
                      pendingIndexing: false,
                    },
                    model,
                  ),
                )
                .join('')}
            </div>`
      }
    </section>

    <section class="panel pvp-panel" data-testid="direct-lookup-card">
      <h2>Join by Invite Link or Ticket #</h2>
      <div class="pvp-lookup-row">
        <input class="pvp-input" type="text" data-field="invite-lookup" data-testid="invite-lookup-input" placeholder="Paste ?direct=... link or ticket #" value="${escapeHtml(model.inviteLookupInput)}" autocomplete="off" autocapitalize="none" spellcheck="false" />
        <button class="ghost" type="button" data-action="lookup-invite" data-testid="lookup-invite" ${disabledAttr(model.busy)}>Load Invite</button>
      </div>
      ${model.inviteLookupError ? `<p class="alert">${escapeHtml(model.inviteLookupError)}</p>` : ''}
    </section>
  </div>`;
}

function renderIncomingCard(ticket: DirectTicketView, model: PvpViewModel): string {
  const paused = model.snapshot?.paused ?? false;
  const enoughBalance = (model.snapshot?.usdcBalance ?? 0n) >= BigInt(ticket.tierUnits);
  return `<div class="pvp-list-item">
    <div>
      <strong>Ticket #${ticket.ticketId} · $${formatWholeUsdc(ticket.tierUnits)} USDC</strong>
      <p class="fine pvp-mono">From ${escapeHtml(shortAddress(ticket.creatorWallet))}</p>
    </div>
    <button class="deal" type="button" data-action="join-direct" data-ticket-id="${ticket.ticketId}" data-tier-units="${ticket.tierUnits}" data-testid="join-direct-${ticket.ticketId}" ${disabledAttr(model.busy || paused || !enoughBalance)}>
      ${enoughBalance ? 'Join Match' : 'Insufficient USDC'}
    </button>
  </div>`;
}

function renderInviteShareCard(
  item: {
    ticketId: number;
    tierUnits: number;
    creatorWallet: string;
    invitedWallet: string;
    pendingIndexing: boolean;
  },
  model: PvpViewModel,
): string {
  const tierUsdc = Math.round(item.tierUnits / 1_000_000);
  const inviteUrl = buildDirectInviteUrl(model.currentUrl, {
    ticketId: item.ticketId,
    tierUsdc,
    creator: item.creatorWallet,
  });
  let qrBlock: string;
  try {
    const qrSvg = renderQrSvg(inviteUrl, {
      label: `Direct match #${item.ticketId} QR code`,
      testId: 'direct-qr-svg',
    });
    qrBlock = `<div class="pvp-qr-frame">${qrSvg}</div>`;
  } catch {
    qrBlock = `<p class="note" data-testid="direct-qr-fallback">QR code unavailable because this invite URL exceeds 271 bytes. Use Share / AirDrop or Copy Link below.</p>`;
  }

  return `<article class="pvp-invite-card" data-testid="direct-invite-card" data-ticket-id="${item.ticketId}">
    <div class="pvp-invite-meta">
      <strong>Ticket #${item.ticketId} · $${tierUsdc.toLocaleString('en-US')} USDC</strong>
      <p class="fine pvp-mono">Invited friend: ${escapeHtml(item.invitedWallet ? shortAddress(item.invitedWallet) : '—')}</p>
      ${
        item.pendingIndexing
          ? '<p class="fine">Mined on-chain. Indexing into API…</p>'
          : '<p class="fine">Waiting for friend to scan QR or open AirDrop link…</p>'
      }
    </div>
    ${qrBlock}
    <input class="pvp-input pvp-mono" type="text" readonly value="${escapeHtml(inviteUrl)}" aria-label="Direct invite URL" data-testid="direct-invite-url" />
    <div class="pvp-inline-actions">
      <button class="deal" type="button" data-action="share-invite" data-invite-url="${escapeHtml(inviteUrl)}" data-tier-usdc="${tierUsdc}" data-ticket-id="${item.ticketId}" data-testid="share-invite">Share / AirDrop</button>
      <button class="ghost" type="button" data-action="copy-invite-msg" data-mode="direct" data-invite-url="${escapeHtml(inviteUrl)}" data-tier-usdc="${tierUsdc}" data-ticket-id="${item.ticketId}" data-testid="copy-direct-invite-msg">Copy Message + Link</button>
      <button class="ghost" type="button" data-action="copy-invite" data-invite-url="${escapeHtml(inviteUrl)}" data-testid="copy-invite">Copy Link</button>
      <button class="action danger" type="button" data-action="cancel-ticket" data-ticket-id="${item.ticketId}" data-testid="cancel-direct-${item.ticketId}" ${disabledAttr(model.busy)}>Cancel &amp; Claim</button>
    </div>
  </article>`;
}

function renderQueueChallengeBanner(model: PvpViewModel): string {
  const ch = model.challengeParams ?? null;
  if (!ch) return '';
  const tierUnits = ch.tierUsdc * 1_000_000;
  const tierInfo = model.queue?.tiers.find((t) => t.tierUnits === tierUnits);
  const queuedNow = tierInfo?.queuedCount ?? 0;
  const isCreatorSelf = Boolean(model.account && ch.creator && sameAddress(model.account, ch.creator));

  return `<section class="panel pvp-panel pvp-invite-preview" data-testid="queue-challenge-banner">
    <div class="pvp-section-head">
      <h2>Friend Challenge${ch.ticketId ? ` · Ticket #${ch.ticketId}` : ''}</h2>
      <span class="pvp-badge">$${ch.tierUsdc.toLocaleString('en-US')} USDC</span>
    </div>
    ${ch.creator ? `<p class="fine pvp-mono">Challenger: ${escapeHtml(shortAddress(ch.creator))}</p>` : ''}
    ${
      isCreatorSelf
        ? '<p class="fine">This is your own challenge link — send it to a friend (or open it in a second wallet) to match at this stake tier.</p>'
        : queuedNow > 0
          ? `<p class="fine"><strong>${queuedNow} player${queuedNow === 1 ? '' : 's'} waiting in the $${ch.tierUsdc.toLocaleString('en-US')} queue right now!</strong> Connect your wallet and click <strong>Join $${ch.tierUsdc.toLocaleString('en-US')} Queue</strong> below to start the hand.</p>`
          : `<p class="fine">Stake tier pre-selected to <strong>$${ch.tierUsdc.toLocaleString('en-US')} USDC</strong>. Connect your wallet and click <strong>Join $${ch.tierUsdc.toLocaleString('en-US')} Queue</strong> to play.</p>`
    }
    <div class="pvp-inline-actions">
      <button class="ghost" type="button" data-action="dismiss-challenge" data-testid="dismiss-challenge">Dismiss</button>
    </div>
  </section>`;
}

function renderInvitePreviewBanner(model: PvpViewModel): string {
  const directId = model.lookupTicket?.ticketId ?? model.onChainDirectTicket?.ticketId ?? model.inviteParams?.ticketId ?? null;
  if (directId === null) return '';

  const apiTicket = model.lookupTicket?.ticketId === directId ? model.lookupTicket : null;
  const chainTicket = model.onChainDirectTicket?.ticketId === directId ? model.onChainDirectTicket : null;

  const tierUnits = apiTicket?.tierUnits ?? chainTicket?.tierUnits ?? (model.inviteParams?.tierUsdc ? model.inviteParams.tierUsdc * 1_000_000 : null);
  const tierLabel = tierUnits ? `$${formatWholeUsdc(tierUnits)} USDC` : 'Direct Stake';
  const creator = apiTicket?.creatorWallet ?? chainTicket?.wallet ?? model.inviteParams?.creator ?? null;
  const invited = apiTicket?.invitedWallet ?? chainTicket?.invitedOpponent ?? null;
  const status = apiTicket
    ? apiTicket.status
    : chainTicket
      ? chainStatusLabel(chainTicket.status)
      : 'pending';
  const matchId = apiTicket?.matchId ?? (chainTicket && chainTicket.matchId > 0 ? chainTicket.matchId : null);

  const wrongWallet =
    Boolean(model.account && invited && !sameAddress(model.account, invited));
  const canJoin =
    Boolean(
      model.account &&
        isSessionValid(model) &&
        status === 'queued' &&
        !wrongWallet &&
        tierUnits !== null &&
        !(model.snapshot?.paused ?? false) &&
        (model.snapshot?.usdcBalance ?? 0n) >= BigInt(tierUnits),
    );

  return `<section class="panel pvp-panel pvp-invite-preview" data-testid="direct-invite-preview">
    <div class="pvp-section-head">
      <h2>Direct Invite #${directId}</h2>
      <span class="pvp-badge">${escapeHtml(tierLabel)}</span>
    </div>
    ${creator ? `<p class="fine pvp-mono">Creator: ${escapeHtml(shortAddress(creator))}</p>` : ''}
    ${invited ? `<p class="fine pvp-mono">Invited wallet: ${escapeHtml(shortAddress(invited))}</p>` : ''}
    <p class="fine">Status: <strong>${escapeHtml(status)}</strong></p>
    ${model.inviteLookupError ? `<p class="alert">${escapeHtml(model.inviteLookupError)}</p>` : ''}
    ${
      wrongWallet
        ? `<p class="alert">Connected wallet (${escapeHtml(shortAddress(model.account ?? ''))}) is not the invited wallet (${escapeHtml(shortAddress(invited ?? ''))}). Switch accounts in your wallet to join.</p>`
        : ''
    }
    ${
      matchId !== null && status === 'paired' && !wrongWallet
        ? `<div class="pvp-inline-actions">
            <button class="deal" type="button" data-action="open-match" data-match-id="${matchId}" data-testid="open-invited-match">Open Match #${matchId}</button>
          </div>`
        : status === 'queued' && model.account && isSessionValid(model) && !wrongWallet && tierUnits !== null
          ? `<div class="pvp-inline-actions">
              <button class="deal pvp-cta" type="button" data-action="join-direct" data-ticket-id="${directId}" data-tier-units="${tierUnits}" data-testid="join-direct" ${disabledAttr(model.busy || !canJoin)}>
                ${(model.snapshot?.usdcBalance ?? 0n) >= BigInt(tierUnits) ? `Join Direct Match #${directId}` : `Need $${formatWholeUsdc(tierUnits)} USDC`}
              </button>
              <button class="ghost" type="button" data-action="dismiss-invite">Dismiss</button>
            </div>`
          : `<div class="pvp-inline-actions">
              <button class="ghost" type="button" data-action="dismiss-invite">Dismiss</button>
            </div>`
    }
  </section>`;
}

function renderMatchView(model: PvpViewModel, match: MatchView): string {
  const isSelfPlay = sameAddress(match.walletNewer, match.walletOlder);
  const decimals = model.snapshot?.decimals ?? 6;
  const tierUnits = BigInt(match.tierUnits);
  const pot = tierUnits * 2n;
  const isPush = match.result === 'push';
  const fee = isPush ? 0n : BigInt(match.feeUnits ?? Number(pot / 1000n));
  const winnerPayout = pot - fee;

  const refundTimeMs = Date.parse(match.refundAfter);
  const nowMs = model.snapshot ? Number(model.snapshot.blockTime) * 1000 : Date.now();
  const secsLeft = Number.isFinite(refundTimeMs) ? Math.max(0, Math.ceil((refundTimeMs - nowMs) / 1000)) : 0;
  const refundClockText =
    match.status === 'settled' || match.status === 'refunded'
      ? ''
      : match.withinRefundWindow && secsLeft > 0
        ? `Refund available in ${Math.floor(secsLeft / 60)}m ${String(secsLeft % 60).padStart(2, '0')}s`
        : 'Refund window reached';

  const seat0Label = isSelfPlay
    ? 'Seat 0 (You · Newer)'
    : match.mySeat === 0
      ? 'Seat 0 (You)'
      : 'Seat 0 (Opponent)';
  const seat1Label = isSelfPlay
    ? 'Seat 1 (You · Older)'
    : match.mySeat === 1
      ? 'Seat 1 (You)'
      : 'Seat 1 (Opponent)';

  const myRevealed = isSelfPlay
    ? match.newerRevealed && match.olderRevealed
    : match.mySeat === 0
      ? match.newerRevealed
      : match.olderRevealed;
  const missingSeedTickets = model.missingLocalSeedTicketIds;

  const state = match.state;
  const isMyTurn =
    match.status === 'acting' &&
    match.seatToAct !== null &&
    (isSelfPlay || match.seatToAct === match.mySeat) &&
    match.withinRefundWindow;
  const activeSeatState =
    state && match.seatToAct !== null ? (match.seatToAct === 0 ? state.seat0 : state.seat1) : null;
  const canHit = Boolean(isMyTurn && activeSeatState && activeSeatState.total < 21);

  return `<section class="felt pvp-felt pvp-match-felt" data-testid="match-view">
    <div class="pvp-match-bar">
      <div>
        <h2>Match #${match.matchId} · ${match.mode === 'direct' ? 'Direct' : 'Queue'} · $${formatWholeUsdc(match.tierUnits)}</h2>
        <p class="fine" data-testid="refund-clock">${escapeHtml(refundClockText)}</p>
      </div>
      <span class="pvp-status-pill" data-testid="match-status">${escapeHtml(match.status)}</span>
    </div>

    ${
      state
        ? `<div class="spot pvp-dealer-spot" data-testid="dealer-spot">
            <h2>Dealer ${
              state.done && state.dealerTotal !== null
                ? `(${state.dealerTotal}${state.dealerSoft ? ' soft' : ''}${state.dealerNatural ? ' · Blackjack' : ''})`
                : '(Hole hidden)'
            }</h2>
            <div class="cards" data-testid="dealer-cards">
              ${
                state.done
                  ? state.dealerCards.map((c) => renderCard(c)).join('')
                  : `${renderCard(state.dealerUp)}<div class="card back" aria-label="Hidden hole card" data-testid="dealer-hole-hidden"></div>`
              }
            </div>
          </div>
          <div class="hands pvp-seats">
            ${renderSeatHand(0, seat0Label, state.seat0, match.seatToAct === 0 && match.status === 'acting')}
            ${renderSeatHand(1, seat1Label, state.seat1, match.seatToAct === 1 && match.status === 'acting')}
          </div>`
        : `<div class="match-panel" data-testid="reveal-panel">
            <h3>Reveal Seeds to Deal</h3>
            <p class="fine">Seat 0 (${escapeHtml(shortAddress(match.walletNewer))}): ${match.newerRevealed ? 'Revealed' : 'Waiting'}</p>
            <p class="fine">Seat 1 (${escapeHtml(shortAddress(match.walletOlder))}): ${match.olderRevealed ? 'Revealed' : 'Waiting'}</p>
          </div>`
    }

    ${
      match.status === 'reveal' && !myRevealed
        ? `<div class="match-panel">
            ${
              missingSeedTickets.length > 0
                ? `<p class="alert">Seed signature for ticket #${missingSeedTickets.join(', #')} was not found in localStorage. Tap Re-sign &amp; Reveal to regenerate it with your wallet.</p>`
                : '<p class="fine">Posting your reveal signature to deal the cards…</p>'
            }
            <div class="pvp-inline-actions">
              <button class="deal" type="button" data-action="reveal-match" data-testid="${missingSeedTickets.length > 0 ? 'resign-reveal' : 'reveal-hand'}" ${disabledAttr(model.busy)}>
                ${missingSeedTickets.length > 0 ? 'Re-sign &amp; Reveal' : 'Reveal Hand'}
              </button>
            </div>
          </div>`
        : ''
    }

    ${
      match.status === 'acting'
        ? `<div class="match-panel">
            <p data-testid="turn-banner">${
              isMyTurn
                ? isSelfPlay
                  ? `Acting for Seat ${match.seatToAct}: choose Hit or Stand.`
                  : 'Your turn: choose Hit or Stand.'
                : `Waiting for Seat ${match.seatToAct ?? '?'} to act…`
            }</p>
            <div class="pvp-inline-actions">
              <button class="deal" type="button" data-action="hit" data-testid="inline-hit" ${disabledAttr(model.busy || !canHit)}>Hit</button>
              <button class="action secondary" type="button" data-action="stand" data-testid="inline-stand" ${disabledAttr(model.busy || !isMyTurn)}>Stand</button>
            </div>
          </div>`
        : ''
    }

    ${
      match.status === 'ready' || match.status === 'settled' || match.status === 'refunded'
        ? `<div class="match-panel pvp-outcome-panel" data-testid="outcome-panel">
            <h3 data-testid="match-outcome">${escapeHtml(outcomeHeadline(match, isSelfPlay))}</h3>
            ${
              match.status === 'refunded'
                ? `<p class="fine" data-testid="fee-breakdown">Match refunded — Fee: $0.00. Each seat receives $${escapeHtml(formatUnits(tierUnits, decimals))}.</p>`
                : isPush
                  ? `<p class="fine" data-testid="fee-breakdown">Push — Fee: $0.00 (0% on push). Each seat receives $${escapeHtml(formatUnits(tierUnits, decimals))}.</p>`
                  : `<p class="fine" data-testid="fee-breakdown">0.1% fee: $${escapeHtml(formatUnits(fee, decimals))} · Winner payout: $${escapeHtml(formatUnits(winnerPayout, decimals))}.</p>`
            }
            <div class="pvp-inline-actions">
              ${
                match.status === 'ready'
                  ? `<button class="deal pvp-cta" type="button" data-action="settle" data-testid="settle-match" ${disabledAttr(model.busy)}>Settle &amp; Claim</button>`
                  : ''
              }
              ${
                (match.status === 'settled' || match.status === 'refunded') &&
                (model.snapshot?.claimable ?? 0n) > 0n
                  ? `<button class="deal" type="button" data-action="claim" data-testid="claim-settled" ${disabledAttr(model.busy)}>Claim $${escapeHtml(formatUnits(model.snapshot?.claimable ?? 0n, decimals))}</button>`
                  : ''
              }
              ${
                match.status === 'settled' || match.status === 'refunded'
                  ? `<button class="ghost" type="button" data-action="back-to-lobby" data-testid="back-to-lobby" ${disabledAttr(model.busy)}>Back to Lobby</button>`
                  : ''
              }
            </div>
          </div>`
        : ''
    }

    ${
      (match.status === 'reveal' || match.status === 'acting') && !match.withinRefundWindow
        ? `<div class="pvp-inline-actions">
            <button class="action danger" type="button" data-action="refund" data-testid="refund-match" ${disabledAttr(model.busy)}>Refund Match (Timeout)</button>
          </div>`
        : ''
    }
  </section>`;
}

function renderSeatHand(
  seat: PvpSeat,
  label: string,
  hand: PvpSeatState,
  active: boolean,
): string {
  const rankClass =
    hand.rank === 'blackjack' || hand.rank === 'win'
      ? ' win'
      : hand.rank === 'lose' || hand.busted
        ? ' lose'
        : '';
  const activeClass = active ? ' active' : '';
  const statusNote = hand.rank
    ? hand.rank.toUpperCase()
    : hand.busted
      ? 'BUST'
      : hand.natural
        ? 'NATURAL 21'
        : hand.stood
          ? 'STOOD'
          : '';

  return `<div class="hand${activeClass}${rankClass}" data-testid="seat-${seat}">
    <header>
      <span>${escapeHtml(label)}</span>
      <strong>${hand.total}${hand.soft ? ' soft' : ''}${statusNote ? ` · ${statusNote}` : ''}</strong>
    </header>
    <div class="hand-cards">
      ${hand.cards.map((c) => renderCard(c)).join('')}
    </div>
  </div>`;
}

function renderCard(card: PvpCard): string {
  const red = card.suit === 'H' || card.suit === 'D' ? ' red' : '';
  const label = cardLabel(card);
  const glyph = label.slice(card.rank.length);
  return `<div class="card${red}" aria-label="${escapeHtml(label)}">
    <span class="corner">${escapeHtml(card.rank)}<b>${escapeHtml(glyph)}</b></span>
    <span class="pip">${escapeHtml(glyph)}</span>
    <span class="corner flip">${escapeHtml(card.rank)}<b>${escapeHtml(glyph)}</b></span>
  </div>`;
}

function renderDock(model: PvpViewModel): string {
  if (!model.ready || !model.hasEthereum) return '';

  let buttons = '';
  if (!model.account) {
    buttons = `<button class="deal pvp-dock-btn" type="button" data-action="connect" data-testid="dock-connect" ${disabledAttr(model.busy)}>Connect Wallet</button>`;
  } else if (!isSessionValid(model)) {
    buttons = `<button class="deal pvp-dock-btn" type="button" data-action="login" data-testid="dock-login" ${disabledAttr(model.busy)}>Sign In</button>`;
  } else if (model.activeMatch) {
    const match = model.activeMatch;
    const isSelfPlay = sameAddress(match.walletNewer, match.walletOlder);
    const isMyTurn =
      match.status === 'acting' &&
      match.seatToAct !== null &&
      (isSelfPlay || match.seatToAct === match.mySeat) &&
      match.withinRefundWindow;
    const activeSeat =
      match.state && match.seatToAct !== null
        ? match.seatToAct === 0
          ? match.state.seat0
          : match.state.seat1
        : null;
    const canHit = Boolean(isMyTurn && activeSeat && activeSeat.total < 21);
    const myRevealed = isSelfPlay
      ? match.newerRevealed && match.olderRevealed
      : match.mySeat === 0
        ? match.newerRevealed
        : match.olderRevealed;

    if (match.status === 'acting' && isMyTurn) {
      buttons = `<button class="deal pvp-dock-btn" type="button" data-action="hit" data-testid="pvp-hit" ${disabledAttr(model.busy || !canHit)}>Hit</button>
        <button class="action secondary pvp-dock-btn" type="button" data-action="stand" data-testid="pvp-stand" ${disabledAttr(model.busy)}>Stand</button>`;
    } else if (match.status === 'reveal' && !myRevealed) {
      const label =
        model.missingLocalSeedTicketIds.length > 0 ? 'Re-sign & Reveal' : 'Reveal Hand';
      buttons = `<button class="deal pvp-dock-btn" type="button" data-action="reveal-match" data-testid="dock-reveal" ${disabledAttr(model.busy)}>${label}</button>`;
    } else if (match.status === 'ready') {
      buttons = `<button class="deal pvp-dock-btn" type="button" data-action="settle" data-testid="dock-settle" ${disabledAttr(model.busy)}>Settle &amp; Claim</button>`;
    } else if ((match.status === 'reveal' || match.status === 'acting') && !match.withinRefundWindow) {
      buttons = `<button class="action danger pvp-dock-btn" type="button" data-action="refund" data-testid="dock-refund" ${disabledAttr(model.busy)}>Refund Match</button>`;
    } else if ((match.status === 'settled' || match.status === 'refunded') && (model.snapshot?.claimable ?? 0n) > 0n) {
      const claimText = formatUnits(model.snapshot?.claimable ?? 0n, model.snapshot?.decimals ?? 6);
      buttons = `<button class="deal pvp-dock-btn" type="button" data-action="claim" data-testid="dock-claim" ${disabledAttr(model.busy)}>Claim $${escapeHtml(claimText)}</button>
        <button class="ghost pvp-dock-btn" type="button" data-action="back-to-lobby" data-testid="dock-back" ${disabledAttr(model.busy)}>Lobby</button>`;
    } else if (match.status === 'settled' || match.status === 'refunded') {
      buttons = `<button class="deal pvp-dock-btn" type="button" data-action="back-to-lobby" data-testid="dock-back" ${disabledAttr(model.busy)}>Back to Lobby</button>`;
    } else {
      buttons = `<button class="ghost pvp-dock-btn" type="button" disabled>Waiting for opponent…</button>`;
    }
  } else {
    const selectedTierUsdc = PVP_TIERS_USDC[model.selectedTierIndex]!;
    const selectedTierUnits = PVP_TIER_UNITS[model.selectedTierIndex]!;
    const paused = model.snapshot?.paused ?? false;
    const enoughBalance = (model.snapshot?.usdcBalance ?? 0n) >= BigInt(selectedTierUnits);
    const inviteTicket = model.lookupTicket ?? model.onChainDirectTicket;
    const inviteTicketId = inviteTicket?.ticketId ?? null;
    const inviteStatus = model.lookupTicket
      ? model.lookupTicket.status
      : model.onChainDirectTicket
        ? chainStatusLabel(model.onChainDirectTicket.status)
        : null;
    const inviteInvited = model.lookupTicket?.invitedWallet ?? model.onChainDirectTicket?.invitedOpponent ?? null;
    const inviteTierUnits = model.lookupTicket?.tierUnits ?? model.onChainDirectTicket?.tierUnits ?? null;

    if (
      inviteTicketId !== null &&
      inviteStatus === 'queued' &&
      inviteTierUnits !== null &&
      (!inviteInvited || sameAddress(inviteInvited, model.account))
    ) {
      const canJoin = !paused && (model.snapshot?.usdcBalance ?? 0n) >= BigInt(inviteTierUnits);
      buttons = `<button class="deal pvp-dock-btn" type="button" data-action="join-direct" data-ticket-id="${inviteTicketId}" data-tier-units="${inviteTierUnits}" data-testid="dock-join-direct" ${disabledAttr(model.busy || !canJoin)}>Join Direct #${inviteTicketId}</button>`;
    } else if (model.queue?.openTicket) {
      buttons = `<button class="action danger pvp-dock-btn" type="button" data-action="cancel-ticket" data-ticket-id="${model.queue.openTicket.ticketId}" data-testid="dock-cancel-ticket" ${disabledAttr(model.busy)}>Cancel Ticket #${model.queue.openTicket.ticketId}</button>`;
    } else if (model.lobbyTab === 'queue') {
      const hasActive = model.queue?.activeMatch !== null || model.pendingTicket?.mode === 'queue';
      buttons = `<button class="deal pvp-dock-btn" type="button" data-action="join-queue" data-testid="dock-join-queue" ${disabledAttr(model.busy || paused || hasActive || !enoughBalance)}>Join $${selectedTierUsdc.toLocaleString('en-US')} Queue</button>`;
    } else {
      buttons = `<button class="deal pvp-dock-btn" type="button" data-action="create-direct" data-testid="dock-create-direct" ${disabledAttr(model.busy || paused || !enoughBalance)}>Create $${selectedTierUsdc.toLocaleString('en-US')} Invite</button>`;
    }
  }

  return `<div class="pvp-dock" data-testid="pvp-dock">
    <div class="pvp-dock-inner">
      ${buttons}
    </div>
  </div>`;
}

function outcomeHeadline(match: MatchView, isSelfPlay: boolean): string {
  if (match.status === 'refunded') return 'Match Refunded';
  if (match.result === 'push') return 'Push — Both Stakes Returned';
  if (isSelfPlay) {
    return match.result === 'newer' ? 'Seat 0 Wins' : 'Seat 1 Wins';
  }
  const winnerSeat = match.result === 'newer' ? 0 : 1;
  return winnerSeat === match.mySeat ? 'You Win!' : 'You Lose';
}

function formatQueuePlace(queue: QueueResponse | null, tierUnits: number): string {
  const tier = queue?.tiers.find((t) => t.tierUnits === tierUnits);
  if (!tier || tier.place === null) return 'Waiting for match…';
  if (tier.place === 0) return 'Place in line: #1 (Next up to pair)';
  return `Place in line: #${tier.place + 1} (${tier.place} ahead)`;
}

function chainStatusLabel(status: number): string {
  if (status === 1) return 'queued';
  if (status === 2) return 'paired';
  if (status === 3) return 'closed';
  return 'unknown';
}

function isSessionValid(model: PvpViewModel): boolean {
  return Boolean(
    model.account &&
      model.sessionWallet &&
      sameAddress(model.account, model.sessionWallet),
  );
}

export function formatUnits(amount: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = amount / base;
  const frac = amount % base;
  const digits = frac.toString().padStart(decimals, '0').slice(0, 2).padEnd(2, '0');
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${grouped}.${digits}`;
}

function formatWholeUsdc(tierUnits: number): string {
  return Math.round(tierUnits / 1_000_000).toLocaleString('en-US');
}

export function shortAddress(address: string): string {
  if (address.length < 10) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function disabledAttr(off: boolean): string {
  return off ? 'disabled' : '';
}
