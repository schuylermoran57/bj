import type { PvpActionKind, PvpPublicState, PvpResult, PvpSeat } from '../../../src/game/pvp.ts';

export type PvpMatchStatus = 'reveal' | 'acting' | 'ready' | 'settled' | 'refunded';

export interface PvpScope {
  chainId: number;
  escrow: string;
}

export interface QueueTierView {
  tierUnits: number;
  queuedCount: number;
  place: number | null;
}

export interface QueueTicketView {
  ticketId: number;
  chainId: number;
  contract: string;
  wallet: string;
  mode: 'queue' | 'direct';
  tierUnits: number;
  queueIndex: number;
  status: 'queued' | 'paired' | 'closed';
  matchId: number | null;
  queuedAt: string;
}

export interface DirectTicketView {
  ticketId: number;
  chainId: number;
  contract: string;
  tierUnits: number;
  creatorWallet: string;
  invitedWallet: string | null;
  status: 'queued' | 'paired' | 'closed';
  matchId: number | null;
  queuedAt: string;
}

export interface MatchSummary {
  matchId: number;
  chainId: number;
  contract: string;
  mode: 'queue' | 'direct';
  tierUnits: number;
  status: PvpMatchStatus;
  seatToAct: PvpSeat | null;
  walletNewer: string;
  walletOlder: string;
  ticketNewer: number;
  ticketOlder: number;
  refundAfter: string;
  createdAt: string;
}

export interface QueueResponse {
  wallet: string;
  tiers: QueueTierView[];
  openTicket: QueueTicketView | null;
  activeMatch: MatchSummary | null;
}

export interface DirectResponse {
  wallet: string;
  incoming: DirectTicketView[];
  outgoing: DirectTicketView[];
  activeMatches: MatchSummary[];
}

export interface HistoryStats {
  matchesPlayed: number;
  wins: number;
  losses: number;
  pushes: number;
  refunds: number;
  netUnits: number;
}

export interface HistoryMatchItem {
  matchId: number;
  chainId: number;
  contract: string;
  mode: 'queue' | 'direct';
  tierUnits: number;
  status: PvpMatchStatus;
  mySeat: PvpSeat;
  opponent: string;
  outcome: 'win' | 'lose' | 'push' | 'refunded' | 'self';
  netUnits: number;
  feeUnits: number | null;
  settleTx: string | null;
  createdAt: string;
}

export interface HistoryResponse {
  wallet: string;
  stats: HistoryStats;
  matches: HistoryMatchItem[];
}

export interface MatchActionRecord {
  nonce: number;
  wallet: string;
  seat: PvpSeat;
  kind: PvpActionKind;
  visibleCommit: string;
  signature: string;
}

export interface MatchView {
  matchId: number;
  chainId: number;
  contract: string;
  mode: 'queue' | 'direct';
  tierUnits: number;
  status: PvpMatchStatus;
  mySeat: PvpSeat;
  seatToAct: PvpSeat | null;
  walletNewer: string;
  walletOlder: string;
  ticketNewer: number;
  ticketOlder: number;
  refundAfter: string;
  withinRefundWindow: boolean;
  result: PvpResult | null;
  feeUnits: number | null;
  payoutNewer: number | null;
  payoutOlder: number | null;
  settleTx: string | null;
  createdAt: string;
  newerRevealed: boolean;
  olderRevealed: boolean;
  sigNewer?: string | null;
  sigOlder?: string | null;
  actions?: MatchActionRecord[];
  state: PvpPublicState | null;
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function scopeQuery(scope: PvpScope): string {
  const sp = new URLSearchParams({
    chainId: String(scope.chainId),
    contract: scope.escrow.toLowerCase(),
  });
  return sp.toString();
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const message =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string'
        ? parsed.error
        : `Request failed (${response.status})`;
    throw new ApiError(response.status, message);
  }
  return parsed as T;
}

export async function loginSession(payload: {
  address: string;
  message: string;
  signature: string;
  issuedAt: string;
}): Promise<{ wallet: string }> {
  return requestJson<{ wallet: string }>('/api/pvp/session', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function logoutSession(): Promise<void> {
  await requestJson<{ ok: boolean }>('/api/pvp/logout', { method: 'POST' });
}

export async function getQueue(scope: PvpScope): Promise<QueueResponse> {
  return requestJson<QueueResponse>(`/api/pvp/queue?${scopeQuery(scope)}`);
}

export async function getDirect(scope: PvpScope): Promise<DirectResponse> {
  return requestJson<DirectResponse>(`/api/pvp/direct?${scopeQuery(scope)}`);
}

export async function getHistory(scope: PvpScope, limit = 15): Promise<HistoryResponse> {
  return requestJson<HistoryResponse>(`/api/pvp/history?${scopeQuery(scope)}&limit=${limit}`);
}

export async function getDirectTicket(scope: PvpScope, ticketId: number): Promise<DirectTicketView> {
  return requestJson<DirectTicketView>(`/api/pvp/direct/${ticketId}?${scopeQuery(scope)}`);
}

export async function getMatch(scope: PvpScope, matchId: number): Promise<MatchView> {
  return requestJson<MatchView>(`/api/pvp/match/${matchId}?${scopeQuery(scope)}`);
}

export async function postReveal(
  scope: PvpScope,
  matchId: number,
  payload: { signature: string; ticketId?: number },
): Promise<MatchView> {
  return requestJson<MatchView>(`/api/pvp/match/${matchId}/reveal?${scopeQuery(scope)}`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function postAction(
  scope: PvpScope,
  matchId: number,
  payload: { nonce: number; kind: PvpActionKind; visibleCommit: string; signature: string },
): Promise<MatchView> {
  return requestJson<MatchView>(`/api/pvp/match/${matchId}/action?${scopeQuery(scope)}`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}
