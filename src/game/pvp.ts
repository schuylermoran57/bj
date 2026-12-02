import { RANKS, SUITS, handTotal, type Card } from './cards.ts';
import {
  bytesToBigIntBE,
  concatBytes,
  hexToBytes,
  keccak256Bytes,
  keccak256Hex,
  uint256ToBytesBE,
  utf8ToBytes,
  type Hex,
} from './keccak.ts';

export const PVP_DECKS = 6;
export const PVP_SHOE_SIZE = 312;
export const PVP_ACTION_DOMAIN = 'freebj.pvp.action.v1';

export const PVP_TIERS_USDC = [1, 5, 10, 20, 50, 100, 1_000, 5_000, 10_000] as const;
export const PVP_TIER_UNITS = [
  1_000_000,
  5_000_000,
  10_000_000,
  20_000_000,
  50_000_000,
  100_000_000,
  1_000_000_000,
  5_000_000_000,
  10_000_000_000,
] as const;

export class PvpError extends Error {
  readonly status: 400 | 409;

  constructor(message: string, status: 400 | 409 = 400) {
    super(message);
    this.name = 'PvpError';
    this.status = status;
  }
}

export type PvpSeat = 0 | 1;
export type PvpActionKind = 'stand' | 'hit';
export type PvpSeatRank = 'blackjack' | 'win' | 'push' | 'lose';
export type PvpResult = 'newer' | 'older' | 'push';

export interface PvpActionInput {
  seat: PvpSeat;
  kind: PvpActionKind;
}

export interface PvpPlayInput {
  matchId: string;
  sigNewer: string;
  sigOlder: string;
  actions: readonly PvpActionInput[];
}

export interface PvpCard extends Card {
  id: number;
}

export interface PvpSeatState {
  cards: PvpCard[];
  total: number;
  soft: boolean;
  busted: boolean;
  natural: boolean;
  stood: boolean;
  rank: PvpSeatRank | null;
}

export interface PvpDealerState {
  cards: PvpCard[];
  total: number;
  soft: boolean;
  natural: boolean;
  busted: boolean;
}

export interface PvpPlayResult {
  done: boolean;
  seatToAct: PvpSeat | null;
  draw: number[];
  seat0: PvpSeatState;
  seat1: PvpSeatState;
  dealer: PvpDealerState;
  result: PvpResult | null;
  visibleBeforeAction: number[][];
  visibleHashesBeforeAction: Hex[];
  currentVisibleCardIds: number[];
  currentVisibleCardsHash: Hex;
  nextNonce: number;
}

export interface PvpPublicState {
  done: boolean;
  seatToAct: PvpSeat | null;
  nextNonce: number;
  seat0: PvpSeatState;
  seat1: PvpSeatState;
  dealerUp: PvpCard;
  /** Only [dealerUp] while !done; full dealer cards (including hole & draws) when done === true. */
  dealerCards: PvpCard[];
  /** null while !done so the hole card value cannot be inferred. */
  dealerTotal: number | null;
  dealerSoft: boolean;
  dealerNatural: boolean | null;
  /** Face-up card IDs in deal order (excludes dealer hole while !done). */
  visibleCardIds: number[];
  visibleCardsHash: Hex;
  result: PvpResult | null;
}

export interface PvpActionHashParams {
  chainId: bigint | number | string;
  escrowAddress: string;
  matchId: string;
  nonce: number;
  seat: PvpSeat;
  kind: PvpActionKind;
  visibleCardsHash: string;
}

const RANK_SCORE: Record<PvpSeatRank, number> = {
  lose: 0,
  push: 1,
  win: 2,
  blackjack: 3,
};

const ACTION_DOMAIN_BYTES = utf8ToBytes(PVP_ACTION_DOMAIN);

function toUint256Bytes(value: bigint | number | string, label: string): Uint8Array {
  try {
    return uint256ToBytesBE(value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PvpError(`Invalid ${label}: ${detail}`, 400);
  }
}

function toCanonicalUintString(value: bigint | number | string, label: string): string {
  const bytes = toUint256Bytes(value, label);
  return bytesToBigIntBE(bytes).toString(10);
}

function parseHexBytes(hex: string, expectedBytes: number, label: string): Uint8Array {
  try {
    return hexToBytes(hex, expectedBytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PvpError(`Invalid ${label}: ${detail}`, 400);
  }
}

export function cardFromId(id: number): Card {
  if (!Number.isInteger(id) || id < 0 || id >= PVP_SHOE_SIZE) {
    throw new PvpError(`Card id must be an integer from 0 to ${PVP_SHOE_SIZE - 1}`, 400);
  }
  const withinDeck = id % 52;
  const suitIndex = Math.floor(withinDeck / 13);
  const rankIndex = withinDeck % 13;
  return {
    rank: RANKS[rankIndex]!,
    suit: SUITS[suitIndex]!,
  };
}

function pvpCardFromId(id: number): PvpCard {
  return {
    id,
    ...cardFromId(id),
  };
}

export function shuffleShoeIds(matchId: string, sigNewer: string, sigOlder: string): number[] {
  if (typeof matchId !== 'string' || !/^(0|[1-9][0-9]*)$/.test(matchId)) {
    throw new PvpError('matchId must be a canonical non-negative decimal string', 400);
  }
  const matchIdBytes = toUint256Bytes(matchId, 'matchId');
  const newerBytes = parseHexBytes(sigNewer, 65, 'sigNewer');
  const olderBytes = parseHexBytes(sigOlder, 65, 'sigOlder');

  let cursor = keccak256Bytes(concatBytes(newerBytes, olderBytes, matchIdBytes));
  const cards = Array.from({ length: PVP_SHOE_SIZE }, (_, i) => i);

  for (let index = PVP_SHOE_SIZE - 1; index > 0; index -= 1) {
    const swap = Number(bytesToBigIntBE(cursor) % BigInt(index + 1));
    const current = cards[index]!;
    cards[index] = cards[swap]!;
    cards[swap] = current;
    cursor = keccak256Bytes(cursor);
  }

  return cards;
}

export function visibleCardsHash(cardIds: readonly number[]): Hex {
  const buf = new Uint8Array(cardIds.length * 2);
  for (let i = 0; i < cardIds.length; i += 1) {
    const id = cardIds[i]!;
    if (!Number.isInteger(id) || id < 0 || id >= PVP_SHOE_SIZE) {
      throw new PvpError(`Visible card id must be an integer from 0 to ${PVP_SHOE_SIZE - 1}`, 400);
    }
    buf[i * 2] = (id >>> 8) & 0xff;
    buf[i * 2 + 1] = id & 0xff;
  }
  return keccak256Hex(buf);
}

export function computeActionStructHash(params: PvpActionHashParams): Hex {
  if (typeof params.matchId !== 'string' || !/^(0|[1-9][0-9]*)$/.test(params.matchId)) {
    throw new PvpError('matchId must be a canonical non-negative decimal string', 400);
  }
  if (!Number.isInteger(params.nonce) || params.nonce < 0 || params.nonce > 0xffffffff) {
    throw new PvpError('nonce must be an integer uint32', 400);
  }
  if (params.seat !== 0 && params.seat !== 1) {
    throw new PvpError('seat must be 0 or 1', 400);
  }
  if (params.kind !== 'stand' && params.kind !== 'hit') {
    throw new PvpError("kind must be 'stand' or 'hit'", 400);
  }

  const chainIdBytes = toUint256Bytes(params.chainId, 'chainId');
  const escrowBytes = parseHexBytes(params.escrowAddress, 20, 'escrowAddress');
  const matchIdBytes = toUint256Bytes(params.matchId, 'matchId');
  const nonceBytes = toUint256Bytes(params.nonce, 'nonce');
  const seatBytes = toUint256Bytes(params.seat, 'seat');
  const kindBytes = toUint256Bytes(params.kind === 'stand' ? 0 : 1, 'kind');
  const visibleHashBytes = parseHexBytes(params.visibleCardsHash, 32, 'visibleCardsHash');

  const encoded = new Uint8Array(256);
  // Word 0 (bytes 0..31): bytes32("freebj.pvp.action.v1") left-aligned
  encoded.set(ACTION_DOMAIN_BYTES, 0);
  // Word 1 (bytes 32..63): uint256(chainId)
  encoded.set(chainIdBytes, 32);
  // Word 2 (bytes 64..95): address(escrowAddress) right-aligned in 32-byte word
  encoded.set(escrowBytes, 64 + 12);
  // Word 3 (bytes 96..127): uint256(matchId)
  encoded.set(matchIdBytes, 96);
  // Word 4 (bytes 128..159): uint32(nonce)
  encoded.set(nonceBytes, 128);
  // Word 5 (bytes 160..191): uint8(seat)
  encoded.set(seatBytes, 160);
  // Word 6 (bytes 192..223): uint8(kind)
  encoded.set(kindBytes, 192);
  // Word 7 (bytes 224..255): bytes32(visibleCardsHash)
  encoded.set(visibleHashBytes, 224);

  return keccak256Hex(encoded);
}

export function formatRevealMessage(
  chainId: bigint | number | string,
  escrowAddress: string,
  ticketId: string | number | bigint,
): string {
  const chainStr = toCanonicalUintString(chainId, 'chainId');
  parseHexBytes(escrowAddress, 20, 'escrowAddress');
  const ticketStr = toCanonicalUintString(ticketId, 'ticketId');
  return `freebj:pvp:seed:${chainStr}:${escrowAddress.toLowerCase()}:${ticketStr}`;
}

function buildSeatState(
  cards: PvpCard[],
  natural: boolean,
  stood: boolean,
  rank: PvpSeatRank | null,
): PvpSeatState {
  const { total, soft } = handTotal(cards);
  return {
    cards: cards.map((c) => ({ ...c })),
    total,
    soft,
    busted: total > 21,
    natural,
    stood,
    rank,
  };
}

function scoreSeatAgainstDealer(
  seatTotal: number,
  seatNatural: boolean,
  dealerTotal: number,
  dealerNatural: boolean,
): PvpSeatRank {
  if (seatTotal > 21) return 'lose';
  if (seatNatural && dealerNatural) return 'push';
  if (seatNatural) return 'blackjack';
  if (dealerNatural) return 'lose';
  if (dealerTotal > 21 || seatTotal > dealerTotal) return 'win';
  if (seatTotal < dealerTotal) return 'lose';
  return 'push';
}

function compareSeatRanks(rank0: PvpSeatRank, rank1: PvpSeatRank): PvpResult {
  const score0 = RANK_SCORE[rank0];
  const score1 = RANK_SCORE[rank1];
  if (score0 > score1) return 'newer';
  if (score1 > score0) return 'older';
  return 'push';
}

export function playPvp(input: PvpPlayInput): PvpPlayResult {
  if (!input || typeof input !== 'object' || !Array.isArray(input.actions)) {
    throw new PvpError('Invalid PvP play input', 400);
  }

  const shoe = shuffleShoeIds(input.matchId, input.sigNewer, input.sigOlder);
  const s0c1 = shoe.pop()!;
  const s1c1 = shoe.pop()!;
  const dUp = shoe.pop()!;
  const s0c2 = shoe.pop()!;
  const s1c2 = shoe.pop()!;
  const dHole = shoe.pop()!;

  const draw = [s0c1, s1c1, dUp, s0c2, s1c2, dHole];
  const visible = [s0c1, s1c1, dUp, s0c2, s1c2];

  const seat0Cards: PvpCard[] = [pvpCardFromId(s0c1), pvpCardFromId(s0c2)];
  const seat1Cards: PvpCard[] = [pvpCardFromId(s1c1), pvpCardFromId(s1c2)];
  const dealerCards: PvpCard[] = [pvpCardFromId(dUp), pvpCardFromId(dHole)];

  const seat0Natural = handTotal(seat0Cards).total === 21;
  const seat1Natural = handTotal(seat1Cards).total === 21;
  let dealerHand = handTotal(dealerCards);
  const dealerNatural = dealerHand.total === 21;

  if (dealerNatural) {
    if (input.actions.length > 0) {
      throw new PvpError('Dealer has blackjack; no actions allowed', 400);
    }
    const rank0: PvpSeatRank = seat0Natural ? 'push' : 'lose';
    const rank1: PvpSeatRank = seat1Natural ? 'push' : 'lose';
    const result = compareSeatRanks(rank0, rank1);
    const currentVisibleCardIds = [...draw];
    return {
      done: true,
      seatToAct: null,
      draw,
      seat0: buildSeatState(seat0Cards, seat0Natural, false, rank0),
      seat1: buildSeatState(seat1Cards, seat1Natural, false, rank1),
      dealer: {
        cards: dealerCards.map((c) => ({ ...c })),
        total: dealerHand.total,
        soft: dealerHand.soft,
        natural: true,
        busted: false,
      },
      result,
      visibleBeforeAction: [],
      visibleHashesBeforeAction: [],
      currentVisibleCardIds,
      currentVisibleCardsHash: visibleCardsHash(currentVisibleCardIds),
      nextNonce: 0,
    };
  }

  let seatToAct: PvpSeat | null = 0;
  let seat0Stood = false;
  let seat1Stood = false;
  const visibleBeforeAction: number[][] = [];
  const visibleHashesBeforeAction: Hex[] = [];

  for (const action of input.actions) {
    if (
      !action ||
      typeof action !== 'object' ||
      (action.seat !== 0 && action.seat !== 1) ||
      (action.kind !== 'hit' && action.kind !== 'stand')
    ) {
      throw new PvpError('Invalid action object', 400);
    }
    if (seatToAct === null) {
      throw new PvpError('Hand is already finished', 400);
    }
    if (action.seat !== seatToAct) {
      throw new PvpError("Not this seat's turn", 400);
    }

    visibleBeforeAction.push([...visible]);
    visibleHashesBeforeAction.push(visibleCardsHash(visible));

    const activeCards = seatToAct === 0 ? seat0Cards : seat1Cards;

    if (action.kind === 'hit') {
      if (handTotal(activeCards).total >= 21) {
        throw new PvpError('Cannot hit on 21 or more', 400);
      }
      const nextId = shoe.pop();
      if (nextId === undefined) {
        throw new PvpError('Shoe exhausted', 409);
      }
      activeCards.push(pvpCardFromId(nextId));
      draw.push(nextId);
      visible.push(nextId);

      if (handTotal(activeCards).total > 21) {
        seatToAct = seatToAct === 0 ? 1 : null;
      }
    } else {
      if (seatToAct === 0) {
        seat0Stood = true;
        seatToAct = 1;
      } else {
        seat1Stood = true;
        seatToAct = null;
      }
    }
  }

  if (seatToAct !== null) {
    const currentVisibleCardIds = [...visible];
    return {
      done: false,
      seatToAct,
      draw,
      seat0: buildSeatState(seat0Cards, seat0Natural, seat0Stood, null),
      seat1: buildSeatState(seat1Cards, seat1Natural, seat1Stood, null),
      dealer: {
        cards: dealerCards.map((c) => ({ ...c })),
        total: dealerHand.total,
        soft: dealerHand.soft,
        natural: false,
        busted: false,
      },
      result: null,
      visibleBeforeAction,
      visibleHashesBeforeAction,
      currentVisibleCardIds,
      currentVisibleCardsHash: visibleCardsHash(currentVisibleCardIds),
      nextNonce: input.actions.length,
    };
  }

  while (dealerHand.total < 17) {
    const nextId = shoe.pop();
    if (nextId === undefined) {
      throw new PvpError('Shoe exhausted during dealer play', 409);
    }
    dealerCards.push(pvpCardFromId(nextId));
    draw.push(nextId);
    dealerHand = handTotal(dealerCards);
  }

  const s0Total = handTotal(seat0Cards).total;
  const s1Total = handTotal(seat1Cards).total;
  const rank0 = scoreSeatAgainstDealer(s0Total, seat0Natural, dealerHand.total, false);
  const rank1 = scoreSeatAgainstDealer(s1Total, seat1Natural, dealerHand.total, false);
  const result = compareSeatRanks(rank0, rank1);
  const currentVisibleCardIds = [...draw];

  return {
    done: true,
    seatToAct: null,
    draw,
    seat0: buildSeatState(seat0Cards, seat0Natural, seat0Stood, rank0),
    seat1: buildSeatState(seat1Cards, seat1Natural, seat1Stood, rank1),
    dealer: {
      cards: dealerCards.map((c) => ({ ...c })),
      total: dealerHand.total,
      soft: dealerHand.soft,
      natural: false,
      busted: dealerHand.total > 21,
    },
    result,
    visibleBeforeAction,
    visibleHashesBeforeAction,
    currentVisibleCardIds,
    currentVisibleCardsHash: visibleCardsHash(currentVisibleCardIds),
    nextNonce: input.actions.length,
  };
}

function cloneSeatState(seat: PvpSeatState): PvpSeatState {
  return {
    cards: seat.cards.map((c) => ({ ...c })),
    total: seat.total,
    soft: seat.soft,
    busted: seat.busted,
    natural: seat.natural,
    stood: seat.stood,
    rank: seat.rank,
  };
}

export function toPvpPublicState(playResult: PvpPlayResult): PvpPublicState {
  const dealerUp = { ...playResult.dealer.cards[0]! };
  return {
    done: playResult.done,
    seatToAct: playResult.seatToAct,
    nextNonce: playResult.nextNonce,
    seat0: cloneSeatState(playResult.seat0),
    seat1: cloneSeatState(playResult.seat1),
    dealerUp,
    dealerCards: playResult.done
      ? playResult.dealer.cards.map((c) => ({ ...c }))
      : [dealerUp],
    dealerTotal: playResult.done ? playResult.dealer.total : null,
    dealerSoft: playResult.done ? playResult.dealer.soft : false,
    dealerNatural: playResult.done ? playResult.dealer.natural : null,
    visibleCardIds: [...playResult.currentVisibleCardIds],
    visibleCardsHash: playResult.currentVisibleCardsHash,
    result: playResult.result,
  };
}
