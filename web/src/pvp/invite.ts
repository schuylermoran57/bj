import { PVP_TIERS_USDC } from '../../../src/game/pvp.ts';

export interface DirectInviteParams {
  ticketId: number;
  tierUsdc: number | null;
  creator: string | null;
}

export interface QueueChallengeParams {
  tierUsdc: number;
  creator: string | null;
  ticketId: number | null;
}

export type ShareOutcome = 'shared' | 'copied' | 'cancelled' | 'manual';

export function buildDirectInviteUrl(
  baseHref: string,
  params: { ticketId: number; tierUsdc: number; creator: string },
): string {
  const url = new URL(baseHref);
  url.search = '';
  url.hash = '';
  url.searchParams.set('direct', String(params.ticketId));
  url.searchParams.set('tier', String(params.tierUsdc));
  url.searchParams.set('creator', params.creator.toLowerCase());
  return url.toString();
}

export function parseDirectInviteParams(search: string): DirectInviteParams | null {
  const sp = new URLSearchParams(search);
  const rawId = sp.get('direct')?.trim() ?? '';
  if (!/^[1-9][0-9]*$/.test(rawId)) return null;
  const ticketId = Number(rawId);
  if (!Number.isSafeInteger(ticketId) || ticketId <= 0) return null;

  const rawTier = sp.get('tier')?.trim() ?? '';
  const tierNum = /^[1-9][0-9]*$/.test(rawTier) ? Number(rawTier) : NaN;
  const validTiers: readonly number[] = PVP_TIERS_USDC;
  const tierUsdc = validTiers.includes(tierNum) ? tierNum : null;

  const rawCreator = sp.get('creator')?.trim() ?? '';
  const creator = /^0x[0-9a-fA-F]{40}$/.test(rawCreator) ? rawCreator.toLowerCase() : null;

  return { ticketId, tierUsdc, creator };
}

export function buildQueueChallengeUrl(
  baseHref: string,
  params: { tierUsdc: number; creator?: string | null; ticketId?: number | null },
): string {
  const url = new URL(baseHref);
  url.search = '';
  url.hash = '';
  url.searchParams.set('challenge', '1');
  url.searchParams.set('tier', String(params.tierUsdc));
  if (params.creator && /^0x[0-9a-fA-F]{40}$/.test(params.creator)) {
    url.searchParams.set('from', params.creator.toLowerCase());
  }
  if (params.ticketId && Number.isSafeInteger(params.ticketId) && params.ticketId > 0) {
    url.searchParams.set('ticket', String(params.ticketId));
  }
  return url.toString();
}

export function parseQueueChallengeParams(search: string): QueueChallengeParams | null {
  const sp = new URLSearchParams(search);
  if (sp.has('direct')) return null;
  const hasChallengeFlag = sp.get('challenge') === '1';
  const rawTier = sp.get('tier')?.trim() ?? '';
  if (!hasChallengeFlag && !rawTier) return null;

  const tierNum = /^[1-9][0-9]*$/.test(rawTier) ? Number(rawTier) : NaN;
  const validTiers: readonly number[] = PVP_TIERS_USDC;
  if (!validTiers.includes(tierNum)) return null;

  const rawFrom = (sp.get('from') ?? sp.get('creator') ?? '').trim();
  const creator = /^0x[0-9a-fA-F]{40}$/.test(rawFrom) ? rawFrom.toLowerCase() : null;

  const rawTicket = sp.get('ticket')?.trim() ?? '';
  const parsedTicket = /^[1-9][0-9]*$/.test(rawTicket) ? Number(rawTicket) : NaN;
  const ticketId =
    Number.isSafeInteger(parsedTicket) && parsedTicket > 0 ? parsedTicket : null;

  return { tierUsdc: tierNum, creator, ticketId };
}

export function formatInviteMessage(params: {
  mode: 'queue' | 'direct';
  inviteUrl: string;
  tierUsdc: number;
  ticketId?: number | null;
}): string {
  const tierLabel = `$${params.tierUsdc.toLocaleString('en-US')} USDC`;
  if (params.mode === 'direct') {
    const tLabel = params.ticketId ? ` (Ticket #${params.ticketId})` : '';
    return `Join my private ${tierLabel} heads-up Blackjack match on Base${tLabel}: ${params.inviteUrl}`;
  }
  if (params.ticketId && params.ticketId > 0) {
    return `Play me heads-up Blackjack for ${tierLabel} on Base! Tap to join my table (Ticket #${params.ticketId}): ${params.inviteUrl}`;
  }
  return `Play me heads-up Blackjack for ${tierLabel} on Base! Tap to open the ${tierLabel} table: ${params.inviteUrl}`;
}

function stripHash(raw: string): string {
  const hashIdx = raw.indexOf('#');
  return hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
}

export function parseInviteInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[1-9][0-9]*$/.test(trimmed)) {
    const id = Number(trimmed);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }
  if (trimmed.startsWith('?')) {
    return parseDirectInviteParams(stripHash(trimmed))?.ticketId ?? null;
  }
  try {
    const url = new URL(trimmed);
    return parseDirectInviteParams(url.search)?.ticketId ?? null;
  } catch {
    const beforeHash = stripHash(trimmed);
    const qIdx = beforeHash.indexOf('?');
    if (qIdx >= 0) {
      return parseDirectInviteParams(beforeHash.slice(qIdx))?.ticketId ?? null;
    }
    return null;
  }
}

export async function copyText(
  text: string,
  deps: { navigator?: Partial<Navigator> } = {},
): Promise<boolean> {
  const nav = deps.navigator ?? globalThis.navigator;
  if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function shareInviteLink(
  inviteUrl: string,
  tierUsdc: number,
  ticketId: number,
  deps: { navigator?: Partial<Navigator> } = {},
): Promise<ShareOutcome> {
  const nav = deps.navigator ?? globalThis.navigator;
  if (typeof nav?.share === 'function') {
    try {
      await nav.share({
        title: 'Free BJ PvP Invite',
        text: `Join my $${tierUsdc.toLocaleString('en-US')} USDC heads-up Blackjack match (Ticket #${ticketId})`,
        url: inviteUrl,
      });
      return 'shared';
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return 'cancelled';
      }
      // Non-abort error: fall through to clipboard fallback.
    }
  }
  const copied = await copyText(inviteUrl, { navigator: nav });
  return copied ? 'copied' : 'manual';
}

export async function shareQueueChallenge(
  inviteUrl: string,
  tierUsdc: number,
  ticketId: number | null,
  deps: { navigator?: Partial<Navigator> } = {},
): Promise<ShareOutcome> {
  const nav = deps.navigator ?? globalThis.navigator;
  const text = formatInviteMessage({ mode: 'queue', inviteUrl, tierUsdc, ticketId });
  if (typeof nav?.share === 'function') {
    try {
      await nav.share({
        title: `$${tierUsdc.toLocaleString('en-US')} USDC Blackjack Challenge`,
        text: ticketId
          ? `Play me heads-up Blackjack for $${tierUsdc.toLocaleString('en-US')} USDC on Base (Ticket #${ticketId})`
          : `Play me heads-up Blackjack for $${tierUsdc.toLocaleString('en-US')} USDC on Base`,
        url: inviteUrl,
      });
      return 'shared';
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return 'cancelled';
      }
    }
  }
  const copied = await copyText(text, { navigator: nav });
  return copied ? 'copied' : 'manual';
}
