import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  concatHex,
  encodeAbiParameters,
  keccak256,
  pad,
  parseAbiParameters,
  stringToHex,
  toHex,
  type Hex as ViemHex,
} from 'viem';
import {
  cardFromId,
  computeActionStructHash,
  formatRevealMessage,
  playPvp,
  PVP_SHOE_SIZE,
  PvpError,
  shuffleShoeIds,
  toPvpPublicState,
  visibleCardsHash,
  type PvpActionInput,
  type PvpPlayResult,
  type PvpResult,
} from '../src/game/pvp.ts';
import { bytesToBigIntBE, bytesToHex, concatBytes, hexToBytes, keccak256Bytes, keccak256Hex, uint256ToBytesBE, utf8ToBytes } from '../src/game/keccak.ts';
import { handTotal } from '../src/game/cards.ts';
import { buildShoe } from '../src/game/shoe.ts';

interface FixtureCase {
  name: string;
  matchId: string;
  sigNewer: ViemHex;
  sigOlder: ViemHex;
  actions: PvpActionInput[];
  draw: number[];
  result: PvpResult;
}

interface HandsFixture {
  version: number;
  cases: FixtureCase[];
}

function loadFixture(): HandsFixture {
  const raw = readFileSync(new URL('../fixtures/pvp/hands.json', import.meta.url), 'utf8');
  return JSON.parse(raw) as HandsFixture;
}

function packCardIdsBE(cardIds: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(cardIds.length * 2);
  for (let i = 0; i < cardIds.length; i += 1) {
    const id = cardIds[i]!;
    bytes[i * 2] = (id >>> 8) & 0xff;
    bytes[i * 2 + 1] = id & 0xff;
  }
  return bytes;
}

function independentShuffleWithViem(matchId: string, sigNewer: ViemHex, sigOlder: ViemHex): {
  ids: number[];
  swaps: number[];
} {
  const matchIdHex = pad(toHex(BigInt(matchId)), { size: 32 });
  const initialInput = concatHex([sigNewer, sigOlder, matchIdHex]);
  expect(initialInput.length).toBe(2 + 162 * 2);

  let cursor = keccak256(initialInput);
  const ids = Array.from({ length: 312 }, (_, i) => i);
  const swaps: number[] = [];

  for (let index = 311; index > 0; index -= 1) {
    const swap = Number(BigInt(cursor) % BigInt(index + 1));
    swaps.push(swap);
    const tmp = ids[index]!;
    ids[index] = ids[swap]!;
    ids[swap] = tmp;
    cursor = keccak256(cursor);
  }

  return { ids, swaps };
}

function makeTestSig(tag: string, counter: number): ViemHex {
  const part0 = keccak256Bytes(utf8ToBytes(`freebj:pvp:test:${tag}:0:${counter}`));
  const part1 = keccak256Bytes(utf8ToBytes(`freebj:pvp:test:${tag}:1:${counter}`));
  const v = new Uint8Array([27 + (counter & 1)]);
  return bytesToHex(concatBytes(part0, part1, v));
}

function dealFirstIds(
  matchIdBytes: Uint8Array,
  newerBytes: Uint8Array,
  olderBytes: Uint8Array,
  count: number,
): number[] {
  let cursor = keccak256Bytes(concatBytes(newerBytes, olderBytes, matchIdBytes));
  const cards = Array.from({ length: PVP_SHOE_SIZE }, (_, i) => i);
  const dealt: number[] = [];

  for (let i = 0; i < count; i += 1) {
    const index = PVP_SHOE_SIZE - 1 - i;
    const swap = Number(bytesToBigIntBE(cursor) % BigInt(index + 1));
    const current = cards[index]!;
    cards[index] = cards[swap]!;
    cards[swap] = current;
    dealt.push(cards[index]!);
    cursor = keccak256Bytes(cursor);
  }

  return dealt;
}

function findDeterministicHand(params: {
  tag: string;
  matchId: string;
  actions: readonly PvpActionInput[];
  prefixCount: number;
  prefilter: (dealt: readonly number[]) => boolean;
  matches: (played: PvpPlayResult) => boolean;
}): { sigNewer: ViemHex; sigOlder: ViemHex; played: PvpPlayResult } {
  const matchIdBytes = uint256ToBytesBE(params.matchId);
  const sigOlder = makeTestSig(`${params.tag}:older`, 0);
  const olderBytes = hexToBytes(sigOlder, 65);

  for (let counter = 0; counter < 100_000; counter += 1) {
    const sigNewer = makeTestSig(`${params.tag}:newer`, counter);
    const newerBytes = hexToBytes(sigNewer, 65);
    const prefix = dealFirstIds(matchIdBytes, newerBytes, olderBytes, params.prefixCount);
    if (!params.prefilter(prefix)) {
      continue;
    }

    const played = playPvp({
      matchId: params.matchId,
      sigNewer,
      sigOlder,
      actions: params.actions,
    });
    if (params.matches(played)) {
      return { sigNewer, sigOlder, played };
    }
  }

  throw new Error(`Could not find deterministic hand for ${params.tag}`);
}

describe('PvP Keccak-256 parity vs viem', () => {
  it('matches viem keccak256 across empty, short, rate-boundary, 162-byte, and 256-byte inputs', () => {
    expect(keccak256Hex(new Uint8Array(0))).toBe(
      '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    );
    expect(keccak256Hex(utf8ToBytes('abc'))).toBe(
      '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45',
    );

    const lengths = [0, 1, 3, 32, 65, 135, 136, 137, 162, 256, 272];
    for (const len of lengths) {
      const payload = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        payload[i] = (i * 37 + 13) & 0xff;
      }
      expect(keccak256Hex(payload)).toBe(keccak256(payload));
      expect(bytesToHex(keccak256Bytes(payload))).toBe(keccak256(payload));
    }
  });

  it('round-trips byte/hex/uint256 helpers deterministically', () => {
    const sample = hexToBytes('0x00017f80ff', 5);
    expect(bytesToHex(sample)).toBe('0x00017f80ff');
    expect(bytesToBigIntBE(uint256ToBytesBE('1000000000007'))).toBe(1000000000007n);
    expect(concatBytes(new Uint8Array([1, 2]), new Uint8Array([3]))).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });
});

describe('PvP shoe shuffle, buildShoe equivalence, and shared fixture', () => {
  it('contains version 1 and all required + edge scenarios', () => {
    const fixture = loadFixture();
    expect(fixture.version).toBe(1);
    expect(fixture.cases.length).toBeGreaterThanOrEqual(6);

    const names = new Set(fixture.cases.map((c) => c.name));
    for (const required of [
      'newer-wins-older-loses',
      'equal-ranks-push',
      'newer-blackjack-older-win',
      'both-bust',
      'dealer-peeks-blackjack',
      'hit-busts-seat',
      'dealer-stands-soft-17',
      'hit-to-21-then-stand',
    ]) {
      expect(names.has(required)).toBe(true);
    }
  });

  it('matches an independent viem 162-byte + 32-byte cursor loop and buildShoe(6) card-for-card', () => {
    const fixture = loadFixture();

    for (const c of fixture.cases) {
      expect(c.sigNewer).toMatch(/^0x[0-9a-f]{130}$/);
      expect(c.sigOlder).toMatch(/^0x[0-9a-f]{130}$/);

      const { ids: viemIds, swaps } = independentShuffleWithViem(
        c.matchId,
        c.sigNewer,
        c.sigOlder,
      );
      const engineIds = shuffleShoeIds(c.matchId, c.sigNewer, c.sigOlder);
      expect(engineIds).toEqual(viemIds);

      let swapCursor = 0;
      const shoeCards = buildShoe(6, () => swaps[swapCursor++]!);
      expect(swapCursor).toBe(311);
      expect(engineIds.map(cardFromId)).toEqual(shoeCards);

      const expectedDraw = viemIds.slice().reverse().slice(0, c.draw.length);
      expect(c.draw).toEqual(expectedDraw);

      const played = playPvp({
        matchId: c.matchId,
        sigNewer: c.sigNewer,
        sigOlder: c.sigOlder,
        actions: c.actions,
      });

      expect(played.done).toBe(true);
      expect(played.seatToAct).toBeNull();
      expect(played.draw).toEqual(c.draw);
      expect(played.result).toBe(c.result);
    }
  });

  it('verifies scenario-specific hand properties in the fixture', () => {
    const fixture = loadFixture();
    const byName = new Map(fixture.cases.map((c) => [c.name, c]));

    const equalRanks = playPvp(byName.get('equal-ranks-push')!);
    expect(equalRanks.seat0.rank).toBe('win');
    expect(equalRanks.seat1.rank).toBe('win');
    expect(equalRanks.seat0.total).not.toBe(equalRanks.seat1.total);
    expect(equalRanks.result).toBe('push');

    const newerBj = playPvp(byName.get('newer-blackjack-older-win')!);
    expect(newerBj.seat0.natural).toBe(true);
    expect(newerBj.seat0.rank).toBe('blackjack');
    expect(newerBj.seat1.natural).toBe(false);
    expect(newerBj.seat1.rank).toBe('win');
    expect(newerBj.result).toBe('newer');

    const bothBust = playPvp(byName.get('both-bust')!);
    expect(bothBust.seat0.busted).toBe(true);
    expect(bothBust.seat1.busted).toBe(true);
    expect(bothBust.seat0.rank).toBe('lose');
    expect(bothBust.seat1.rank).toBe('lose');
    expect(bothBust.dealer.total).toBeGreaterThanOrEqual(17);
    expect(bothBust.dealer.cards.length).toBeGreaterThanOrEqual(2);
    const bothBustDealerInitial = handTotal(bothBust.dealer.cards.slice(0, 2));
    expect(bothBustDealerInitial.total).toBeLessThan(17);
    expect(bothBust.dealer.cards.length).toBeGreaterThanOrEqual(3);
    const bothBustDealerDrawnIds = bothBust.dealer.cards.slice(2).map((c) => c.id);
    expect(bothBust.draw.slice(bothBust.draw.length - bothBustDealerDrawnIds.length)).toEqual(
      bothBustDealerDrawnIds,
    );
    expect(bothBust.result).toBe('push');

    const dealerPeek = playPvp(byName.get('dealer-peeks-blackjack')!);
    expect(dealerPeek.dealer.natural).toBe(true);
    expect(dealerPeek.draw.length).toBe(6);
    expect(dealerPeek.result).toBe('push');

    const hitBust = playPvp(byName.get('hit-busts-seat')!);
    expect(hitBust.seat0.busted).toBe(true);
    expect(hitBust.seat0.stood).toBe(false);
    expect(hitBust.seat1.rank).toBe('win');
    expect(hitBust.result).toBe('older');

    const soft17 = playPvp(byName.get('dealer-stands-soft-17')!);
    expect(soft17.dealer.cards.length).toBe(2);
    const dealerInitial = handTotal(soft17.dealer.cards);
    expect(dealerInitial.total).toBe(17);
    expect(dealerInitial.soft).toBe(true);

    const hitTo21 = playPvp(byName.get('hit-to-21-then-stand')!);
    expect(hitTo21.seat0.total).toBe(21);
    expect(hitTo21.seat0.natural).toBe(false);
    expect(hitTo21.seat0.stood).toBe(true);
    expect(hitTo21.result).toBe('newer');
  });

  it('covers asymmetric dealer peek, natural 21 vs dealer 3-card 21, stand on dealt 21, and Seat 1 hit-bust', () => {
    const fixture = loadFixture();
    const newerBj = fixture.cases.find((c) => c.name === 'newer-blackjack-older-win')!;
    const afterDealt21Stand = playPvp({
      matchId: newerBj.matchId,
      sigNewer: newerBj.sigNewer,
      sigOlder: newerBj.sigOlder,
      actions: [{ seat: 0, kind: 'stand' }],
    });
    expect(afterDealt21Stand.done).toBe(false);
    expect(afterDealt21Stand.seatToAct).toBe(1);
    expect(afterDealt21Stand.seat0.total).toBe(21);
    expect(afterDealt21Stand.seat0.natural).toBe(true);
    expect(afterDealt21Stand.seat0.stood).toBe(true);

    const asymPeek = findDeterministicHand({
      tag: 'asym-dealer-peek',
      matchId: '101',
      actions: [],
      prefixCount: 6,
      prefilter: (d) =>
        handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total === 21 &&
        handTotal([cardFromId(d[0]!), cardFromId(d[3]!)]).total === 21 &&
        handTotal([cardFromId(d[1]!), cardFromId(d[4]!)]).total !== 21,
      matches: (p) =>
        p.done &&
        p.dealer.natural &&
        p.seat0.natural &&
        !p.seat1.natural &&
        p.seat0.rank === 'push' &&
        p.seat1.rank === 'lose' &&
        p.result === 'newer',
    });
    expect(asymPeek.played.result).toBe('newer');
    expect(asymPeek.played.draw).toHaveLength(6);

    const natVsThreeCard21 = findDeterministicHand({
      tag: 'natural-vs-dealer-3card-21',
      matchId: '102',
      actions: [
        { seat: 0, kind: 'stand' },
        { seat: 1, kind: 'hit' },
        { seat: 1, kind: 'stand' },
      ],
      prefixCount: 7,
      prefilter: (d) => {
        const s0 = handTotal([cardFromId(d[0]!), cardFromId(d[3]!)]).total;
        const s1Initial = handTotal([cardFromId(d[1]!), cardFromId(d[4]!)]).total;
        const dInitial = handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total;
        const s1AfterHit = handTotal([cardFromId(d[1]!), cardFromId(d[4]!), cardFromId(d[6]!)]).total;
        return dInitial < 17 && s0 === 21 && s1Initial < 21 && s1AfterHit === 21;
      },
      matches: (p) =>
        p.done &&
        !p.dealer.natural &&
        p.dealer.total === 21 &&
        p.dealer.cards.length >= 3 &&
        p.seat0.natural &&
        p.seat0.rank === 'blackjack' &&
        !p.seat1.natural &&
        p.seat1.total === 21 &&
        p.seat1.rank === 'push' &&
        p.result === 'newer',
    });
    expect(natVsThreeCard21.played.seat0.rank).toBe('blackjack');
    expect(natVsThreeCard21.played.seat1.rank).toBe('push');
    expect(natVsThreeCard21.played.result).toBe('newer');

    const seat1Bust = findDeterministicHand({
      tag: 'seat1-hit-bust',
      matchId: '103',
      actions: [
        { seat: 0, kind: 'stand' },
        { seat: 1, kind: 'hit' },
      ],
      prefixCount: 7,
      prefilter: (d) => {
        const dInitial = handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total;
        const s1Initial = handTotal([cardFromId(d[1]!), cardFromId(d[4]!)]).total;
        const s1AfterHit = handTotal([cardFromId(d[1]!), cardFromId(d[4]!), cardFromId(d[6]!)]).total;
        return dInitial !== 21 && s1Initial < 21 && s1AfterHit > 21;
      },
      matches: (p) =>
        p.done &&
        p.seatToAct === null &&
        p.seat0.stood &&
        p.seat1.busted &&
        !p.seat1.stood &&
        p.seat1.rank === 'lose' &&
        p.dealer.total >= 17,
    });
    expect(seat1Bust.played.done).toBe(true);
    expect(seat1Bust.played.seat1.busted).toBe(true);
    expect(seat1Bust.played.seat1.stood).toBe(false);
  }, 15_000);
});

describe('PvP in-progress replay and toPvpPublicState hole redaction', () => {
  it('omits dealer hole card, total, soft, and natural until done === true', () => {
    const fixture = loadFixture();
    const multiActionCases = fixture.cases.filter((c) => c.actions.length >= 2);
    expect(multiActionCases.length).toBeGreaterThanOrEqual(4);

    for (const c of multiActionCases) {
      for (let k = 0; k < c.actions.length; k += 1) {
        const res = playPvp({
          matchId: c.matchId,
          sigNewer: c.sigNewer,
          sigOlder: c.sigOlder,
          actions: c.actions.slice(0, k),
        });
        expect(res.done).toBe(false);
        expect(res.seatToAct).not.toBeNull();
        expect(res.result).toBeNull();
        expect(res.nextNonce).toBe(k);

        const hitsSoFar = c.actions.slice(0, k).filter((a) => a.kind === 'hit').length;
        expect(res.draw.length).toBe(6 + hitsSoFar);

        const pub = toPvpPublicState(res);
        expect(pub.done).toBe(false);
        expect(pub.dealerCards).toHaveLength(1);
        expect(pub.dealerCards[0]!.id).toBe(res.draw[2]);
        expect(pub.dealerUp.id).toBe(res.draw[2]);
        expect(pub.dealerTotal).toBeNull();
        expect(pub.dealerSoft).toBe(false);
        expect(pub.dealerNatural).toBeNull();
        expect(pub.result).toBeNull();

        const expectedVisible = [
          res.draw[0]!,
          res.draw[1]!,
          res.draw[2]!,
          res.draw[3]!,
          res.draw[4]!,
          ...res.draw.slice(6),
        ];
        expect(pub.visibleCardIds).toEqual(expectedVisible);
        expect(pub.visibleCardsHash).toBe(keccak256(packCardIdsBE(expectedVisible)));
      }

      const finalRes = playPvp(c);
      const finalPub = toPvpPublicState(finalRes);
      expect(finalPub.done).toBe(true);
      expect(finalPub.dealerCards.length).toBeGreaterThanOrEqual(2);
      expect(finalPub.dealerCards[1]!.id).toBe(finalRes.draw[5]);
      expect(finalPub.dealerTotal).toBe(finalRes.dealer.total);
      expect(finalPub.dealerNatural).toBe(finalRes.dealer.natural);
      expect(finalPub.visibleCardIds).toEqual(finalRes.draw);
      expect(finalPub.result).toBe(c.result);
    }
  });

  it('exposes dealer cards and dealerNatural on 0-action dealer-peeks-blackjack', () => {
    const fixture = loadFixture();
    const dealerPeek = fixture.cases.find((c) => c.name === 'dealer-peeks-blackjack')!;
    const res = playPvp(dealerPeek);
    const pub = toPvpPublicState(res);

    expect(pub.done).toBe(true);
    expect(pub.seatToAct).toBeNull();
    expect(pub.nextNonce).toBe(0);
    expect(pub.dealerCards).toHaveLength(2);
    expect(pub.dealerCards.map((c) => c.id)).toEqual([res.draw[2], res.draw[5]]);
    expect(pub.dealerTotal).toBe(21);
    expect(pub.dealerSoft).toBe(true);
    expect(pub.dealerNatural).toBe(true);
    expect(pub.visibleCardIds).toEqual(res.draw);
    expect(pub.result).toBe(dealerPeek.result);
  });
});

describe('PvP visibleCardsHash, computeActionStructHash, and formatRevealMessage', () => {
  it('packs card IDs as 2-byte big-endian uint16 and matches viem across all fixture actions', () => {
    expect(visibleCardsHash([0, 255, 256, 311])).toBe(
      keccak256(new Uint8Array([0x00, 0x00, 0x00, 0xff, 0x01, 0x00, 0x01, 0x37])),
    );

    const fixture = loadFixture();
    for (const c of fixture.cases) {
      const played = playPvp(c);
      expect(played.visibleBeforeAction.length).toBe(c.actions.length);
      expect(played.visibleHashesBeforeAction.length).toBe(c.actions.length);

      const expectedVisible = [
        c.draw[0]!,
        c.draw[1]!,
        c.draw[2]!,
        c.draw[3]!,
        c.draw[4]!,
      ];
      let hitOffset = 6;
      for (let i = 0; i < c.actions.length; i += 1) {
        expect(played.visibleBeforeAction[i]).toEqual(expectedVisible);
        expect(played.visibleHashesBeforeAction[i]).toBe(
          keccak256(packCardIdsBE(expectedVisible)),
        );
        if (c.actions[i]!.kind === 'hit') {
          expectedVisible.push(c.draw[hitOffset]!);
          hitOffset += 1;
        }
      }
    }
  });

  it('matches viem abi.encode for computeActionStructHash and lowercases address in formatRevealMessage', () => {
    const escrow = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01' as ViemHex;
    const vHash = visibleCardsHash([12, 45, 78, 91, 104]);

    for (const kind of ['stand', 'hit'] as const) {
      const actual = computeActionStructHash({
        chainId: 31337,
        escrowAddress: escrow,
        matchId: '1000000000007',
        nonce: 2,
        seat: 1,
        kind,
        visibleCardsHash: vHash,
      });

      const expected = keccak256(
        encodeAbiParameters(
          parseAbiParameters('bytes32, uint256, address, uint256, uint32, uint8, uint8, bytes32'),
          [
            stringToHex('freebj.pvp.action.v1', { size: 32 }),
            31337n,
            escrow.toLowerCase() as ViemHex,
            1000000000007n,
            2,
            1,
            kind === 'stand' ? 0 : 1,
            vHash,
          ],
        ),
      );
      expect(actual).toBe(expected);
    }

    expect(formatRevealMessage(31337, escrow, 42)).toBe(
      'freebj:pvp:seed:31337:0xabcdef0123456789abcdef0123456789abcdef01:42',
    );
  });
});

describe('PvP validation and rule rejections (PvpError)', () => {
  it('rejects hitting on 21 or more, wrong seat turns, extra actions, and actions on dealer peek', () => {
    const fixture = loadFixture();
    const byName = new Map(fixture.cases.map((c) => [c.name, c]));

    const newerBj = byName.get('newer-blackjack-older-win')!;
    expect(() =>
      playPvp({ ...newerBj, actions: [{ seat: 0, kind: 'hit' }] }),
    ).toThrow(PvpError);

    const hitTo21 = byName.get('hit-to-21-then-stand')!;
    const hitIdx = hitTo21.actions.findIndex((action, idx) => {
      if (action.seat !== 0 || action.kind !== 'hit') return false;
      const partial = playPvp({
        ...hitTo21,
        actions: hitTo21.actions.slice(0, idx + 1),
      });
      return partial.seat0.total === 21;
    });
    expect(hitIdx).toBeGreaterThanOrEqual(0);
    expect(() =>
      playPvp({
        ...hitTo21,
        actions: [...hitTo21.actions.slice(0, hitIdx + 1), { seat: 0, kind: 'hit' }],
      }),
    ).toThrow(PvpError);

    const normal = byName.get('newer-wins-older-loses')!;
    expect(() =>
      playPvp({ ...normal, actions: [{ seat: 1, kind: 'stand' }] }),
    ).toThrow(PvpError);

    expect(() =>
      playPvp({
        ...normal,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 0, kind: 'stand' },
        ],
      }),
    ).toThrow(PvpError);

    expect(() =>
      playPvp({
        ...normal,
        actions: [...normal.actions, { seat: 1, kind: 'stand' }],
      }),
    ).toThrow(PvpError);

    const dealerPeek = byName.get('dealer-peeks-blackjack')!;
    expect(() =>
      playPvp({ ...dealerPeek, actions: [{ seat: 0, kind: 'stand' }] }),
    ).toThrow(PvpError);
    expect(() =>
      playPvp({ ...dealerPeek, actions: [{ seat: 0, kind: 'hit' }] }),
    ).toThrow(PvpError);
  });

  it('rejects malformed signatures, matchIds, card IDs, action hashes, reveal inputs, and playPvp payloads with PvpError', () => {
    const validSig = `0x${'11'.repeat(65)}`;
    const validEscrow = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
    const validVHash = visibleCardsHash([12, 45, 78, 91, 104]);

    for (const badSig of ['', '11'.repeat(65), `0x${'11'.repeat(64)}`, `0x${'11'.repeat(66)}`, `0x${'zz'.repeat(65)}`]) {
      expect(() => shuffleShoeIds('1', badSig, validSig)).toThrow(PvpError);
      expect(() => shuffleShoeIds('1', validSig, badSig)).toThrow(PvpError);
    }

    for (const badMatchId of ['', '-1', '01', '0x1', '1.5', (1n << 256n).toString()]) {
      expect(() => shuffleShoeIds(badMatchId, validSig, validSig)).toThrow(PvpError);
      expect(() =>
        computeActionStructHash({
          chainId: 31337,
          escrowAddress: validEscrow,
          matchId: badMatchId,
          nonce: 0,
          seat: 0,
          kind: 'stand',
          visibleCardsHash: validVHash,
        }),
      ).toThrow(PvpError);
    }

    for (const badCardId of [-1, 312, 1.5, Number.NaN]) {
      expect(() => cardFromId(badCardId)).toThrow(PvpError);
      expect(() => visibleCardsHash([badCardId])).toThrow(PvpError);
    }

    for (const badNonce of [-1, 1.5, 2 ** 32]) {
      expect(() =>
        computeActionStructHash({
          chainId: 31337,
          escrowAddress: validEscrow,
          matchId: '1',
          nonce: badNonce,
          seat: 0,
          kind: 'stand',
          visibleCardsHash: validVHash,
        }),
      ).toThrow(PvpError);
    }

    for (const badEscrow of [
      '',
      '0x1234',
      'AbCdEf0123456789aBcDeF0123456789AbCdEf01',
      `0x${'11'.repeat(19)}`,
      `0x${'11'.repeat(21)}`,
      `0x${'zz'.repeat(20)}`,
    ]) {
      expect(() =>
        computeActionStructHash({
          chainId: 31337,
          escrowAddress: badEscrow,
          matchId: '1',
          nonce: 0,
          seat: 0,
          kind: 'stand',
          visibleCardsHash: validVHash,
        }),
      ).toThrow(PvpError);
      expect(() => formatRevealMessage(31337, badEscrow, 1)).toThrow(PvpError);
    }

    for (const badSeat of [-1, 2, '0']) {
      expect(() =>
        computeActionStructHash({
          chainId: 31337,
          escrowAddress: validEscrow,
          matchId: '1',
          nonce: 0,
          seat: badSeat as never,
          kind: 'stand',
          visibleCardsHash: validVHash,
        }),
      ).toThrow(PvpError);
    }

    for (const badKind of ['', 'double', 'split', 0]) {
      expect(() =>
        computeActionStructHash({
          chainId: 31337,
          escrowAddress: validEscrow,
          matchId: '1',
          nonce: 0,
          seat: 0,
          kind: badKind as never,
          visibleCardsHash: validVHash,
        }),
      ).toThrow(PvpError);
    }

    for (const badVHash of ['', '0x1234', `0x${'11'.repeat(31)}`, `0x${'zz'.repeat(32)}`]) {
      expect(() =>
        computeActionStructHash({
          chainId: 31337,
          escrowAddress: validEscrow,
          matchId: '1',
          nonce: 0,
          seat: 0,
          kind: 'hit',
          visibleCardsHash: badVHash,
        }),
      ).toThrow(PvpError);
    }

    for (const badUint of [-1, '01', '0x1', 1.5]) {
      expect(() => formatRevealMessage(badUint, validEscrow, 1)).toThrow(PvpError);
      expect(() => formatRevealMessage(31337, validEscrow, badUint)).toThrow(PvpError);
      expect(() =>
        computeActionStructHash({
          chainId: badUint,
          escrowAddress: validEscrow,
          matchId: '1',
          nonce: 0,
          seat: 0,
          kind: 'stand',
          visibleCardsHash: validVHash,
        }),
      ).toThrow(PvpError);
    }

    expect(() => playPvp(null as never)).toThrow(PvpError);
    expect(() =>
      playPvp({
        matchId: '1',
        sigNewer: validSig,
        sigOlder: validSig,
        actions: null as never,
      }),
    ).toThrow(PvpError);
    expect(() =>
      playPvp({
        matchId: '1',
        sigNewer: validSig,
        sigOlder: validSig,
        actions: [undefined as never],
      }),
    ).toThrow(PvpError);
    expect(() =>
      playPvp({
        matchId: '1',
        sigNewer: validSig,
        sigOlder: validSig,
        actions: [{ seat: 2 as never, kind: 'stand' }],
      }),
    ).toThrow(PvpError);
    expect(() =>
      playPvp({
        matchId: '1',
        sigNewer: validSig,
        sigOlder: validSig,
        actions: [{ seat: 0, kind: 'double' as never }],
      }),
    ).toThrow(PvpError);
  });
});

describe('PvP game module purity', () => {
  it('contains zero node:*, viem, or ./shoe.ts imports in src/game/keccak.ts and src/game/pvp.ts', () => {
    const keccakSrc = readFileSync(new URL('../src/game/keccak.ts', import.meta.url), 'utf8');
    const pvpSrc = readFileSync(new URL('../src/game/pvp.ts', import.meta.url), 'utf8');

    for (const src of [keccakSrc, pvpSrc]) {
      expect(src).not.toMatch(/from\s+['"]node:/);
      expect(src).not.toMatch(/from\s+['"]viem['"]/);
      expect(src).not.toMatch(/from\s+['"]\.\/shoe/);
    }
  });
});

describe('PvP Tier 5 white-box adversarial edge cases', () => {
  it('handles empty visibleCardsHash, canonical 0 matchId, uint32 max nonce, uint256 max matchId, and bigint inputs', () => {
    expect(visibleCardsHash([])).toBe(keccak256(new Uint8Array(0)));

    const escrow = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01' as ViemHex;
    const upperVHash = visibleCardsHash([0, 311]).toUpperCase().replace('0X', '0x');
    const maxUint256 = ((1n << 256n) - 1n).toString(10);

    const hashZero = computeActionStructHash({
      chainId: 0n,
      escrowAddress: escrow,
      matchId: '0',
      nonce: 0,
      seat: 0,
      kind: 'stand',
      visibleCardsHash: upperVHash,
    });
    const expectedZero = keccak256(
      encodeAbiParameters(
        parseAbiParameters('bytes32, uint256, address, uint256, uint32, uint8, uint8, bytes32'),
        [
          stringToHex('freebj.pvp.action.v1', { size: 32 }),
          0n,
          escrow.toLowerCase() as ViemHex,
          0n,
          0,
          0,
          0,
          upperVHash.toLowerCase() as ViemHex,
        ],
      ),
    );
    expect(hashZero).toBe(expectedZero);

    const hashMax = computeActionStructHash({
      chainId: (1n << 256n) - 1n,
      escrowAddress: escrow,
      matchId: maxUint256,
      nonce: 0xffffffff,
      seat: 1,
      kind: 'hit',
      visibleCardsHash: upperVHash,
    });
    const expectedMax = keccak256(
      encodeAbiParameters(
        parseAbiParameters('bytes32, uint256, address, uint256, uint32, uint8, uint8, bytes32'),
        [
          stringToHex('freebj.pvp.action.v1', { size: 32 }),
          (1n << 256n) - 1n,
          escrow.toLowerCase() as ViemHex,
          (1n << 256n) - 1n,
          0xffffffff,
          1,
          1,
          upperVHash.toLowerCase() as ViemHex,
        ],
      ),
    );
    expect(hashMax).toBe(expectedMax);

    expect(formatRevealMessage(0n, escrow, 0n)).toBe(
      'freebj:pvp:seed:0:0xabcdef0123456789abcdef0123456789abcdef01:0',
    );

    // Rejects unsafe integers, out-of-range bigints, non-string matchId, and non-primitive uints
    for (const badUint of [Number.MAX_SAFE_INTEGER + 1, -1n, 1n << 256n, null as never, {} as never]) {
      expect(() => formatRevealMessage(badUint, escrow, 1)).toThrow(PvpError);
      expect(() => formatRevealMessage(31337, escrow, badUint)).toThrow(PvpError);
    }
    expect(() =>
      computeActionStructHash({
        chainId: 31337,
        escrowAddress: escrow,
        matchId: 1 as never,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: upperVHash,
      }),
    ).toThrow(PvpError);
  });

  it('covers dealer natural older-win & double-natural push, dealer bust, Ace soft-to-hard demotion, and Seat 1 21/bust guards', () => {
    // 1. Dealer natural when !seat0.natural && seat1.natural => older
    const dealerNatOlder = findDeterministicHand({
      tag: 't5-dealer-nat-older',
      matchId: '501',
      actions: [],
      prefixCount: 6,
      prefilter: (d) =>
        handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total === 21 &&
        handTotal([cardFromId(d[0]!), cardFromId(d[3]!)]).total !== 21 &&
        handTotal([cardFromId(d[1]!), cardFromId(d[4]!)]).total === 21,
      matches: (p) =>
        p.done &&
        p.dealer.natural &&
        !p.seat0.natural &&
        p.seat1.natural &&
        p.seat0.rank === 'lose' &&
        p.seat1.rank === 'push' &&
        p.result === 'older',
    });
    expect(dealerNatOlder.played.result).toBe('older');

    // 2. Dealer natural when both seats natural => push
    const dealerNatBoth = findDeterministicHand({
      tag: 't5-dealer-nat-both',
      matchId: '502',
      actions: [],
      prefixCount: 6,
      prefilter: (d) =>
        handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total === 21 &&
        handTotal([cardFromId(d[0]!), cardFromId(d[3]!)]).total === 21 &&
        handTotal([cardFromId(d[1]!), cardFromId(d[4]!)]).total === 21,
      matches: (p) =>
        p.done &&
        p.dealer.natural &&
        p.seat0.rank === 'push' &&
        p.seat1.rank === 'push' &&
        p.result === 'push',
    });
    expect(dealerNatBoth.played.result).toBe('push');

    // 3. Dealer hits <17 and busts (dealer.busted === true)
    const dealerBusts = findDeterministicHand({
      tag: 't5-dealer-busts',
      matchId: '503',
      actions: [
        { seat: 0, kind: 'stand' },
        { seat: 1, kind: 'stand' },
      ],
      prefixCount: 7,
      prefilter: (d) => {
        const d2 = handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total;
        const d3 = handTotal([cardFromId(d[2]!), cardFromId(d[5]!), cardFromId(d[6]!)]).total;
        return d2 < 17 && d3 > 21;
      },
      matches: (p) => p.done && p.dealer.busted && p.dealer.total > 21 && p.dealer.cards.length === 3,
    });
    expect(dealerBusts.played.dealer.busted).toBe(true);

    // 4. Seat 0 soft hand demotes Ace on hit then stands <= 21
    const seat0SoftDemote = findDeterministicHand({
      tag: 't5-seat0-soft-demote',
      matchId: '504',
      actions: [
        { seat: 0, kind: 'hit' },
        { seat: 0, kind: 'stand' },
        { seat: 1, kind: 'stand' },
      ],
      prefixCount: 7,
      prefilter: (d) => {
        const s0Initial = handTotal([cardFromId(d[0]!), cardFromId(d[3]!)]);
        const s0After = handTotal([cardFromId(d[0]!), cardFromId(d[3]!), cardFromId(d[6]!)]);
        const dInitial = handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total;
        return dInitial !== 21 && s0Initial.soft && s0Initial.total < 21 && !s0After.soft && s0After.total <= 21;
      },
      matches: (p) => p.done && !p.seat0.soft && !p.seat0.busted,
    });
    expect(seat0SoftDemote.played.seat0.soft).toBe(false);

    // 5. Dealer soft hand demotes Ace (A+x -> < 17 -> hits again)
    const dealerSoftDemote = findDeterministicHand({
      tag: 't5-dealer-soft-demote',
      matchId: '507',
      actions: [
        { seat: 0, kind: 'stand' },
        { seat: 1, kind: 'stand' },
      ],
      prefixCount: 7,
      prefilter: (d) => {
        const dInit = handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]);
        const d3 = handTotal([cardFromId(d[2]!), cardFromId(d[5]!), cardFromId(d[6]!)]);
        return dInit.soft && dInit.total < 17 && !d3.soft && d3.total < 17;
      },
      matches: (p) => p.done && p.dealer.cards.length >= 4 && !p.dealer.soft,
    });
    expect(dealerSoftDemote.played.dealer.cards.length).toBeGreaterThanOrEqual(4);

    // 6. Seat 1 dealt 21 rejects hit, and Seat 1 hit-bust rejects trailing action
    const seat1Dealt21 = findDeterministicHand({
      tag: 't5-seat1-bj',
      matchId: '505',
      actions: [
        { seat: 0, kind: 'stand' },
        { seat: 1, kind: 'stand' },
      ],
      prefixCount: 6,
      prefilter: (d) =>
        handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total !== 21 &&
        handTotal([cardFromId(d[1]!), cardFromId(d[4]!)]).total === 21,
      matches: (p) => p.done && p.seat1.natural && p.seat1.total === 21,
    });
    expect(() =>
      playPvp({
        matchId: '505',
        sigNewer: seat1Dealt21.sigNewer,
        sigOlder: seat1Dealt21.sigOlder,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'hit' },
        ],
      }),
    ).toThrow(PvpError);

    const seat1Bust = findDeterministicHand({
      tag: 't5-seat1-bust',
      matchId: '506',
      actions: [
        { seat: 0, kind: 'stand' },
        { seat: 1, kind: 'hit' },
      ],
      prefixCount: 7,
      prefilter: (d) => {
        const dInit = handTotal([cardFromId(d[2]!), cardFromId(d[5]!)]).total;
        const s1Init = handTotal([cardFromId(d[1]!), cardFromId(d[4]!)]).total;
        const s1After = handTotal([cardFromId(d[1]!), cardFromId(d[4]!), cardFromId(d[6]!)]).total;
        return dInit !== 21 && s1Init < 21 && s1After > 21;
      },
      matches: (p) => p.done && p.seat1.busted,
    });
    expect(() =>
      playPvp({
        matchId: '506',
        sigNewer: seat1Bust.sigNewer,
        sigOlder: seat1Bust.sigOlder,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'hit' },
          { seat: 1, kind: 'stand' },
        ],
      }),
    ).toThrow(PvpError);

    // 7. toPvpPublicState deep-clone isolation
    const originalRank = seat1Dealt21.played.seat0.cards[0]!.rank;
    const pub = toPvpPublicState(seat1Dealt21.played);
    pub.seat0.cards[0]!.rank = originalRank === 'A' ? 'K' : 'A';
    pub.visibleCardIds.push(999);
    expect(seat1Dealt21.played.currentVisibleCardIds).not.toContain(999);
    expect(seat1Dealt21.played.seat0.cards[0]!.rank).toBe(originalRank);
    expect(seat1Dealt21.played.seat0.cards[0]!.id).toBe(seat1Dealt21.played.draw[0]);
  }, 20_000);
});
