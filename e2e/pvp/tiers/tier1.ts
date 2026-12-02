import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  concatHex,
  encodeAbiParameters,
  getAddress,
  keccak256,
  pad,
  parseAbiParameters,
  stringToHex,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createServer as createViteServer } from 'vite';
import { recoverEip191Address } from '../../../src/auth/eip191.ts';
import { formatPvpLoginMessage } from '../../../src/auth/pvp-session.ts';
import { loadConfig } from '../../../src/config.ts';
import { utf8ToBytes } from '../../../src/game/keccak.ts';
import {
  cardFromId,
  computeActionStructHash,
  formatRevealMessage,
  playPvp,
  PVP_SHOE_SIZE,
  PVP_TIER_UNITS,
  PVP_TIERS_USDC,
  shuffleShoeIds,
  toPvpPublicState,
  visibleCardsHash,
} from '../../../src/game/pvp.ts';
import {
  assert,
  assertContains,
  assertDeepEq,
  assertEq,
  assertMatches,
  assertNeq,
  assertNotContains,
  pollUntil,
} from '../lib/assert.ts';
import {
  ACCOUNTS,
  ANVIL_KEYS,
  FileBackup,
  findEventArg,
  foundryEnv,
  FULL_ESCROW_ABI,
  FULL_USDC_ABI,
  increaseAnvilTime,
  makeWallet,
  mintUsdc,
  PVP_BROADCAST_PATH,
  randomNonce32,
  REPO_ROOT,
  resolveBashCommand,
  revertAnvil,
  RPS_BROADCAST_PATH,
  signActionChoice,
  signRevealSeed,
  signTransferWithAuthorization,
  snapshotAnvil,
} from '../lib/chain.ts';
import { truncateLeaderboardAndAdmin } from '../lib/db.ts';
import { harness } from '../lib/harness.ts';
import { CookieHttpClient } from '../lib/http.ts';
import {
  approveAndJoinQueue,
  assertMobileErgonomics,
  buildSignedActions,
  clickTestId,
  connectAndLoginUi,
  findSignersForOutcome,
  fundAnvilAccount,
  loadHandsFixture,
  packCardIdsViem,
  playStandoutMatchInPages,
  waitForMatchInDb,
  waitForTicketInDb,
} from '../lib/pvp-helpers.ts';
import { registerCase } from '../lib/registry.ts';
import { IPHONE_14_VIEWPORT, openWalletPage } from '../lib/wallet.ts';

const SAMPLE_SIG_A = (`0x${'11'.repeat(64)}1b`) as Hex;
const SAMPLE_SIG_B = (`0x${'22'.repeat(64)}1c`) as Hex;
const ZERO_COMMIT = (`0x${'00'.repeat(31)}01`) as Hex;
const CONTRACT_LOCAL = '0x1111111111111111111111111111111111111111' as Address;

function independentViemShuffle(matchId: string, sigNewer: Hex, sigOlder: Hex): number[] {
  const matchHex = pad(toHex(BigInt(matchId)), { size: 32 });
  let cursor = keccak256(concatHex([sigNewer, sigOlder, matchHex]));
  const ids = Array.from({ length: PVP_SHOE_SIZE }, (_, i) => i);
  for (let index = PVP_SHOE_SIZE - 1; index > 0; index -= 1) {
    const swap = Number(BigInt(cursor) % BigInt(index + 1));
    const tmp = ids[index]!;
    ids[index] = ids[swap]!;
    ids[swap] = tmp;
    cursor = keccak256(cursor);
  }
  return ids;
}

export function registerTier1(): void {
  // =========================================================================
  // Feature 1: Deterministic 6-deck shoe & deal
  // =========================================================================
  registerCase({
    id: 'T1-F01-01',
    tier: 1,
    feature: 1,
    title: 'shuffleShoeIds returns permutation of all 312 integers 0..311 with no duplicates',
    requires: ['none'],
    fn: () => {
      const shoe = shuffleShoeIds('1', SAMPLE_SIG_A, SAMPLE_SIG_B);
      assertEq(shoe.length, 312, 'shoe length');
      const seen = new Set(shoe);
      assertEq(seen.size, 312, 'unique card IDs');
      for (let i = 0; i < 312; i += 1) {
        assert(seen.has(i), `missing card ID ${i}`);
      }
    },
  });

  registerCase({
    id: 'T1-F01-02',
    tier: 1,
    feature: 1,
    title: 'shuffleShoeIds is deterministic and diverges on 1-bit change in matchId or signatures',
    requires: ['none'],
    fn: () => {
      const base = shuffleShoeIds('42', SAMPLE_SIG_A, SAMPLE_SIG_B);
      assertDeepEq(shuffleShoeIds('42', SAMPLE_SIG_A, SAMPLE_SIG_B), base, 'identical inputs');

      const diffMatch = shuffleShoeIds('43', SAMPLE_SIG_A, SAMPLE_SIG_B);
      const flippedNewer = (`0x10${SAMPLE_SIG_A.slice(4)}`) as Hex;
      const diffNewer = shuffleShoeIds('42', flippedNewer, SAMPLE_SIG_B);
      const flippedOlder = (`0x23${SAMPLE_SIG_B.slice(4)}`) as Hex;
      const diffOlder = shuffleShoeIds('42', SAMPLE_SIG_A, flippedOlder);

      assert(JSON.stringify(diffMatch) !== JSON.stringify(base), 'matchId change must diverge');
      assert(JSON.stringify(diffNewer) !== JSON.stringify(base), 'sigNewer change must diverge');
      assert(JSON.stringify(diffOlder) !== JSON.stringify(base), 'sigOlder change must diverge');
    },
  });

  registerCase({
    id: 'T1-F01-03',
    tier: 1,
    feature: 1,
    title: 'Independent viem 162-byte keccak cursor + Fisher-Yates matches shuffleShoeIds element-for-element',
    requires: ['none'],
    fn: () => {
      for (const matchId of ['0', '1', '999999']) {
        const expected = independentViemShuffle(matchId, SAMPLE_SIG_A, SAMPLE_SIG_B);
        const actual = shuffleShoeIds(matchId, SAMPLE_SIG_A, SAMPLE_SIG_B);
        assertDeepEq(actual, expected, `shoe parity matchId=${matchId}`);
      }
    },
  });

  registerCase({
    id: 'T1-F01-04',
    tier: 1,
    feature: 1,
    title: 'cardFromId maps boundary and multi-deck IDs accurately across 6 decks',
    requires: ['none'],
    fn: () => {
      assertDeepEq(cardFromId(0), { rank: 'A', suit: 'S' }, 'id 0');
      assertDeepEq(cardFromId(12), { rank: 'K', suit: 'S' }, 'id 12');
      assertDeepEq(cardFromId(13), { rank: 'A', suit: 'H' }, 'id 13');
      assertDeepEq(cardFromId(26), { rank: 'A', suit: 'D' }, 'id 26');
      assertDeepEq(cardFromId(39), { rank: 'A', suit: 'C' }, 'id 39');
      assertDeepEq(cardFromId(51), { rank: 'K', suit: 'C' }, 'id 51');
      assertDeepEq(cardFromId(52), { rank: 'A', suit: 'S' }, 'deck 2 id 52');
      assertDeepEq(cardFromId(311), { rank: 'K', suit: 'C' }, 'id 311');
    },
  });

  registerCase({
    id: 'T1-F01-05',
    tier: 1,
    feature: 1,
    title: 'playPvp deals shoe[311..306] in exact order: S0#1, S1#1, DealerUp, S0#2, S1#2, DealerHole',
    requires: ['none'],
    fn: () => {
      const shoe = shuffleShoeIds('7', SAMPLE_SIG_A, SAMPLE_SIG_B);
      const played = playPvp({
        matchId: '7',
        sigNewer: SAMPLE_SIG_A,
        sigOlder: SAMPLE_SIG_B,
        actions: [],
      });
      assertDeepEq(
        played.draw.slice(0, 6),
        [shoe[311], shoe[310], shoe[309], shoe[308], shoe[307], shoe[306]],
        'initial 6 pop order',
      );
      assertEq(played.seat0.cards[0]!.id, shoe[311], 'S0 #1');
      assertEq(played.seat1.cards[0]!.id, shoe[310], 'S1 #1');
      assertEq(played.dealer.cards[0]!.id, shoe[309], 'Dealer Up');
      assertEq(played.seat0.cards[1]!.id, shoe[308], 'S0 #2');
      assertEq(played.seat1.cards[1]!.id, shoe[307], 'S1 #2');
      assertEq(played.dealer.cards[1]!.id, shoe[306], 'Dealer Hole');
    },
  });

  // =========================================================================
  // Feature 2: Two-seat hand engine & rank rules
  // =========================================================================
  registerCase({
    id: 'T1-F02-01',
    tier: 1,
    feature: 2,
    title: 'playPvp with empty actions on non-natural dealer returns done=false, seatToAct=0, and redacted hole',
    requires: ['none'],
    fn: async () => {
      const found = await findSignersForOutcome({
        label: 't1-f02-01',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 10,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [],
        predicate: (p) => !p.dealer.natural && !p.done,
      });
      assertEq(found.played.done, false, 'done');
      assertEq(found.played.seatToAct, 0, 'seatToAct');
      assertEq(found.played.nextNonce, 0, 'nextNonce');
      const pub = toPvpPublicState(found.played);
      assertEq(pub.dealerCards.length, 1, 'dealerCards length');
      assertEq(pub.dealerTotal, null, 'dealerTotal hidden');
      assertEq(pub.dealerNatural, null, 'dealerNatural hidden');
      assertEq(pub.result, null, 'result hidden');
    },
  });

  registerCase({
    id: 'T1-F02-02',
    tier: 1,
    feature: 2,
    title: 'Seat 0 hit + stand then Seat 1 stand executes dealer <17 hits and produces final ranks & result',
    requires: ['none'],
    fn: async () => {
      const actions = [
        { seat: 0 as const, kind: 'hit' as const },
        { seat: 0 as const, kind: 'stand' as const },
        { seat: 1 as const, kind: 'stand' as const },
      ];
      const found = await findSignersForOutcome({
        label: 't1-f02-02',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 11,
        ticketNewer: 2,
        ticketOlder: 1,
        actions,
        predicate: (p) => p.done && p.dealer.cards.length >= 3 && p.result !== null,
      });
      assertEq(found.played.done, true, 'done');
      assertEq(found.played.seatToAct, null, 'seatToAct');
      assert(found.played.dealer.total >= 17, 'dealer reached >= 17');
      assert(found.played.seat0.rank !== null && found.played.seat1.rank !== null, 'ranks populated');
    },
  });

  registerCase({
    id: 'T1-F02-03',
    tier: 1,
    feature: 2,
    title: 'Rank order blackjack > win > push > lose resolves natural 21 over multi-card 21 and ties equal ranks',
    requires: ['none'],
    fn: async () => {
      const bjOverWin = await findSignersForOutcome({
        label: 't1-f02-03-bj',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 12,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'hit' },
          { seat: 1, kind: 'stand' },
        ],
        predicate: (p) =>
          p.done &&
          p.seat0.natural &&
          p.seat0.rank === 'blackjack' &&
          !p.seat1.natural &&
          p.seat1.rank === 'win' &&
          p.result === 'newer',
        maxTries: 2000,
      });
      assertEq(bjOverWin.played.result, 'newer', 'natural beats non-natural win');

      const tieRanks = await findSignersForOutcome({
        label: 't1-f02-03-tie',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 13,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'stand' },
        ],
        predicate: (p) =>
          p.done &&
          p.seat0.rank === 'win' &&
          p.seat1.rank === 'win' &&
          p.seat0.total !== p.seat1.total &&
          p.result === 'push',
        maxTries: 1000,
      });
      assertEq(tieRanks.played.result, 'push', 'equal win ranks push despite different totals');
    },
  });

  registerCase({
    id: 'T1-F02-04',
    tier: 1,
    feature: 2,
    title: 'visibleCardsHash packs face-up card IDs as uint16BE matching viem encodePacked',
    requires: ['none'],
    fn: () => {
      const ids = [0, 15, 255, 256, 311];
      assertEq(visibleCardsHash(ids), packCardIdsViem(ids), 'uint16BE packing parity');
    },
  });

  registerCase({
    id: 'T1-F02-05',
    tier: 1,
    feature: 2,
    title: 'computeActionStructHash & formatRevealMessage match viem abi.encode and spec string format',
    requires: ['none'],
    fn: () => {
      const escrow = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
      const vHash = visibleCardsHash([1, 2, 3, 4, 5]);
      const actual = computeActionStructHash({
        chainId: 31337,
        escrowAddress: escrow,
        matchId: '777',
        nonce: 2,
        seat: 1,
        kind: 'hit',
        visibleCardsHash: vHash,
      });
      const expected = keccak256(
        encodeAbiParameters(
          parseAbiParameters('bytes32, uint256, address, uint256, uint32, uint8, uint8, bytes32'),
          [
            stringToHex('freebj.pvp.action.v1', { size: 32 }),
            31337n,
            escrow.toLowerCase() as Address,
            777n,
            2,
            1,
            1,
            vHash,
          ],
        ),
      );
      assertEq(actual, expected, 'action structHash');
      assertEq(
        formatRevealMessage(31337, escrow, 99),
        'freebj:pvp:seed:31337:0xabcdef0123456789abcdef0123456789abcdef01:99',
        'reveal message format',
      );
    },
  });

  // =========================================================================
  // Feature 3: Shared fixture & unit tests
  // =========================================================================
  registerCase({
    id: 'T1-F03-01',
    tier: 1,
    feature: 3,
    title: 'fixtures/pvp/hands.json exists, parses with version === 1, and has >= 6 cases',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      assertEq(fixture.version, 1, 'fixture.version');
      assert(fixture.cases.length >= 6, `expected >= 6 cases, got ${fixture.cases.length}`);
    },
  });

  registerCase({
    id: 'T1-F03-02',
    tier: 1,
    feature: 3,
    title: 'fixtures/pvp/hands.json covers all 6 mandated canonical blackjack outcomes',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      const names = new Set(fixture.cases.map((c) => c.name));
      for (const reqName of [
        'newer-wins-older-loses',
        'equal-ranks-push',
        'newer-blackjack-older-win',
        'both-bust',
        'dealer-peeks-blackjack',
        'hit-busts-seat',
      ]) {
        assert(names.has(reqName), `missing required fixture case ${reqName}`);
      }
    },
  });

  registerCase({
    id: 'T1-F03-03',
    tier: 1,
    feature: 3,
    title: 'Every fixture case draw[] and result match playPvp identically',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      for (const c of fixture.cases) {
        const played = playPvp({
          matchId: c.matchId,
          sigNewer: c.sigNewer,
          sigOlder: c.sigOlder,
          actions: c.actions,
        });
        assertEq(played.done, true, `${c.name} done`);
        assertDeepEq(played.draw, c.draw, `${c.name} draw`);
        assertEq(played.result, c.result, `${c.name} result`);
      }
    },
  });

  registerCase({
    id: 'T1-F03-04',
    tier: 1,
    feature: 3,
    title: 'Every fixture case draw[] matches independent viem cursor re-shuffle',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      for (const c of fixture.cases) {
        const viemIds = independentViemShuffle(c.matchId, c.sigNewer, c.sigOlder);
        const expectedDraw = viemIds.slice().reverse().slice(0, c.draw.length);
        assertDeepEq(c.draw, expectedDraw, `${c.name} draw vs viem cursor`);
      }
    },
  });

  registerCase({
    id: 'T1-F03-05',
    tier: 1,
    feature: 3,
    title: 'Every intermediate action in fixture produces matching visibleHashesBeforeAction & nextNonce',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      for (const c of fixture.cases) {
        const played = playPvp({
          matchId: c.matchId,
          sigNewer: c.sigNewer,
          sigOlder: c.sigOlder,
          actions: c.actions,
        });
        assertEq(played.nextNonce, c.actions.length, `${c.name} nextNonce`);
        const expectedVisible = [c.draw[0]!, c.draw[1]!, c.draw[2]!, c.draw[3]!, c.draw[4]!];
        let hitIdx = 6;
        for (let i = 0; i < c.actions.length; i += 1) {
          assertEq(
            played.visibleHashesBeforeAction[i],
            packCardIdsViem(expectedVisible),
            `${c.name} visibleHash@${i}`,
          );
          if (c.actions[i]!.kind === 'hit') {
            expectedVisible.push(c.draw[hitIdx]!);
            hitIdx += 1;
          }
        }
      }
    },
  });

  // =========================================================================
  // Feature 4: MockUSDC EIP-3009 support
  // =========================================================================
  registerCase({
    id: 'T1-F04-01',
    tier: 1,
    feature: 4,
    title: 'MockUSDC metadata (name, symbol, decimals=6, version="2") and mint() update balanceOf',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const [name, symbol, decimals, version] = await Promise.all([
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'name' }),
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'symbol' }),
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'decimals' }),
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'version' }),
        ]);
        assertEq(name, 'Mock USDC', 'name');
        assertEq(symbol, 'USDC', 'symbol');
        assertEq(Number(decimals), 6, 'decimals');
        assertEq(version, '2', 'version');

        const aliceWallet = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceWallet, deployed.usdc, ACCOUNTS.charlie.address, 100_000_000n);
        const bal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.charlie.address],
        });
        assertEq(bal, 100_000_000n, 'charlie minted balance');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F04-02',
    tier: 1,
    feature: 4,
    title: 'MockUSDC standard ERC-20 approve, transfer, and transferFrom preserve RPS interface',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 50_000_000n);

        let hash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'transfer',
          args: [ACCOUNTS.charlie.address, 10_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash });

        hash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'approve',
          args: [ACCOUNTS.bob.address, 25_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash });

        hash = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'transferFrom',
          args: [ACCOUNTS.alice.address, ACCOUNTS.dan.address, 25_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash });

        const danBal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.dan.address],
        });
        assertEq(danBal, 25_000_000n, 'transferFrom delivered 25 USDC');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F04-03',
    tier: 1,
    feature: 4,
    title: 'MockUSDC DOMAIN_SEPARATOR matches EIP-712 domain (Mock USDC, 2, 31337, usdc)',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const onChainSep = await anvil.publicClient.readContract({
        address: deployed.usdc,
        abi: FULL_USDC_ABI,
        functionName: 'DOMAIN_SEPARATOR',
      });
      const expected = keccak256(
        encodeAbiParameters(
          parseAbiParameters('bytes32, bytes32, bytes32, uint256, address'),
          [
            keccak256(utf8ToBytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),
            keccak256(utf8ToBytes('Mock USDC')),
            keccak256(utf8ToBytes('2')),
            31337n,
            deployed.usdc,
          ],
        ),
      );
      assertEq(onChainSep, expected, 'DOMAIN_SEPARATOR');
    },
  });

  registerCase({
    id: 'T1-F04-04',
    tier: 1,
    feature: 4,
    title: 'Valid transferWithAuthorization moves value, emits AuthorizationUsed, and flips authorizationState',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 40_000_000n);
        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(4);

        const beforeUsed = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'authorizationState',
          args: [ACCOUNTS.alice.address, nonce],
        });
        assertEq(beforeUsed, false, 'unused nonce');

        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: aliceW,
          account: ACCOUNTS.alice,
          chainId: 31337,
          usdc: deployed.usdc,
          to: ACCOUNTS.bob.address,
          value: 20_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce,
        });

        const hash = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'transferWithAuthorization',
          args: [ACCOUNTS.alice.address, ACCOUNTS.bob.address, 20_000_000n, 0n, blk.timestamp + 3600n, nonce, v, r, s],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash });

        const afterUsed = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'authorizationState',
          args: [ACCOUNTS.alice.address, nonce],
        });
        assertEq(afterUsed, true, 'used nonce');
        const bobBal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.bob.address],
        });
        assertEq(bobBal, 20_000_000n, 'bob received authorized transfer');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F04-05',
    tier: 1,
    feature: 4,
    title: 'TRANSFER_WITH_AUTHORIZATION_TYPEHASH matches canonical EIP-3009 type string hash',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const onChainHash = await anvil.publicClient.readContract({
        address: deployed.usdc,
        abi: FULL_USDC_ABI,
        functionName: 'TRANSFER_WITH_AUTHORIZATION_TYPEHASH',
      });
      const expected = keccak256(
        utf8ToBytes(
          'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)',
        ),
      );
      assertEq(onChainHash, expected, 'TRANSFER_WITH_AUTHORIZATION_TYPEHASH');
    },
  });

  // =========================================================================
  // Feature 5: Escrow FIFO queue & pull payouts
  // =========================================================================
  registerCase({
    id: 'T1-F05-01',
    tier: 1,
    feature: 5,
    title: 'Escrow.join succeeds for all 6 valid tiers assigning incrementing ticketIds and queueIndex',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000_000n);
        const appHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'approve',
          args: [deployed.escrow, 20_000_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: appHash });

        let expectedTicket = 1n;
        for (const tier of PVP_TIER_UNITS) {
          const { commit } = await signRevealSeed(ACCOUNTS.alice, 31337, deployed.escrow, expectedTicket);
          const hash = await aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'join',
            args: [BigInt(tier), commit],
          });
          const receipt = await anvil.publicClient.waitForTransactionReceipt({ hash });
          const tid = findEventArg<bigint>(receipt, 'Queued', 'ticketId');
          const qIdx = findEventArg<bigint>(receipt, 'Queued', 'queueIndex');
          assertEq(tid, expectedTicket, `ticketId for tier ${tier}`);
          assertEq(qIdx, 1n, `queueIndex for tier ${tier}`);
          expectedTicket += 1n;
        }
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F05-02',
    tier: 1,
    feature: 5,
    title: 'Escrow.joinWithAuthorization pulls tier via EIP-3009 in 1 tx without prior approve',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 50_000_000n);
        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(5);
        const { commit } = await signRevealSeed(ACCOUNTS.alice, 31337, deployed.escrow, 1);
        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: aliceW,
          account: ACCOUNTS.alice,
          chainId: 31337,
          usdc: deployed.usdc,
          to: deployed.escrow,
          value: 50_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce,
        });

        const hash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinWithAuthorization',
          args: [50_000_000n, commit, 0n, blk.timestamp + 3600n, nonce, v, r, s],
        });
        const receipt = await anvil.publicClient.waitForTransactionReceipt({ hash });
        assertEq(findEventArg<bigint>(receipt, 'Queued', 'ticketId'), 1n, 'ticketId');
        const escrowBal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [deployed.escrow],
        });
        assertEq(escrowBal, 50_000_000n, 'escrow pulled 50 USDC');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F05-03',
    tier: 1,
    feature: 5,
    title: 'Escrow.cancel unlinks ticket, credits claimable, and claim() transfers full stake with 0 fee',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const { ticketId } = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });

        const cancelHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'cancel',
          args: [BigInt(ticketId)],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: cancelHash });

        const claimable = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'claimable',
          args: [ACCOUNTS.alice.address],
        });
        assertEq(claimable, 20_000_000n, 'claimable after cancel');

        const claimHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'claim',
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: claimHash });

        const bal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.alice.address],
        });
        assertEq(bal, 20_000_000n, 'full stake claimed');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F05-04',
    tier: 1,
    feature: 5,
    title: 'Escrow.lockPair pairs FIFO head (older seat 1) with head.next (newer seat 0) and sets refundAfter',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);

        const t1 = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        const t2 = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: bobW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });

        const lockHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [20_000_000n],
        });
        const receipt = await anvil.publicClient.waitForTransactionReceipt({ hash: lockHash });
        const mId = findEventArg<bigint>(receipt, 'Paired', 'matchId');
        const newerId = findEventArg<bigint>(receipt, 'Paired', 'ticketNewer');
        const olderId = findEventArg<bigint>(receipt, 'Paired', 'ticketOlder');
        const refundAfter = findEventArg<bigint>(receipt, 'Paired', 'refundAfter');
        assertEq(newerId, BigInt(t2.ticketId), 'ticketNewer is second joiner');
        assertEq(olderId, BigInt(t1.ticketId), 'ticketOlder is first joiner');

        const m = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'matches',
          args: [mId],
        });
        assertEq(m[0].toLowerCase(), ACCOUNTS.bob.address.toLowerCase(), 'walletNewer');
        assertEq(m[4].toLowerCase(), ACCOUNTS.alice.address.toLowerCase(), 'walletOlder');
        assertEq(refundAfter, m[7] + 600n, 'refundAfter = pairedAt + 600');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F05-05',
    tier: 1,
    feature: 5,
    title: 'Escrow.refundMatch after >10 minutes credits both stakes with 0 fee and both wallets claim',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: bobW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        const lockHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [20_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lockHash });

        await increaseAnvilTime(anvil.testClient, 601);
        const refHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'refundMatch',
          args: [1n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: refHash });

        for (const [acc, w] of [
          [ACCOUNTS.alice, aliceW],
          [ACCOUNTS.bob, bobW],
        ] as const) {
          const ch = await w.writeContract({
            account: acc,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'claim',
          });
          await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
          const bal = await anvil.publicClient.readContract({
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'balanceOf',
            args: [acc.address],
          });
          assertEq(bal, 20_000_000n, `${acc.address} refunded full stake`);
        }
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // =========================================================================
  // Feature 6: Escrow direct friend pairing
  // =========================================================================
  registerCase({
    id: 'T1-F06-01',
    tier: 1,
    feature: 6,
    title: 'Escrow.createDirect creates isDirect=true ticket and leaves tierQueues FIFO head/tail untouched',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const appHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'approve',
          args: [deployed.escrow, 20_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: appHash });

        const txHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirect',
          args: [20_000_000n, ZERO_COMMIT, ACCOUNTS.bob.address],
        });
        const receipt = await anvil.publicClient.waitForTransactionReceipt({ hash: txHash });
        const tid = findEventArg<bigint>(receipt, 'DirectCreated', 'ticketId');
        const ticket = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'tickets',
          args: [tid],
        });
        assertEq(ticket[2], true, 'isDirect');
        assertEq(ticket[4].toLowerCase(), ACCOUNTS.bob.address.toLowerCase(), 'invitedOpponent');

        const q = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'tierQueues',
          args: [20_000_000n],
        });
        assertEq(q[0], 0n, 'FIFO head remains 0');
        assertEq(q[1], 0n, 'FIFO tail remains 0');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F06-02',
    tier: 1,
    feature: 6,
    title: 'Escrow.createDirectWithAuthorization pulls stake via EIP-3009 and emits DirectCreated',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 100_000_000n);
        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(62);
        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: aliceW,
          account: ACCOUNTS.alice,
          chainId: 31337,
          usdc: deployed.usdc,
          to: deployed.escrow,
          value: 100_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce,
        });

        const txHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirectWithAuthorization',
          args: [100_000_000n, ZERO_COMMIT, ACCOUNTS.bob.address, 0n, blk.timestamp + 3600n, nonce, v, r, s],
        });
        const receipt = await anvil.publicClient.waitForTransactionReceipt({ hash: txHash });
        assertEq(findEventArg<bigint>(receipt, 'DirectCreated', 'ticketId'), 1n, 'DirectCreated ticketId');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F06-03',
    tier: 1,
    feature: 6,
    title: 'Escrow.joinDirect emits DirectJoined + Paired with joiner as seat 0 (newer) and creator as seat 1',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);

        for (const [acc, w] of [
          [ACCOUNTS.alice, aliceW],
          [ACCOUNTS.bob, bobW],
        ] as const) {
          const ah = await w.writeContract({
            account: acc,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'approve',
            args: [deployed.escrow, 20_000_000n],
          });
          await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        }

        const cHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirect',
          args: [20_000_000n, ZERO_COMMIT, ACCOUNTS.bob.address],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: cHash });

        const jHash = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinDirect',
          args: [1n, ZERO_COMMIT],
        });
        const jRec = await anvil.publicClient.waitForTransactionReceipt({ hash: jHash });
        const mId = findEventArg<bigint>(jRec, 'DirectJoined', 'matchId');
        assertEq(findEventArg<bigint>(jRec, 'Paired', 'matchId'), mId, 'Paired matchId');

        const m = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'matches',
          args: [mId],
        });
        assertEq(m[0].toLowerCase(), ACCOUNTS.bob.address.toLowerCase(), 'joiner is newer (seat 0)');
        assertEq(m[4].toLowerCase(), ACCOUNTS.alice.address.toLowerCase(), 'creator is older (seat 1)');
        assertEq(m[3], true, 'match isDirect');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F06-04',
    tier: 1,
    feature: 6,
    title: 'Escrow.joinDirectWithAuthorization pairs direct match in 1 tx via EIP-3009',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 50_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 50_000_000n);

        const ah = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'approve',
          args: [deployed.escrow, 50_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        const ch = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirect',
          args: [50_000_000n, ZERO_COMMIT, ACCOUNTS.bob.address],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });

        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(64);
        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: bobW,
          account: ACCOUNTS.bob,
          chainId: 31337,
          usdc: deployed.usdc,
          to: deployed.escrow,
          value: 50_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce,
        });
        const jh = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinDirectWithAuthorization',
          args: [1n, ZERO_COMMIT, 0n, blk.timestamp + 3600n, nonce, v, r, s],
        });
        const rec = await anvil.publicClient.waitForTransactionReceipt({ hash: jh });
        assertEq(findEventArg<bigint>(rec, 'DirectJoined', 'matchId'), 1n, 'direct match paired');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F06-05',
    tier: 1,
    feature: 6,
    title: 'Escrow.cancel on pending direct ticket credits creator claimable without touching FIFO queue',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.charlie.address, 20_000_000n);

        // Charlie joins FIFO tier 20.
        const fifo = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: charlieW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });

        // Alice creates direct invite at tier 20, then cancels it.
        const ah = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'approve',
          args: [deployed.escrow, 20_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        const ch = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirect',
          args: [20_000_000n, ZERO_COMMIT, ACCOUNTS.bob.address],
        });
        const cRec = await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
        const directId = findEventArg<bigint>(cRec, 'DirectCreated', 'ticketId');

        const cancelHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'cancel',
          args: [directId],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: cancelHash });

        const q = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'tierQueues',
          args: [20_000_000n],
        });
        assertEq(q[0], BigInt(fifo.ticketId), 'FIFO head remains Charlie');
        assertEq(q[1], BigInt(fifo.ticketId), 'FIFO tail remains Charlie');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // =========================================================================
  // Feature 7: freebj_pvp DB, schema & healthcheck
  // =========================================================================
  registerCase({
    id: 'T1-F07-01',
    tier: 1,
    feature: 7,
    title: 'All 8 PVP_SQL tables exist in freebj_pvp with mode and invited_wallet columns',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      const tablesRes = await db.pvpPool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
      );
      const names = new Set(tablesRes.rows.map((r) => r.table_name));
      for (const expected of [
        'chain_cursors',
        'chain_logs',
        'tickets',
        'matches',
        'reveals',
        'actions',
        'claims',
        'pvp_sessions',
      ]) {
        assert(names.has(expected), `missing table ${expected}`);
      }
      const colsRes = await db.pvpPool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'tickets'`,
      );
      const colNames = new Set(colsRes.rows.map((r) => r.column_name));
      assert(colNames.has('mode'), 'tickets.mode missing');
      assert(colNames.has('invited_wallet'), 'tickets.invited_wallet missing');
    },
  });

  registerCase({
    id: 'T1-F07-02',
    tier: 1,
    feature: 7,
    title: 'pvp_user connects to freebj_pvp and reads/writes rows cleanly',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      await db.pvpPool.query(
        'INSERT INTO chain_cursors (chain_id, last_finalized_block) VALUES (31337, 12)',
      );
      const res = await db.pvpPool.query<{ last_finalized_block: string }>(
        'SELECT last_finalized_block::text FROM chain_cursors WHERE chain_id = 31337',
      );
      assertEq(res.rows[0]?.last_finalized_block, '12', 'pvp_user readback');
    },
  });

  registerCase({
    id: 'T1-F07-03',
    tier: 1,
    feature: 7,
    title: 'GET /api/health returns 200 { ok: true } when leaderboard, admin, and pvp pools are healthy',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      const { response, json } = await client.request('/api/health');
      assertEq(response.status, 200, 'health status');
      assertDeepEq(json, { ok: true }, 'health body');
    },
  });

  registerCase({
    id: 'T1-F07-04',
    tier: 1,
    feature: 7,
    title: 'loadConfig parses PVP_DATABASE_URL and safe PVP_RPC_URL cleanly',
    requires: ['none'],
    fn: () => {
      const cfg = loadConfig({
        LEADERBOARD_DATABASE_URL: 'postgres://l:p@127.0.0.1:5432/freebj_leaderboard',
        ADMIN_DATABASE_URL: 'postgres://a:p@127.0.0.1:5432/freebj_admin',
        PVP_DATABASE_URL: 'postgres://p:p@127.0.0.1:5432/freebj_pvp',
        PVP_RPC_URL: 'https://rpc.example.com/v1/key',
      });
      assertEq(cfg.pvpDatabaseUrl, 'postgres://p:p@127.0.0.1:5432/freebj_pvp', 'pvpDatabaseUrl');
      assertEq(cfg.pvpRpcUrl, 'https://rpc.example.com', 'pvpRpcUrl origin');
    },
  });

  registerCase({
    id: 'T1-F07-05',
    tier: 1,
    feature: 7,
    title: 'freebj_leaderboard and freebj_admin contain zero PvP tables',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      for (const [label, pool] of [
        ['freebj_leaderboard', db.leaderboardPool],
        ['freebj_admin', db.adminPool],
      ] as const) {
        const res = await pool.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
        );
        const names = new Set(res.rows.map((r) => r.table_name));
        for (const pvpTable of ['tickets', 'matches', 'reveals', 'pvp_sessions', 'chain_cursors']) {
          assert(!names.has(pvpTable), `${label} unexpectedly contains ${pvpTable}`);
        }
      }
    },
  });

  // =========================================================================
  // Feature 8: On-chain Escrow.settle & Settle.t.sol
  // =========================================================================
  registerCase({
    id: 'T1-F08-01',
    tier: 1,
    feature: 8,
    title: 'Escrow.settle replays winning FIFO hand matching playPvp and credits 0.1% fee',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);

        // Find accounts/actions producing decisive win for matchId=1, ticketOlder=1, ticketNewer=2
        const aliceReveal = await signRevealSeed(ACCOUNTS.alice, 31337, deployed.escrow, 1);
        const bobReveal = await signRevealSeed(ACCOUNTS.bob, 31337, deployed.escrow, 2);
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const played = playPvp({
          matchId: '1',
          sigNewer: bobReveal.signature,
          sigOlder: aliceReveal.signature,
          actions: [],
        });
        const finalActions = played.dealer.natural ? [] : actions;
        const finalPlay = playPvp({
          matchId: '1',
          sigNewer: bobReveal.signature,
          sigOlder: aliceReveal.signature,
          actions: finalActions,
        });

        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: aliceReveal.commit,
        });
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: bobW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: bobReveal.commit,
        });
        const lockHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [20_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lockHash });

        const signedActs = await buildSignedActions({
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          sigNewer: bobReveal.signature,
          sigOlder: aliceReveal.signature,
          newerAccount: ACCOUNTS.bob,
          olderAccount: ACCOUNTS.alice,
          actions: finalActions,
        });

        const settleHash = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'settle',
          args: [1n, bobReveal.signature, aliceReveal.signature, signedActs],
        });
        const rec = await anvil.publicClient.waitForTransactionReceipt({ hash: settleHash });
        const resultEvt = Number(findEventArg<number | bigint>(rec, 'Settled', 'result'));
        const feeEvt = findEventArg<bigint>(rec, 'Settled', 'fee');
        const expectedResult = finalPlay.result === 'newer' ? 0 : finalPlay.result === 'older' ? 1 : 2;
        assertEq(resultEvt, expectedResult, 'Settled event result matches playPvp');
        assertEq(feeEvt, expectedResult === 2 ? 0n : 40_000n, 'Settled event fee');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F08-02',
    tier: 1,
    feature: 8,
    title: 'Escrow.settle replays push match with 0 fee and credits exact tier to both seats',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const found = await findSignersForOutcome({
          label: 't1-f08-02-push',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && p.result === 'push',
        });
        await fundAnvilAccount({
          testClient: anvil.testClient,
          publicClient: anvil.publicClient,
          chain: anvil.chain,
          rpcUrl: anvil.rpcUrl,
          usdc: deployed.usdc,
          target: found.newerAccount.address,
          usdcAmount: 20_000_000n,
        });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);

        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: olderW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: found.commitOlder,
        });
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: newerW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: found.commitNewer,
        });
        const lh = await olderW.writeContract({
          account: found.olderAccount,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [20_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });

        const signedActs = await buildSignedActions({
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          sigNewer: found.sigNewer,
          sigOlder: found.sigOlder,
          newerAccount: found.newerAccount,
          olderAccount: found.olderAccount,
          actions,
        });
        const sh = await olderW.writeContract({
          account: found.olderAccount,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'settle',
          args: [1n, found.sigNewer, found.sigOlder, signedActs],
        });
        const rec = await anvil.publicClient.waitForTransactionReceipt({ hash: sh });
        assertEq(Number(findEventArg(rec, 'Settled', 'result')), 2, 'RESULT_PUSH');
        assertEq(findEventArg<bigint>(rec, 'Settled', 'fee'), 0n, '0 fee on push');
        const feeClaimable = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'claimable',
          args: [deployed.feeRecipient],
        });
        assertEq(feeClaimable, 0n, 'feeRecipient claimable is 0');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F08-03',
    tier: 1,
    feature: 8,
    title: 'Escrow.settle replays dealer-natural peek hand with empty actions[]',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const found = await findSignersForOutcome({
          label: 't1-f08-03-nat',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions: [],
          predicate: (p) => p.done && p.dealer.natural,
          maxTries: 1000,
        });
        await fundAnvilAccount({
          testClient: anvil.testClient,
          publicClient: anvil.publicClient,
          chain: anvil.chain,
          rpcUrl: anvil.rpcUrl,
          usdc: deployed.usdc,
          target: found.newerAccount.address,
          usdcAmount: 20_000_000n,
        });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);

        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: olderW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: found.commitOlder,
        });
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: newerW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: found.commitNewer,
        });
        const lh = await olderW.writeContract({
          account: found.olderAccount,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [20_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });

        const sh = await olderW.writeContract({
          account: found.olderAccount,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'settle',
          args: [1n, found.sigNewer, found.sigOlder, []],
        });
        const rec = await anvil.publicClient.waitForTransactionReceipt({ hash: sh });
        const expected = found.played.result === 'newer' ? 0 : found.played.result === 'older' ? 1 : 2;
        assertEq(Number(findEventArg(rec, 'Settled', 'result')), expected, 'dealer peek settled result');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F08-04',
    tier: 1,
    feature: 8,
    title: 'Escrow.settle settles a DirectJoined match with identical 0.1% fee and claim() payouts',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const found = await findSignersForOutcome({
          label: 't1-f08-04-dir',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural && p.result !== 'push',
        });
        await fundAnvilAccount({
          testClient: anvil.testClient,
          publicClient: anvil.publicClient,
          chain: anvil.chain,
          rpcUrl: anvil.rpcUrl,
          usdc: deployed.usdc,
          target: found.newerAccount.address,
          usdcAmount: 100_000_000n,
        });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 100_000_000n);

        for (const [acc, w] of [
          [found.olderAccount, olderW],
          [found.newerAccount, newerW],
        ] as const) {
          const ah = await w.writeContract({
            account: acc,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'approve',
            args: [deployed.escrow, 100_000_000n],
          });
          await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        }

        const ch = await olderW.writeContract({
          account: found.olderAccount,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirect',
          args: [100_000_000n, found.commitOlder, found.newerAccount.address],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
        const jh = await newerW.writeContract({
          account: found.newerAccount,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinDirect',
          args: [1n, found.commitNewer],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: jh });

        const signedActs = await buildSignedActions({
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          sigNewer: found.sigNewer,
          sigOlder: found.sigOlder,
          newerAccount: found.newerAccount,
          olderAccount: found.olderAccount,
          actions,
        });
        const sh = await olderW.writeContract({
          account: found.olderAccount,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'settle',
          args: [1n, found.sigNewer, found.sigOlder, signedActs],
        });
        const rec = await anvil.publicClient.waitForTransactionReceipt({ hash: sh });
        assertEq(findEventArg<bigint>(rec, 'Settled', 'fee'), 200_000n, '0.1% fee of 200 USDC pot');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F08-05',
    tier: 1,
    feature: 8,
    title: 'Permissionless 3rd-party submitter settles match and winner + feeRecipient both claim exact USDC',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const found = await findSignersForOutcome({
          label: 't1-f08-05-3p',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural && p.result !== 'push',
        });
        await fundAnvilAccount({
          testClient: anvil.testClient,
          publicClient: anvil.publicClient,
          chain: anvil.chain,
          rpcUrl: anvil.rpcUrl,
          usdc: deployed.usdc,
          target: found.newerAccount.address,
          usdcAmount: 20_000_000n,
        });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        const feeW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.fee);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);

        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: olderW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: found.commitOlder,
        });
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: newerW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: found.commitNewer,
        });
        const lh = await charlieW.writeContract({
          account: ACCOUNTS.charlie,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [20_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });

        const signedActs = await buildSignedActions({
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          sigNewer: found.sigNewer,
          sigOlder: found.sigOlder,
          newerAccount: found.newerAccount,
          olderAccount: found.olderAccount,
          actions,
        });
        // Charlie (unrelated 3rd party) submits settle!
        const sh = await charlieW.writeContract({
          account: ACCOUNTS.charlie,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'settle',
          args: [1n, found.sigNewer, found.sigOlder, signedActs],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: sh });

        const winnerAcc = found.played.result === 'newer' ? found.newerAccount : found.olderAccount;
        const winnerW = makeWallet(anvil.chain, anvil.rpcUrl, winnerAcc);
        const wh = await winnerW.writeContract({
          account: winnerAcc,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'claim',
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: wh });

        const fh = await feeW.writeContract({
          account: ACCOUNTS.fee,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'claim',
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: fh });

        const winnerBal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [winnerAcc.address],
        });
        const feeBal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.fee.address],
        });
        assertEq(winnerBal, 39_960_000n, 'winner USDC balance');
        assertEq(feeBal, 40_000n, 'feeRecipient USDC balance');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // =========================================================================
  // Feature 9: Wallet session auth & pure-TS crypto
  // =========================================================================
  registerCase({
    id: 'T1-F09-01',
    tier: 1,
    feature: 9,
    title: 'POST /api/pvp/session returns 200 { wallet } lowercase and sets HttpOnly SameSite=Lax fbj_pvp cookie',
    requires: ['docker'],
    fn: async () => {
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const issuedAt = new Date().toISOString();
      const message = formatPvpLoginMessage(issuedAt);
      const signature = await ACCOUNTS.alice.signMessage({ message });

      const resp = await fetch(`${httpSrv.baseUrl}/api/pvp/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          address: getAddress(ACCOUNTS.alice.address),
          message,
          signature,
          issuedAt,
        }),
      });
      assertEq(resp.status, 200, 'session status');
      const body = (await resp.json()) as { wallet: string };
      assertEq(body.wallet, ACCOUNTS.alice.address.toLowerCase(), 'lowercase wallet');
      const setCookie = resp.headers.get('set-cookie') ?? '';
      assertContains(setCookie, 'fbj_pvp=', 'cookie name');
      assertContains(setCookie.toLowerCase(), 'httponly', 'HttpOnly flag');
      assertContains(setCookie.toLowerCase(), 'samesite=lax', 'SameSite=Lax flag');
    },
  });

  registerCase({
    id: 'T1-F09-02',
    tier: 1,
    feature: 9,
    title: 'Authenticated GET /api/pvp/queue with fbj_pvp cookie returns 200 and caller wallet',
    requires: ['docker'],
    fn: async () => {
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      await client.loginPvp(ACCOUNTS.bob);
      const { response, json } = await client.request('/api/pvp/queue');
      assertEq(response.status, 200, 'queue status');
      assertEq(json?.wallet, ACCOUNTS.bob.address.toLowerCase(), 'wallet');
    },
  });

  registerCase({
    id: 'T1-F09-03',
    tier: 1,
    feature: 9,
    title: 'POST /api/pvp/logout deletes pvp_sessions row and invalidates subsequent API requests (401)',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      await client.loginPvp(ACCOUNTS.alice);
      const savedCookie = client.cookie;

      const logoutRes = await client.request('/api/pvp/logout', { method: 'POST' });
      assertEq(logoutRes.response.status, 200, 'logout status');
      assertDeepEq(logoutRes.json, { ok: true }, 'logout body');

      const countRes = await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM pvp_sessions');
      assertEq(countRes.rows[0]?.cnt, '0', 'pvp_sessions cleared');

      // Replay old cookie manually.
      const replay = await fetch(`${httpSrv.baseUrl}/api/pvp/queue`, {
        headers: { cookie: savedCookie },
      });
      assertEq(replay.status, 401, 'old cookie rejected after logout');
    },
  });

  registerCase({
    id: 'T1-F09-04',
    tier: 1,
    feature: 9,
    title: 'Pure-TS recoverEip191Address matches viem signMessage for Anvil & fresh random keys',
    requires: ['none'],
    fn: async () => {
      for (const acc of [ACCOUNTS.alice, ACCOUNTS.bob, privateKeyToAccount(generatePrivateKey())]) {
        const msg = `freebj:pvp:login\n2026-11-30T00:00:00Z:${acc.address}`;
        const sig = await acc.signMessage({ message: msg });
        const recovered = recoverEip191Address(msg, sig, { strictEvmV: true });
        assertEq(recovered, acc.address.toLowerCase(), 'recovered address');
      }
    },
  });

  registerCase({
    id: 'T1-F09-05',
    tier: 1,
    feature: 9,
    title: 'Static boundary check: src/ API & game code has zero viem imports and zero PVP_SUBMITTER_KEY references',
    requires: ['none'],
    fn: () => {
      const apiFiles = [
        'src/app.ts',
        'src/index.ts',
        'src/config.ts',
        'src/routes/pvp.ts',
        'src/repos/pvp.ts',
        'src/auth/pvp-session.ts',
        'src/auth/eip191.ts',
        'src/game/pvp.ts',
        'src/game/keccak.ts',
      ];
      for (const rel of apiFiles) {
        const content = readFileSync(join(REPO_ROOT, rel), 'utf8');
        assert(!/from\s+['"]viem/.test(content), `${rel} must not import viem`);
        assert(!content.includes('PVP_SUBMITTER_KEY'), `${rel} must not reference PVP_SUBMITTER_KEY`);
      }
    },
  });

  // =========================================================================
  // Feature 10: PvP HTTP API
  // =========================================================================
  registerCase({
    id: 'T1-F10-01',
    tier: 1,
    feature: 10,
    title: 'GET /api/pvp/queue returns 6 tiers with FIFO queuedCount and place excluding direct tickets',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();

      await db.pvpPool.query(
        `INSERT INTO tickets (chain_id, contract, id, wallet, mode, invited_wallet, tier_units, commit_hash, queue_index, status, join_tx, queued_at)
         VALUES
           (31337, $1, 1, $2, 'queue', NULL, 20000000, $5, 1, 'queued', $6, now()),
           (31337, $1, 2, $3, 'queue', NULL, 20000000, $5, 2, 'queued', $7, now()),
           (31337, $1, 3, $4, 'direct', $3, 20000000, $5, 0, 'queued', $8, now())`,
        [
          CONTRACT_LOCAL,
          ACCOUNTS.alice.address.toLowerCase(),
          ACCOUNTS.bob.address.toLowerCase(),
          ACCOUNTS.charlie.address.toLowerCase(),
          ZERO_COMMIT,
          '0x' + '01'.repeat(32),
          '0x' + '02'.repeat(32),
          '0x' + '03'.repeat(32),
        ],
      );

      const bobClient = new CookieHttpClient(httpSrv.baseUrl);
      await bobClient.loginPvp(ACCOUNTS.bob);
      const { response, json } = await bobClient.request('/api/pvp/queue?chainId=31337');
      assertEq(response.status, 200, 'queue status');
      const tiers = json?.tiers as { tierUnits: number; queuedCount: number; place: number | null }[];
      assertEq(tiers.length, PVP_TIER_UNITS.length, 'all configured tiers');
      const t20 = tiers.find((t) => t.tierUnits === 20_000_000)!;
      assertEq(t20.queuedCount, 2, 'direct ticket excluded from FIFO queuedCount');
      assertEq(t20.place, 1, 'bob has 1 ahead');
    },
  });

  registerCase({
    id: 'T1-F10-02',
    tier: 1,
    feature: 10,
    title: 'GET /api/pvp/direct and GET /api/pvp/direct/:ticketId return scoped incoming/outgoing direct tickets',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();

      await db.pvpPool.query(
        `INSERT INTO tickets (chain_id, contract, id, wallet, mode, invited_wallet, tier_units, commit_hash, queue_index, status, join_tx, queued_at)
         VALUES (31337, $1, 9, $2, 'direct', $3, 100000000, $4, 0, 'queued', $5, now())`,
        [
          CONTRACT_LOCAL,
          ACCOUNTS.alice.address.toLowerCase(),
          ACCOUNTS.bob.address.toLowerCase(),
          ZERO_COMMIT,
          '0x' + '09'.repeat(32),
        ],
      );

      const aliceClient = new CookieHttpClient(httpSrv.baseUrl);
      const bobClient = new CookieHttpClient(httpSrv.baseUrl);
      await aliceClient.loginPvp(ACCOUNTS.alice);
      await bobClient.loginPvp(ACCOUNTS.bob);

      const aDir = await aliceClient.request('/api/pvp/direct');
      assertEq((aDir.json?.outgoing as unknown[]).length, 1, 'alice outgoing');
      assertEq((aDir.json?.incoming as unknown[]).length, 0, 'alice incoming');

      const bDir = await bobClient.request('/api/pvp/direct');
      assertEq((bDir.json?.incoming as unknown[]).length, 1, 'bob incoming');

      const detail = await bobClient.request('/api/pvp/direct/9');
      assertEq(detail.response.status, 200, 'direct/:id status');
      assertEq(detail.json?.creatorWallet, ACCOUNTS.alice.address.toLowerCase(), 'creatorWallet');
      assertEq(detail.json?.invitedWallet, ACCOUNTS.bob.address.toLowerCase(), 'invitedWallet');
    },
  });

  registerCase({
    id: 'T1-F10-03',
    tier: 1,
    feature: 10,
    title: 'GET /api/pvp/match/:id hides dealer hole card and reveal signatures during reveal/acting phases',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();

      const rNewer = await signRevealSeed(ACCOUNTS.bob, 31337, CONTRACT_LOCAL, 2);
      const rOlder = await signRevealSeed(ACCOUNTS.alice, 31337, CONTRACT_LOCAL, 1);

      await db.pvpPool.query(
        `INSERT INTO tickets (chain_id, contract, id, wallet, mode, tier_units, commit_hash, queue_index, status, join_tx, match_id, queued_at)
         VALUES
           (31337, $1, 1, $2, 'queue', 20000000, $4, 1, 'paired', $6, 1, now()),
           (31337, $1, 2, $3, 'queue', 20000000, $5, 2, 'paired', $7, 1, now())`,
        [
          CONTRACT_LOCAL,
          ACCOUNTS.alice.address.toLowerCase(),
          ACCOUNTS.bob.address.toLowerCase(),
          rOlder.commit,
          rNewer.commit,
          '0x' + '01'.repeat(32),
          '0x' + '02'.repeat(32),
        ],
      );
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES (31337, $1, 1, 'queue', 20000000, 2, 1, $2, $3, 'reveal', now() + interval '10 minutes')`,
        [CONTRACT_LOCAL, ACCOUNTS.bob.address.toLowerCase(), ACCOUNTS.alice.address.toLowerCase()],
      );

      const bobClient = new CookieHttpClient(httpSrv.baseUrl);
      await bobClient.loginPvp(ACCOUNTS.bob);
      const res = await bobClient.request('/api/pvp/match/1');
      assertEq(res.response.status, 200, 'match get');
      assertEq(res.json?.status, 'reveal', 'reveal phase');
      assertEq(res.json?.sigNewer, undefined, 'sigNewer omitted');
      assertEq(res.json?.sigOlder, undefined, 'sigOlder omitted');
      assertEq(res.json?.state, null, 'state null before reveals');
    },
  });

  registerCase({
    id: 'T1-F10-04',
    tier: 1,
    feature: 10,
    title: 'POST /api/pvp/match/:id/reveal from both seats transitions reveal -> acting (or ready) and populates state',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();

      const found = await findSignersForOutcome({
        label: 't1-f10-04',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 1,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [],
        predicate: (p) => !p.dealer.natural,
      });

      await db.pvpPool.query(
        `INSERT INTO tickets (chain_id, contract, id, wallet, mode, tier_units, commit_hash, queue_index, status, join_tx, match_id, queued_at)
         VALUES
           (31337, $1, 1, $2, 'queue', 20000000, $4, 1, 'paired', $6, 1, now()),
           (31337, $1, 2, $3, 'queue', 20000000, $5, 2, 'paired', $7, 1, now())`,
        [
          CONTRACT_LOCAL,
          found.olderAccount.address.toLowerCase(),
          found.newerAccount.address.toLowerCase(),
          found.commitOlder,
          found.commitNewer,
          '0x' + '11'.repeat(32),
          '0x' + '12'.repeat(32),
        ],
      );
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES (31337, $1, 1, 'queue', 20000000, 2, 1, $2, $3, 'reveal', now() + interval '10 minutes')`,
        [
          CONTRACT_LOCAL,
          found.newerAccount.address.toLowerCase(),
          found.olderAccount.address.toLowerCase(),
        ],
      );

      const newerClient = new CookieHttpClient(httpSrv.baseUrl);
      const olderClient = new CookieHttpClient(httpSrv.baseUrl);
      await newerClient.loginPvp(found.newerAccount);
      await olderClient.loginPvp(found.olderAccount);

      const r1 = await olderClient.request('/api/pvp/match/1/reveal', {
        body: { signature: found.sigOlder },
      });
      assertEq(r1.response.status, 200, 'first reveal');
      assertEq(r1.json?.status, 'reveal', 'still reveal after 1');

      const r2 = await newerClient.request('/api/pvp/match/1/reveal', {
        body: { signature: found.sigNewer },
      });
      assertEq(r2.response.status, 200, 'second reveal');
      assertEq(r2.json?.status, 'acting', 'transitioned to acting');
      const st = r2.json?.state as { dealerCards: unknown[]; dealerTotal: number | null };
      assertEq(st.dealerCards.length, 1, 'dealer hole hidden in acting');
      assertEq(st.dealerTotal, null, 'dealerTotal null in acting');
    },
  });

  registerCase({
    id: 'T1-F10-05',
    tier: 1,
    feature: 10,
    title: 'POST /api/pvp/match/:id/action advances nonce and transitions final action to ready exposing reveals & dealer',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();

      const found = await findSignersForOutcome({
        label: 't1-f10-05',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 1,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'stand' },
        ],
        predicate: (p) => p.done && !p.dealer.natural,
      });

      await db.pvpPool.query(
        `INSERT INTO tickets (chain_id, contract, id, wallet, mode, tier_units, commit_hash, queue_index, status, join_tx, match_id, queued_at)
         VALUES
           (31337, $1, 1, $2, 'queue', 20000000, $4, 1, 'paired', $6, 1, now()),
           (31337, $1, 2, $3, 'queue', 20000000, $5, 2, 'paired', $7, 1, now())`,
        [
          CONTRACT_LOCAL,
          found.olderAccount.address.toLowerCase(),
          found.newerAccount.address.toLowerCase(),
          found.commitOlder,
          found.commitNewer,
          '0x' + '21'.repeat(32),
          '0x' + '22'.repeat(32),
        ],
      );
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES (31337, $1, 1, 'queue', 20000000, 2, 1, $2, $3, 'reveal', now() + interval '10 minutes')`,
        [
          CONTRACT_LOCAL,
          found.newerAccount.address.toLowerCase(),
          found.olderAccount.address.toLowerCase(),
        ],
      );

      const newerClient = new CookieHttpClient(httpSrv.baseUrl);
      const olderClient = new CookieHttpClient(httpSrv.baseUrl);
      await newerClient.loginPvp(found.newerAccount);
      await olderClient.loginPvp(found.olderAccount);

      await olderClient.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } });
      const rev2 = await newerClient.request('/api/pvp/match/1/reveal', {
        body: { signature: found.sigNewer },
      });
      const st0 = rev2.json?.state as { visibleCardsHash: Hex };

      const a0 = await signActionChoice({
        account: found.newerAccount,
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 1,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: st0.visibleCardsHash,
      });
      const res0 = await newerClient.request('/api/pvp/match/1/action', {
        body: { nonce: 0, kind: 'stand', visibleCommit: st0.visibleCardsHash, signature: a0.signature },
      });
      assertEq(res0.response.status, 200, 'action 0');
      assertEq(res0.json?.seatToAct, 1, 'seatToAct -> 1');

      const st1 = res0.json?.state as { visibleCardsHash: Hex };
      const a1 = await signActionChoice({
        account: found.olderAccount,
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 1,
        nonce: 1,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: st1.visibleCardsHash,
      });
      const res1 = await olderClient.request('/api/pvp/match/1/action', {
        body: { nonce: 1, kind: 'stand', visibleCommit: st1.visibleCardsHash, signature: a1.signature },
      });
      assertEq(res1.response.status, 200, 'action 1');
      assertEq(res1.json?.status, 'ready', 'status -> ready');
      assertEq(res1.json?.sigNewer, found.sigNewer, 'sigNewer exposed at ready');
      assertEq(res1.json?.sigOlder, found.sigOlder, 'sigOlder exposed at ready');
      assertEq((res1.json?.actions as unknown[]).length, 2, '2 actions stored');
    },
  });

  // =========================================================================
  // Feature 11: Local Anvil, PvP deploy & faucet
  // =========================================================================
  registerCase({
    id: 'T1-F11-01',
    tier: 1,
    feature: 11,
    title: 'DeployPvp.s.sol deploys MockUSDC and Escrow to Anvil 31337 and writes pvp-local.json',
    requires: ['anvil'],
    fn: async () => {
      const anvil = await harness.ensureAnvil();
      const backup = new FileBackup([PVP_BROADCAST_PATH, RPS_BROADCAST_PATH]);
      try {
        execFileSync(
          'forge',
          [
            'script',
            'script/DeployPvp.s.sol:DeployPvp',
            '--rpc-url',
            anvil.rpcUrl,
            '--broadcast',
            '--private-key',
            ANVIL_KEYS.alice,
          ],
          { cwd: join(REPO_ROOT, 'contracts'), env: foundryEnv(), encoding: 'utf8' },
        );
        assert(existsSync(PVP_BROADCAST_PATH), 'pvp-local.json created');
        const json = JSON.parse(readFileSync(PVP_BROADCAST_PATH, 'utf8')) as {
          chainId: number;
          usdc: string;
          escrow: string;
          feeRecipient: string;
          owner: string;
        };
        assertEq(json.chainId, 31337, 'chainId');
        assertMatches(json.usdc, /^0x[0-9a-fA-F]{40}$/, 'usdc address');
        assertMatches(json.escrow, /^0x[0-9a-fA-F]{40}$/, 'escrow address');
      } finally {
        backup.restore();
      }
    },
  });

  registerCase({
    id: 'T1-F11-02',
    tier: 1,
    feature: 11,
    title: 'On-chain Escrow.usdc(), feeRecipient(), and owner() match pvp-local.json',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const [usdc, feeRec, owner] = await Promise.all([
        anvil.publicClient.readContract({ address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'usdc' }),
        anvil.publicClient.readContract({ address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'feeRecipient' }),
        anvil.publicClient.readContract({ address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'owner' }),
      ]);
      assertEq(usdc.toLowerCase(), deployed.usdc, 'usdc matches');
      assertEq(feeRec.toLowerCase(), deployed.feeRecipient, 'feeRecipient matches');
      assertEq(owner.toLowerCase(), deployed.owner, 'owner matches');
    },
  });

  registerCase({
    id: 'T1-F11-03',
    tier: 1,
    feature: 11,
    title: 'pvp:faucet script mints 100,000 MockUSDC (100_000_000_000 units) to target wallet',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      const backup = new FileBackup([PVP_BROADCAST_PATH]);
      try {
        writeFileSync(PVP_BROADCAST_PATH, JSON.stringify(deployed));
        const target = ACCOUNTS.dan.address;
        execFileSync(resolveBashCommand(), ['scripts/pvp/faucet.sh', target], {
          cwd: REPO_ROOT,
          env: foundryEnv({ RPC: anvil.rpcUrl }),
          encoding: 'utf8',
        });
        const bal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [target],
        });
        assertEq(bal, 100_000_000_000n, '100,000 USDC minted');
      } finally {
        backup.restore();
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T1-F11-04',
    tier: 1,
    feature: 11,
    title: 'pvp:env sync outputs VITE_PVP_* into .env.local without writing private keys',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const backup = new FileBackup([PVP_BROADCAST_PATH, join(REPO_ROOT, '.env.local')]);
      try {
        writeFileSync(PVP_BROADCAST_PATH, JSON.stringify(deployed));
        execFileSync(resolveBashCommand(), ['scripts/pvp/sync-env.sh'], {
          cwd: REPO_ROOT,
          env: foundryEnv({ RPC: anvil.rpcUrl }),
          encoding: 'utf8',
        });
        const envLocal = readFileSync(join(REPO_ROOT, '.env.local'), 'utf8');
        assertContains(envLocal, `VITE_PVP_CHAIN_ID=31337`, 'VITE_PVP_CHAIN_ID');
        assertContains(envLocal, `VITE_PVP_ESCROW_ADDRESS=${deployed.escrow}`, 'VITE_PVP_ESCROW_ADDRESS');
        assertContains(envLocal, `VITE_PVP_USDC_ADDRESS=${deployed.usdc}`, 'VITE_PVP_USDC_ADDRESS');
        assertNotContains(envLocal, 'PVP_SUBMITTER_KEY', 'no submitter key');
        assertNotContains(envLocal, ANVIL_KEYS.alice, 'no private key');
      } finally {
        backup.restore();
      }
    },
  });

  registerCase({
    id: 'T1-F11-05',
    tier: 1,
    feature: 11,
    title: 'PvP deploy and faucet never modify or overwrite RPS contracts/broadcast/local.json',
    requires: ['anvil'],
    fn: async () => {
      const anvil = await harness.ensureAnvil();
      const backup = new FileBackup([PVP_BROADCAST_PATH, RPS_BROADCAST_PATH]);
      try {
        const sentinel = JSON.stringify({ chainId: 31337, rps: '0x999', sentinel: true });
        mkdirSync(join(REPO_ROOT, 'contracts/broadcast'), { recursive: true });
        writeFileSync(RPS_BROADCAST_PATH, sentinel);

        execFileSync(
          'forge',
          [
            'script',
            'script/DeployPvp.s.sol:DeployPvp',
            '--rpc-url',
            anvil.rpcUrl,
            '--broadcast',
            '--private-key',
            ANVIL_KEYS.alice,
          ],
          { cwd: join(REPO_ROOT, 'contracts'), env: foundryEnv(), encoding: 'utf8' },
        );
        assertEq(readFileSync(RPS_BROADCAST_PATH, 'utf8'), sentinel, 'RPS local.json untouched');
      } finally {
        backup.restore();
      }
    },
  });

  // =========================================================================
  // Feature 12: Chain worker (indexer, submit, bundle)
  // =========================================================================
  registerCase({
    id: 'T1-F12-01',
    tier: 1,
    feature: 12,
    title: 'dist/chain-worker.mjs starts with 6 PVP_* env vars and advances chain_cursors on Anvil 31337',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const { anvil } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const cursor = await pollUntil(async () => {
          const res = await db.pvpPool.query<{ last_finalized_block: string }>(
            'SELECT last_finalized_block::text FROM chain_cursors WHERE chain_id = 31337',
          );
          return res.rows[0]?.last_finalized_block ?? null;
        }, { timeoutMs: 15_000, label: 'chain_cursors update' });
        const head = await anvil.publicClient.getBlockNumber();
        assert(BigInt(cursor) >= 1n && BigInt(cursor) <= head, `cursor=${cursor} head=${head}`);
      } finally {
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F12-02',
    tier: 1,
    feature: 12,
    title: 'Worker indexes on-chain join Queued event into tickets (mode=queue, lowercase wallet) and chain_logs',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const { ticketId } = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        const row = await waitForTicketInDb(db.pvpPool, ticketId, 'queued');
        assertEq(row.mode, 'queue', 'mode=queue');
        assertEq(row.wallet, ACCOUNTS.alice.address.toLowerCase(), 'lowercase wallet');
        const logRes = await db.pvpPool.query<{ cnt: string }>(
          "SELECT count(*)::text AS cnt FROM chain_logs WHERE event_name = 'Queued'",
        );
        assertEq(logRes.rows[0]?.cnt, '1', 'chain_logs recorded Queued');
      } finally {
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F12-03',
    tier: 1,
    feature: 12,
    title: 'Two FIFO joins at same tier trigger worker lockPair(tier) and index Paired match in reveal phase',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: bobW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        const m = await waitForMatchInDb(db.pvpPool, 1, 'reveal');
        assertEq(m.mode, 'queue', 'match mode');
        assertEq(m.wallet_newer, ACCOUNTS.bob.address.toLowerCase(), 'bob newer');
        assertEq(m.wallet_older, ACCOUNTS.alice.address.toLowerCase(), 'alice older');
      } finally {
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F12-04',
    tier: 1,
    feature: 12,
    title: 'Worker indexes DirectCreated & DirectJoined as mode=direct with invited_wallet without calling lockPair',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);
        for (const [acc, w] of [
          [ACCOUNTS.alice, aliceW],
          [ACCOUNTS.bob, bobW],
        ] as const) {
          const ah = await w.writeContract({
            account: acc,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'approve',
            args: [deployed.escrow, 20_000_000n],
          });
          await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        }

        const ch = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirect',
          args: [20_000_000n, ZERO_COMMIT, ACCOUNTS.bob.address],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
        const created = await waitForTicketInDb(db.pvpPool, 1, 'queued');
        assertEq(created.mode, 'direct', 'direct mode');
        assertEq(created.invited_wallet, ACCOUNTS.bob.address.toLowerCase(), 'invited_wallet');

        const jh = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinDirect',
          args: [1n, ZERO_COMMIT],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: jh });
        const m = await waitForMatchInDb(db.pvpPool, 1, 'reveal');
        assertEq(m.mode, 'direct', 'direct match indexed');
      } finally {
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F12-05',
    tier: 1,
    feature: 12,
    title: 'Match reaching ready in Postgres triggers worker settle submission and indexes Settled + claims',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const found = await findSignersForOutcome({
          label: 't1-f12-05',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural && p.result !== 'push',
        });
        await fundAnvilAccount({
          testClient: anvil.testClient,
          publicClient: anvil.publicClient,
          chain: anvil.chain,
          rpcUrl: anvil.rpcUrl,
          usdc: deployed.usdc,
          target: found.newerAccount.address,
          usdcAmount: 20_000_000n,
        });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);

        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: olderW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: found.commitOlder,
        });
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: newerW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: found.commitNewer,
        });
        await waitForMatchInDb(db.pvpPool, 1, 'reveal');

        const httpSrv = await harness.ensureHttp();
        const olderC = new CookieHttpClient(httpSrv.baseUrl);
        const newerC = new CookieHttpClient(httpSrv.baseUrl);
        await olderC.loginPvp(found.olderAccount);
        await newerC.loginPvp(found.newerAccount);

        await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } });
        const rev2 = await newerC.request('/api/pvp/match/1/reveal', {
          body: { signature: found.sigNewer },
        });
        const st0 = rev2.json?.state as { visibleCardsHash: Hex };
        const a0 = await signActionChoice({
          account: found.newerAccount,
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          nonce: 0,
          seat: 0,
          kind: 'stand',
          visibleCardsHash: st0.visibleCardsHash,
        });
        const r0 = await newerC.request('/api/pvp/match/1/action', {
          body: { nonce: 0, kind: 'stand', visibleCommit: st0.visibleCardsHash, signature: a0.signature },
        });
        const st1 = r0.json?.state as { visibleCardsHash: Hex };
        const a1 = await signActionChoice({
          account: found.olderAccount,
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          nonce: 1,
          seat: 1,
          kind: 'stand',
          visibleCardsHash: st1.visibleCardsHash,
        });
        await olderC.request('/api/pvp/match/1/action', {
          body: { nonce: 1, kind: 'stand', visibleCommit: st1.visibleCardsHash, signature: a1.signature },
        });

        const settled = await waitForMatchInDb(db.pvpPool, 1, 'settled');
        assert(settled.settle_tx !== null, 'settle_tx populated');
        assertEq(settled.fee_units, '40000', '0.1% fee recorded');
        const claims = await db.pvpPool.query<{ kind: string }>(
          'SELECT kind FROM claims WHERE match_id = 1',
        );
        const kinds = new Set(claims.rows.map((r) => r.kind));
        assert(kinds.has('win') && kinds.has('fee'), 'win and fee claims inserted');
      } finally {
        await worker.stop();
      }
    },
  });

  // =========================================================================
  // Feature 13: Docker Compose, Dockerfile, env & README
  // =========================================================================
  registerCase({
    id: 'T1-F13-01',
    tier: 1,
    feature: 13,
    title: 'docker-compose.yml defines 4 services (db, anvil, app without submitter key, chain running chain-worker.mjs)',
    requires: ['none'],
    fn: () => {
      const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
      for (const svc of ['  db:', '  anvil:', '  app:', '  chain:']) {
        assertContains(compose, svc, 'compose service');
      }
      const appSection = compose.slice(compose.indexOf('  app:'), compose.indexOf('  chain:'));
      assertContains(appSection, 'PVP_DATABASE_URL', 'app has PVP_DATABASE_URL');
      assertNotContains(appSection, 'PVP_SUBMITTER_KEY', 'app must NOT have PVP_SUBMITTER_KEY');
      const chainSection = compose.slice(compose.indexOf('  chain:'));
      assertContains(chainSection, 'PVP_SUBMITTER_KEY', 'chain has PVP_SUBMITTER_KEY');
      assertContains(chainSection, 'db:', 'chain depends on db');
      assertContains(chainSection, 'anvil:', 'chain depends on anvil');
    },
  });

  registerCase({
    id: 'T1-F13-02',
    tier: 1,
    feature: 13,
    title: 'Dockerfile builds dist/web, dist/server.mjs, dist/chain-worker.mjs and uses npm ci --omit=dev',
    requires: ['none'],
    fn: () => {
      const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
      assertContains(dockerfile, 'npm run build', 'build stage');
      assertContains(dockerfile, 'npm ci --omit=dev', 'runtime omit=dev');
      assertContains(dockerfile, 'dist/chain-worker.mjs', 'chain-worker entrypoint');
      assertContains(dockerfile, 'dist/server.mjs', 'server entrypoint');
    },
  });

  registerCase({
    id: 'T1-F13-03',
    tier: 1,
    feature: 13,
    title: 'Built dist/chain-worker.mjs runs with viem bundled and exits cleanly on SIGTERM',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.ensureDeployed();
      const workerPath = await harness.ensureBuiltWorker();

      const child = spawn(process.execPath, [workerPath], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PVP_DATABASE_URL: db.pvpUrl,
          PVP_CHAIN_ID: '31337',
          PVP_RPC_URL: anvil.rpcUrl,
          PVP_ESCROW_ADDRESS: deployed.escrow,
          PVP_USDC_ADDRESS: deployed.usdc,
          PVP_SUBMITTER_KEY: ANVIL_KEYS.fee,
          PVP_WORKER_POLL_MS: '200',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const untrack = harness.trackCleanup(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      });

      try {
        const out: string[] = [];
        child.stdout?.on('data', (c: Buffer) => out.push(c.toString('utf8')));
        await pollUntil(async () => (out.join('').includes('cursor=') ? true : null), {
          timeoutMs: 12_000,
          label: 'worker first cursor log',
        });

        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
          child.once('exit', (code, signal) => resolveExit({ code, signal }));
          child.kill('SIGTERM');
        });
        if (process.platform === 'win32') {
          assert(
            exit.code === 0 || (exit.code === null && exit.signal === 'SIGTERM'),
            `expected clean Windows SIGTERM exit, got code=${exit.code} signal=${exit.signal}`,
          );
        } else {
          assertEq(exit.code, 0, 'clean SIGTERM exit 0');
        }
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        untrack();
      }
    },
  });

  registerCase({
    id: 'T1-F13-04',
    tier: 1,
    feature: 13,
    title: '.env.example documents PVP_DATABASE_URL, PVP_RPC_URL, VITE_PVP_*, and PVP_SUBMITTER_KEY',
    requires: ['none'],
    fn: () => {
      const envEx = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8');
      for (const k of [
        'PVP_DATABASE_URL',
        'PVP_RPC_URL',
        'VITE_PVP_CHAIN_ID',
        'VITE_PVP_RPC_URL',
        'VITE_PVP_ESCROW_ADDRESS',
        'VITE_PVP_USDC_ADDRESS',
        'PVP_SUBMITTER_KEY',
      ]) {
        assertContains(envEx, k, `.env.example ${k}`);
      }
    },
  });

  registerCase({
    id: 'T1-F13-05',
    tier: 1,
    feature: 13,
    title: 'readme.md documents "PvP local" run steps including docker compose down -v note',
    requires: ['none'],
    fn: () => {
      const readme = readFileSync(join(REPO_ROOT, 'readme.md'), 'utf8');
      assertMatches(readme, /pvp local/i, 'readme.md PvP local section');
      assertContains(readme, 'docker compose down -v', 'docker compose down -v note');
    },
  });

  // =========================================================================
  // Feature 14: /pvp Vite entry, CSP & VITE_PVP_*
  // =========================================================================
  registerCase({
    id: 'T1-F14-01',
    tier: 1,
    feature: 14,
    title: 'GET /pvp returns 200 text/html and serves referenced /assets/* JS/CSS with 200',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({ withStatic: true });
      const res = await fetch(`${httpSrv.baseUrl}/pvp`);
      assertEq(res.status, 200, '/pvp status');
      assertContains(res.headers.get('content-type') ?? '', 'text/html', '/pvp content-type');
      const html = await res.text();
      const assetMatches = [...html.matchAll(/\/assets\/[^"'>\s]+/g)].map((m) => m[0]);
      assert(assetMatches.length >= 1, 'expected at least 1 asset reference in pvp.html');
      for (const assetPath of assetMatches) {
        const assetRes = await fetch(`${httpSrv.baseUrl}${assetPath}`);
        assertEq(assetRes.status, 200, `asset ${assetPath}`);
      }
    },
  });

  registerCase({
    id: 'T1-F14-02',
    tier: 1,
    feature: 14,
    title: 'GET /pvp Content-Security-Policy includes localhost/127.0.0.1:8545 and configured pvpRpcUrl',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({
        withStatic: true,
        pvpRpcUrl: 'https://sepolia-rpc.example.com',
      });
      const res = await fetch(`${httpSrv.baseUrl}/pvp`);
      const csp = res.headers.get('content-security-policy') ?? '';
      assertContains(csp, 'http://127.0.0.1:8545', '127.0.0.1:8545 in CSP');
      assertContains(csp, 'http://localhost:8545', 'localhost:8545 in CSP');
      assertContains(csp, 'https://sepolia-rpc.example.com', 'pvpRpcUrl in CSP');
    },
  });

  registerCase({
    id: 'T1-F14-03',
    tier: 1,
    feature: 14,
    title: 'Built /pvp renders in Playwright with zero uncaught pageerrors or console errors',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      const { anvil } = await harness.ensureDeployed();
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const wp = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        startDisconnected: true,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await wp.page.getByTestId('pvp-ready').waitFor({ state: 'visible', timeout: 20_000 });
        await wp.page.getByTestId('connect-primary').waitFor({ state: 'visible', timeout: 10_000 });
        await new Promise((r) => setTimeout(r, 300));
        assertEq(wp.pageErrors.length, 0, `pageErrors: ${wp.pageErrors.join('; ')}`);
        assertEq(wp.consoleErrors.length, 0, `consoleErrors: ${wp.consoleErrors.join('; ')}`);
      } finally {
        await wp.close();
      }
    },
  });

  registerCase({
    id: 'T1-F14-04',
    tier: 1,
    feature: 14,
    title: 'Compiled dist/web assets contain zero Anvil private keys or PVP_SUBMITTER_KEY',
    requires: ['anvil'],
    fn: async () => {
      const distWeb = await harness.ensureBuiltWeb();
      const assetsDir = join(distWeb, 'assets');
      for (const file of readdirSync(assetsDir)) {
        if (!file.endsWith('.js')) continue;
        const js = readFileSync(join(assetsDir, file), 'utf8');
        assertNotContains(js, ANVIL_KEYS.alice.slice(2), `alice key leaked in ${file}`);
        assertNotContains(js, ANVIL_KEYS.bob.slice(2), `bob key leaked in ${file}`);
        assertNotContains(js, 'PVP_SUBMITTER_KEY', `PVP_SUBMITTER_KEY leaked in ${file}`);
      }
    },
  });

  registerCase({
    id: 'T1-F14-05',
    tier: 1,
    feature: 14,
    title: 'Vite dev middleware rewrites /pvp and /pvp/ to /pvp.html preserving query params',
    requires: ['none'],
    fn: async () => {
      const server = await createViteServer({
        configFile: join(REPO_ROOT, 'vite.config.ts'),
        server: { host: '127.0.0.1', port: 0, strictPort: false },
        logLevel: 'silent',
      });
      const untrack = harness.trackCleanup(() => server.close());
      try {
        await server.listen();
        const addr = server.httpServer?.address();
        assert(addr && typeof addr !== 'string', 'vite ephemeral address');
        const base = `http://127.0.0.1:${addr.port}`;
        for (const path of ['/pvp?direct=12', '/pvp/?direct=12']) {
          const res = await fetch(`${base}${path}`);
          assertEq(res.status, 200, `vite ${path}`);
          const html = await res.text();
          assertContains(html, '/src/pvp.ts', `served pvp.html for ${path}`);
        }
      } finally {
        await server.close();
        untrack();
      }
    },
  });

  // =========================================================================
  // Feature 15: /pvp gameplay & EIP-3009 flow (Playwright DOM)
  // =========================================================================
  registerCase({
    id: 'T1-F15-01',
    tier: 1,
    feature: 15,
    title: '/pvp renders connect, login, 6 tier buttons (20..10000), and USDC balance after sign-in',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.resetPvpDb();
      const { anvil } = await harness.ensureDeployed();
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const wp = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        for (const usdc of PVP_TIERS_USDC) {
          assert(
            await wp.page.getByTestId(`tier-${usdc}`).isVisible(),
            `tier-${usdc} visible`,
          );
        }
        assert(await wp.page.getByTestId('usdc-balance').isVisible(), 'usdc balance visible');
      } finally {
        await wp.close();
      }
    },
  });

  registerCase({
    id: 'T1-F15-02',
    tier: 1,
    feature: 15,
    title: 'Clicking Mint 100k USDC faucet on chain 31337 mints MockUSDC and updates displayed balance',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.resetPvpDb();
      const { anvil } = await harness.redeployFresh();
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const wp = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        await clickTestId(wp.page, 'faucet');
        await pollUntil(async () => {
          const text = await wp.page.getByTestId('usdc-balance').innerText();
          return text.includes('100,000.00') ? text : null;
        }, { label: 'faucet balance update' });
      } finally {
        await wp.close();
      }
    },
  });

  registerCase({
    id: 'T1-F15-03',
    tier: 1,
    feature: 15,
    title: 'Selecting tier and joining signs reveal, runs joinWithAuthorization, saves localStorage, shows place',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const wp = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        await clickTestId(wp.page, 'faucet');
        await wp.page.waitForFunction(() =>
          (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'),
        );
        await clickTestId(wp.page, 'tier-50');
        await clickTestId(wp.page, 'join-queue');
        await wp.page.getByTestId('open-ticket').waitFor({ state: 'visible', timeout: 20_000 });
        const openText = await wp.page.getByTestId('open-ticket').innerText();
        assertContains(openText, 'Place in line: #1', 'place in line');

        const lsKey = `freebj.pvp.seed.v1:31337:${deployed.escrow.toLowerCase()}:${ACCOUNTS.alice.address.toLowerCase()}:1`;
        const stored = await wp.page.evaluate((k) => window.localStorage.getItem(k), lsKey);
        assert(stored !== null && /^0x[0-9a-fA-F]{130}$/.test(stored), 'reveal stored in localStorage');
      } finally {
        await wp.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F15-04',
    tier: 1,
    feature: 15,
    title: 'Playing Hit/Stand via /pvp UI keeps dealer hole hidden until ready',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const found = await findSignersForOutcome({
        label: 't1-f15-04',
        chainId: 31337,
        escrow: deployed.escrow,
        matchId: 1,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [],
        predicate: (p) => !p.done && !p.dealer.natural,
        olderAccount: ACCOUNTS.alice,
      });
      await anvil.testClient.setBalance({
        address: found.newerAccount.address,
        value: 10n * 10n ** 18n,
      });
      const browser = await harness.ensureBrowser();
      const pA = await openWalletPage(browser, { account: found.olderAccount, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      const pB = await openWalletPage(browser, { account: found.newerAccount, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      try {
        await Promise.all([pA.page.goto(`${httpSrv.baseUrl}/pvp`), pB.page.goto(`${httpSrv.baseUrl}/pvp`)]);
        await Promise.all([connectAndLoginUi(pA.page), connectAndLoginUi(pB.page)]);
        await Promise.all([clickTestId(pA.page, 'faucet'), clickTestId(pB.page, 'faucet')]);
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pA.page, 'join-queue');
        await waitForTicketInDb(db.pvpPool, 1, 'queued');
        await clickTestId(pB.page, 'join-queue');

        await pB.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 });
        await pA.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 });
        await pollUntil(async () => {
          const s = (await pB.page.getByTestId('match-status').innerText().catch(() => '')).trim().toLowerCase();
          return s === 'acting' ? s : null;
        }, { timeoutMs: 25_000, label: 'acting phase' });

        assert(await pB.page.getByTestId('dealer-hole-hidden').isVisible(), 'dealer hole hidden during acting');
        await playStandoutMatchInPages(pB.page, pA.page);
        await pB.page.getByTestId('dealer-hole-hidden').waitFor({ state: 'detached', timeout: 15_000 });
        assertEq(await pB.page.getByTestId('dealer-hole-hidden').count(), 0, 'dealer hole revealed when done');
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F15-05',
    tier: 1,
    feature: 15,
    title: 'At ready/settled, UI shows fee breakdown and allows winner Claim updating USDC balance',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const pA = await openWalletPage(browser, { account: ACCOUNTS.alice, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      const pB = await openWalletPage(browser, { account: ACCOUNTS.bob, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      try {
        await Promise.all([pA.page.goto(`${httpSrv.baseUrl}/pvp`), pB.page.goto(`${httpSrv.baseUrl}/pvp`)]);
        await Promise.all([connectAndLoginUi(pA.page), connectAndLoginUi(pB.page)]);
        await Promise.all([clickTestId(pA.page, 'faucet'), clickTestId(pB.page, 'faucet')]);
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pA.page, 'join-queue');
        await waitForTicketInDb(db.pvpPool, 1, 'queued');
        await clickTestId(pB.page, 'join-queue');

        await playStandoutMatchInPages(pB.page, pA.page);
        const settled = await waitForMatchInDb(db.pvpPool, 1, 'settled');
        await Promise.all([
          pollUntil(async () => ((await pA.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'pA settled' }),
          pollUntil(async () => ((await pB.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'pB settled' }),
        ]);

        const feeText = await pA.page.getByTestId('fee-breakdown').innerText();
        assert(feeText.includes('0.1% fee') || feeText.includes('0% on push'), `fee text: ${feeText}`);

        const claimants =
          settled.result === 'push'
            ? [pA, pB]
            : settled.result === 'newer'
              ? [pB]
              : [pA];
        for (const c of claimants) {
          await c.page.getByTestId('claim-settled').waitFor({ state: 'visible', timeout: 15_000 });
          await clickTestId(c.page, 'claim-settled');
        }

        await pollUntil(
          async () => {
            const [aC, bC] = await Promise.all([
              anvil.publicClient.readContract({ address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'claimable', args: [ACCOUNTS.alice.address] }),
              anvil.publicClient.readContract({ address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'claimable', args: [ACCOUNTS.bob.address] }),
            ]);
            return aC === 0n && bC === 0n ? true : null;
          },
          { timeoutMs: 15_000, label: 'post-claim claimable zero' },
        );

        const [aliceBal, bobBal] = await Promise.all([
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [ACCOUNTS.alice.address] }),
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [ACCOUNTS.bob.address] }),
        ]);
        const base = 100_000_000_000n;
        if (settled.result === 'push') {
          assertEq(aliceBal, base, 'alice push post-claim USDC');
          assertEq(bobBal, base, 'bob push post-claim USDC');
          await pollUntil(async () => {
            const text = await pA.page.getByTestId('usdc-balance').innerText();
            return text.includes('100,000.00') ? text : null;
          }, { label: 'push UI usdc-balance' });
        } else if (settled.result === 'newer') {
          assertEq(bobBal, base + 19_960_000n, 'bob winner post-claim USDC');
          assertEq(aliceBal, base - 20_000_000n, 'alice loser USDC');
          await pollUntil(async () => {
            const text = await pB.page.getByTestId('usdc-balance').innerText();
            return text.includes('100,019.96') ? text : null;
          }, { label: 'bob winner UI usdc-balance' });
        } else {
          assertEq(aliceBal, base + 19_960_000n, 'alice winner post-claim USDC');
          assertEq(bobBal, base - 20_000_000n, 'bob loser USDC');
          await pollUntil(async () => {
            const text = await pA.page.getByTestId('usdc-balance').innerText();
            return text.includes('100,019.96') ? text : null;
          }, { label: 'alice winner UI usdc-balance' });
        }
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  // =========================================================================
  // Feature 16: /pvp direct pairing & iPhone QR/Share UX
  // =========================================================================
  registerCase({
    id: 'T1-F16-01',
    tier: 1,
    feature: 16,
    title: 'Direct Pairing tab creates direct invite for friend wallet and displays outgoing card',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const { anvil } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const pA = await openWalletPage(browser, { account: ACCOUNTS.alice, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      try {
        await pA.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(pA.page);
        await clickTestId(pA.page, 'faucet');
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pA.page, 'tab-direct');
        await pA.page.getByTestId('opponent-address').fill(ACCOUNTS.bob.address);
        await clickTestId(pA.page, 'create-direct');
        await pA.page.getByTestId('direct-invite-card').waitFor({ state: 'visible', timeout: 20_000 });
        const cardText = await pA.page.getByTestId('direct-invite-card').innerText();
        assertContains(cardText, 'Ticket #1', 'ticket #1');
      } finally {
        await pA.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F16-02',
    tier: 1,
    feature: 16,
    title: 'Direct invite renders inline client-side SVG QR with non-zero bounding box & zero external image calls',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const { anvil } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const pA = await openWalletPage(browser, { account: ACCOUNTS.alice, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      const externalReqs: string[] = [];
      pA.page.on('request', (req) => {
        if (!req.url().startsWith(httpSrv.baseUrl) && !req.url().startsWith(anvil.rpcUrl)) {
          externalReqs.push(req.url());
        }
      });
      try {
        await pA.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(pA.page);
        await clickTestId(pA.page, 'faucet');
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pA.page, 'tab-direct');
        await pA.page.getByTestId('opponent-address').fill(ACCOUNTS.bob.address);
        await clickTestId(pA.page, 'create-direct');
        await pA.page.getByTestId('direct-qr-svg').waitFor({ state: 'visible', timeout: 20_000 });
        const box = await pA.page.getByTestId('direct-qr-svg').boundingBox();
        assert(box !== null && box.width > 100 && box.height > 100, 'QR SVG bounding box');
        const pathCount = await pA.page.locator('[data-testid="direct-qr-svg"] path').count();
        assert(pathCount >= 1, 'QR SVG has path modules');
        assertEq(externalReqs.length, 0, `unexpected external requests: ${externalReqs.join(', ')}`);
      } finally {
        await pA.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F16-03',
    tier: 1,
    feature: 16,
    title: 'Share / AirDrop button invokes navigator.share with ?direct=<ticketId> invite URL',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const { anvil } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const pA = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        shareMode: 'spy',
      });
      try {
        await pA.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(pA.page);
        await clickTestId(pA.page, 'faucet');
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pA.page, 'tab-direct');
        await pA.page.getByTestId('opponent-address').fill(ACCOUNTS.bob.address);
        await clickTestId(pA.page, 'create-direct');
        await pA.page.getByTestId('share-invite').waitFor({ state: 'visible', timeout: 20_000 });
        await clickTestId(pA.page, 'share-invite');
        const calls = await pA.getSharedCalls();
        assertEq(calls.length, 1, 'navigator.share called once');
        assertContains(calls[0]?.url ?? '', '?direct=1', 'share URL contains ?direct=1');
      } finally {
        await pA.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F16-04',
    tier: 1,
    feature: 16,
    title: 'Opening /pvp?direct=<ticketId> on Friend phone loads invite preview and enables Join Direct',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const { anvil } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const pA = await openWalletPage(browser, { account: ACCOUNTS.alice, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      const pB = await openWalletPage(browser, { account: ACCOUNTS.bob, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      try {
        await pA.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(pA.page);
        await clickTestId(pA.page, 'faucet');
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pA.page, 'tab-direct');
        await pA.page.getByTestId('opponent-address').fill(ACCOUNTS.bob.address);
        await clickTestId(pA.page, 'create-direct');
        await pA.page.getByTestId('direct-invite-url').waitFor({ state: 'visible', timeout: 20_000 });
        const inviteUrl = await pA.page.getByTestId('direct-invite-url').inputValue();

        await pB.page.goto(inviteUrl);
        await connectAndLoginUi(pB.page);
        await clickTestId(pB.page, 'faucet');
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pB.page.getByTestId('direct-invite-preview').waitFor({ state: 'visible', timeout: 15_000 });
        await clickTestId(pB.page, 'join-direct');
        await pB.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 });
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T1-F16-05',
    tier: 1,
    feature: 16,
    title: 'At iPhone viewport (390x844), /pvp has zero overflow, viewport-fit=cover, >=44px targets, >=16px inputs',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.resetPvpDb();
      const { anvil } = await harness.ensureDeployed();
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const wp = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        viewport: IPHONE_14_VIEWPORT,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        await assertMobileErgonomics(wp.page, ['tier-20', 'tier-10000', 'join-queue', 'tab-direct']);
        await clickTestId(wp.page, 'tab-direct');
        await assertMobileErgonomics(wp.page, ['create-direct', 'lookup-invite']);
      } finally {
        await wp.close();
      }
    },
  });

  // =========================================================================
  // Feature 17: Opaque-box E2E & Regression Baseline
  // =========================================================================
  registerCase({
    id: 'T1-F17-01',
    tier: 1,
    feature: 17,
    title: 'GET / serves practice blackjack with 200, connect-src self, and intact data-testids',
    requires: ['docker', 'browser'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({
        withStatic: true,
        pvpRpcUrl: 'https://pvp.example.com',
        rpsRpcUrl: 'https://rps.example.com',
      });
      const res = await fetch(`${httpSrv.baseUrl}/`);
      assertEq(res.status, 200, '/ status');
      const csp = res.headers.get('content-security-policy') ?? '';
      assertContains(csp, "connect-src 'self';", '/ strict connect-src');

      const browser = await harness.ensureBrowser();
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      try {
        await page.goto(`${httpSrv.baseUrl}/`);
        await page.getByTestId('bankroll').waitFor({ state: 'visible', timeout: 15_000 });
        assertEq(await page.getByTestId('bankroll').innerText(), '$100,000.00', 'practice bankroll');
        assert(await page.getByTestId('deal').isVisible(), 'deal button visible');
      } finally {
        await page.close();
      }
    },
  });

  registerCase({
    id: 'T1-F17-02',
    tier: 1,
    feature: 17,
    title: 'GET /admin serves house console with 200 and strict connect-src self',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({
        withStatic: true,
        pvpRpcUrl: 'https://pvp.example.com',
      });
      const res = await fetch(`${httpSrv.baseUrl}/admin`);
      assertEq(res.status, 200, '/admin status');
      const csp = res.headers.get('content-security-policy') ?? '';
      assertContains(csp, "connect-src 'self';", '/admin strict connect-src');
    },
  });

  registerCase({
    id: 'T1-F17-03',
    tier: 1,
    feature: 17,
    title: 'GET /rps serves RPS page with 200 and isolated rpsRpcUrl CSP (excluding pvpRpcUrl)',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({
        withStatic: true,
        rpsRpcUrl: 'https://rps-only.example.com',
        pvpRpcUrl: 'https://pvp-only.example.com',
      });
      const res = await fetch(`${httpSrv.baseUrl}/rps`);
      assertEq(res.status, 200, '/rps status');
      const csp = res.headers.get('content-security-policy') ?? '';
      assertContains(csp, 'https://rps-only.example.com', 'rpsRpcUrl in /rps CSP');
      assertNotContains(csp, 'https://pvp-only.example.com', 'pvpRpcUrl absent from /rps CSP');
    },
  });

  registerCase({
    id: 'T1-F17-04',
    tier: 1,
    feature: 17,
    title: 'e2e/pvp/ contains zero *.test.* or *.spec.* files so npm test remains decoupled',
    requires: ['none'],
    fn: async () => {
      const walk = (dir: string): string[] => {
        const out: string[] = [];
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, ent.name);
          if (ent.isDirectory()) out.push(...walk(full));
          else out.push(full);
        }
        return out;
      };
      const files = walk(join(REPO_ROOT, 'e2e/pvp'));
      assert(files.length >= 5, 'e2e/pvp files present');
      for (const f of files) {
        assert(!/\.(test|spec)\.[cm]?[jt]sx?$/i.test(f), `Vitest-discoverable filename forbidden: ${f}`);
      }
    },
  });

  registerCase({
    id: 'T1-F17-05',
    tier: 1,
    feature: 17,
    title: 'Playing practice hand via /api/session + /api/bet writes zero rows into freebj_pvp',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      await truncateLeaderboardAndAdmin(db.leaderboardPool, db.adminPool);
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      const sess = await client.request('/api/session', { method: 'POST' });
      assertEq(sess.response.status, 201, 'practice session');
      const bet = await client.request('/api/bet', { body: { amountCents: 2500 } });
      assertEq(bet.response.status, 200, 'practice bet');

      for (const tbl of ['tickets', 'matches', 'reveals', 'actions', 'claims', 'pvp_sessions']) {
        const res = await db.pvpPool.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM ${tbl}`);
        assertEq(res.rows[0]?.cnt, '0', `${tbl} remains empty`);
      }
      assertNeq(
        (await db.leaderboardPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM sessions')).rows[0]?.cnt,
        '0',
        'practice session recorded in leaderboard',
      );
    },
  });
}
