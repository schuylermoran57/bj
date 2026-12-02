import { PVP_TIERS_USDC } from '../../../src/game/pvp.ts';

export interface DirectInviteParams {
  ticketId: number;
  tierUsdc: number | null;
  creator: string | null;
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
