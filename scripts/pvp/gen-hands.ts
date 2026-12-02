import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handTotal } from '../../src/game/cards.ts';
import {
  bytesToBigIntBE,
  bytesToHex,
  concatBytes,
  hexToBytes,
  keccak256Bytes,
  uint256ToBytesBE,
  utf8ToBytes,
  type Hex,
} from '../../src/game/keccak.ts';
import {
  cardFromId,
  playPvp,
  PvpError,
  PVP_SHOE_SIZE,
  type PvpActionInput,
  type PvpPlayResult,
  type PvpResult,
} from '../../src/game/pvp.ts';

interface FixtureCase {
  actions: PvpActionInput[];
  draw: number[];
  matchId: string;
  name: string;
  result: PvpResult;
  sigNewer: Hex;
  sigOlder: Hex;
}

interface HandsFixture {
  cases: FixtureCase[];
  version: number;
}

interface CaseSpec {
  name: string;
  matchId: string;
  actions: PvpActionInput[];
  prefilterInitial6: (initial6: readonly number[]) => boolean;
  matchesPlayed: (played: PvpPlayResult, sigNewer: Hex, sigOlder: Hex) => boolean;
}

function makeDeterministicSig(tag: string, counter: number): Hex {
  const part0 = keccak256Bytes(utf8ToBytes(`freebj:pvp:fixture:${tag}:0:${counter}`));
  const part1 = keccak256Bytes(utf8ToBytes(`freebj:pvp:fixture:${tag}:1:${counter}`));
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

function initialHandTotals(initial6: readonly number[]): {
  seat0Total: number;
  seat0Soft: boolean;
  seat1Total: number;
  seat1Soft: boolean;
  dealerTotal: number;
  dealerSoft: boolean;
} {
  const s0 = handTotal([cardFromId(initial6[0]!), cardFromId(initial6[3]!)]);
  const s1 = handTotal([cardFromId(initial6[1]!), cardFromId(initial6[4]!)]);
  const dealer = handTotal([cardFromId(initial6[2]!), cardFromId(initial6[5]!)]);
  return {
    seat0Total: s0.total,
    seat0Soft: s0.soft,
    seat1Total: s1.total,
    seat1Soft: s1.soft,
    dealerTotal: dealer.total,
    dealerSoft: dealer.soft,
  };
}

function searchCase(spec: CaseSpec): FixtureCase {
  const matchIdBytes = uint256ToBytesBE(spec.matchId);
  const sigOlder = makeDeterministicSig(`${spec.name}:older`, 0);
  const olderBytes = hexToBytes(sigOlder, 65);

  const maxAttempts = 250_000;
  for (let counter = 0; counter < maxAttempts; counter += 1) {
    const sigNewer = makeDeterministicSig(`${spec.name}:newer`, counter);
    const newerBytes = hexToBytes(sigNewer, 65);
    const initial6 = dealFirstIds(matchIdBytes, newerBytes, olderBytes, 6);
    if (!spec.prefilterInitial6(initial6)) {
      continue;
    }

    let played: PvpPlayResult;
    try {
      played = playPvp({
        matchId: spec.matchId,
        sigNewer,
        sigOlder,
        actions: spec.actions,
      });
    } catch (err) {
      if (err instanceof PvpError) {
        continue;
      }
      throw err;
    }
    if (!played.done || played.result === null) {
      continue;
    }
    if (!spec.matchesPlayed(played, sigNewer, sigOlder)) {
      continue;
    }

    return {
      actions: spec.actions.map((a) => ({ kind: a.kind, seat: a.seat })),
      draw: played.draw,
      matchId: spec.matchId,
      name: spec.name,
      result: played.result,
      sigNewer,
      sigOlder,
    };
  }

  throw new Error(`Exhausted ${maxAttempts} attempts searching for case "${spec.name}"`);
}

function sortKeysAlphabetically(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysAlphabetically);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortKeysAlphabetically(record[key]);
    }
    return sorted;
  }
  return value;
}

const CASE_SPECS: readonly CaseSpec[] = [
  {
    name: 'newer-wins-older-loses',
    matchId: '1',
    actions: [
      { seat: 0, kind: 'stand' },
      { seat: 1, kind: 'stand' },
    ],
    prefilterInitial6: (initial6) => {
      const t = initialHandTotals(initial6);
      return t.dealerTotal !== 21 && t.seat0Total !== 21 && t.seat1Total !== 21;
    },
    matchesPlayed: (played) =>
      played.seat0.rank === 'win' &&
      played.seat1.rank === 'lose' &&
      played.result === 'newer',
  },
  {
    name: 'equal-ranks-push',
    matchId: '2',
    actions: [
      { seat: 0, kind: 'stand' },
      { seat: 1, kind: 'stand' },
    ],
    prefilterInitial6: (initial6) => {
      const t = initialHandTotals(initial6);
      return (
        t.dealerTotal !== 21 &&
        t.seat0Total !== 21 &&
        t.seat1Total !== 21 &&
        t.seat0Total !== t.seat1Total
      );
    },
    matchesPlayed: (played) =>
      played.seat0.rank === 'win' &&
      played.seat1.rank === 'win' &&
      played.seat0.total !== played.seat1.total &&
      played.result === 'push',
  },
  {
    name: 'newer-blackjack-older-win',
    matchId: '3',
    actions: [
      { seat: 0, kind: 'stand' },
      { seat: 1, kind: 'stand' },
    ],
    prefilterInitial6: (initial6) => {
      const t = initialHandTotals(initial6);
      return t.dealerTotal !== 21 && t.seat0Total === 21 && t.seat1Total !== 21;
    },
    matchesPlayed: (played) =>
      played.seat0.natural &&
      played.seat0.rank === 'blackjack' &&
      !played.seat1.natural &&
      played.seat1.rank === 'win' &&
      played.result === 'newer',
  },
  {
    name: 'both-bust',
    matchId: '4',
    actions: [
      { seat: 0, kind: 'hit' },
      { seat: 1, kind: 'hit' },
    ],
    prefilterInitial6: (initial6) => {
      const t = initialHandTotals(initial6);
      return (
        t.dealerTotal < 17 &&
        t.seat0Total >= 12 &&
        t.seat0Total <= 20 &&
        t.seat1Total >= 12 &&
        t.seat1Total <= 20
      );
    },
    matchesPlayed: (played) =>
      played.seat0.busted &&
      played.seat1.busted &&
      played.seat0.rank === 'lose' &&
      played.seat1.rank === 'lose' &&
      played.dealer.cards.length >= 3 &&
      played.dealer.total >= 17 &&
      played.result === 'push',
  },
  {
    name: 'dealer-peeks-blackjack',
    matchId: '5',
    actions: [],
    prefilterInitial6: (initial6) => {
      const t = initialHandTotals(initial6);
      return t.dealerTotal === 21 && t.seat0Total !== 21 && t.seat1Total !== 21;
    },
    matchesPlayed: (played) =>
      played.dealer.natural &&
      played.draw.length === 6 &&
      played.seat0.rank === 'lose' &&
      played.seat1.rank === 'lose' &&
      played.result === 'push',
  },
  {
    name: 'hit-busts-seat',
    matchId: '6',
    actions: [
      { seat: 0, kind: 'hit' },
      { seat: 1, kind: 'stand' },
    ],
    prefilterInitial6: (initial6) => {
      const t = initialHandTotals(initial6);
      return (
        t.dealerTotal !== 21 &&
        t.seat0Total >= 12 &&
        t.seat0Total <= 20 &&
        t.seat1Total !== 21
      );
    },
    matchesPlayed: (played) =>
      played.seat0.busted &&
      !played.seat0.stood &&
      played.seat1.rank === 'win' &&
      played.result === 'older',
  },
  {
    name: 'dealer-stands-soft-17',
    matchId: '7',
    actions: [
      { seat: 0, kind: 'stand' },
      { seat: 1, kind: 'stand' },
    ],
    prefilterInitial6: (initial6) => {
      const t = initialHandTotals(initial6);
      return t.dealerTotal === 17 && t.dealerSoft && t.seat0Total !== 21 && t.seat1Total !== 21;
    },
    matchesPlayed: (played) =>
      played.dealer.cards.length === 2 &&
      played.dealer.total === 17 &&
      played.dealer.soft &&
      !played.dealer.natural,
  },
  {
    name: 'hit-to-21-then-stand',
    matchId: '8',
    actions: [
      { seat: 0, kind: 'hit' },
      { seat: 0, kind: 'stand' },
      { seat: 1, kind: 'stand' },
    ],
    prefilterInitial6: (initial6) => {
      const t = initialHandTotals(initial6);
      return t.dealerTotal !== 21 && t.seat0Total < 21 && t.seat1Total !== 21;
    },
    matchesPlayed: (played, sigNewer, sigOlder) => {
      const afterFirstHit = playPvp({
        matchId: '8',
        sigNewer,
        sigOlder,
        actions: [{ seat: 0, kind: 'hit' }],
      });
      return (
        afterFirstHit.seat0.total === 21 &&
        played.seat0.total === 21 &&
        !played.seat0.natural &&
        played.seat0.stood &&
        played.result === 'newer'
      );
    },
  },
];

function main(): void {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '../..');
  const outPath = resolve(repoRoot, 'fixtures/pvp/hands.json');

  const cases = CASE_SPECS.map(searchCase);
  const fixture: HandsFixture = {
    cases,
    version: 1,
  };

  const sorted = sortKeysAlphabetically(fixture);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
  console.log(`Generated ${cases.length} PvP fixture cases at ${outPath}`);
}

main();
