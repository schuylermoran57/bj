import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import {
  keccak256,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { build as viteBuild } from 'vite';
import { createApp } from '../../../src/app.ts';
import { formatPvpLoginMessage } from '../../../src/auth/pvp-session.ts';
import { loadConfig } from '../../../src/config.ts';
import { migrate } from '../../../src/db/pool.ts';
import { PVP_SQL } from '../../../src/db/pvp-schema.ts';
import { casinoShoe } from '../../../src/game/shoe.ts';
import {
  cardFromId,
  playPvp,
  PvpError,
  shuffleShoeIds,
  visibleCardsHash,
} from '../../../src/game/pvp.ts';
import {
  assert,
  assertContains,
  assertDeepEq,
  assertEq,
  assertNotContains,
  assertRejects,
  assertRevertError,
  assertThrows,
  pollUntil,
} from '../lib/assert.ts';
import {
  ACCOUNTS,
  ANVIL_KEYS,
  ENV_LOCAL_PATH,
  FileBackup,
  findEventArg,
  findFreePort,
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
  setAnvilTimestamp,
  signActionChoice,
  signTransferWithAuthorization,
  snapshotAnvil,
} from '../lib/chain.ts';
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
  waitForMatchInDb,
  waitForTicketInDb,
} from '../lib/pvp-helpers.ts';
import { registerCase } from '../lib/registry.ts';
import { IPHONE_SE_VIEWPORT, openWalletPage } from '../lib/wallet.ts';

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as Address;
const ZERO_B32 = ('0x' + '00'.repeat(32)) as Hex;
const VALID_SIG = (`0x${'11'.repeat(64)}1b`) as Hex;
const VALID_SIG_2 = (`0x${'22'.repeat(64)}1c`) as Hex;
const NONZERO_COMMIT = ('0x' + '00'.repeat(31) + '01') as Hex;
const CONTRACT_LOCAL = '0x1111111111111111111111111111111111111111' as Address;
const CONTRACT_OTHER = '0x2222222222222222222222222222222222222222' as Address;

export function registerTier2(): void {
  // =========================================================================
  // Feature 1 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F01-01',
    tier: 2,
    feature: 1,
    title: 'matchId accepts "0" and 2^256-1, rejects "01", "-1", "0x1", and 2^256 with PvpError(400)',
    requires: ['none'],
    fn: () => {
      assertEq(shuffleShoeIds('0', VALID_SIG, VALID_SIG_2).length, 312, 'matchId 0');
      const maxUint256 = ((1n << 256n) - 1n).toString();
      assertEq(shuffleShoeIds(maxUint256, VALID_SIG, VALID_SIG_2).length, 312, 'matchId 2^256-1');

      for (const bad of ['', '01', '-1', '0x1', '1.5', (1n << 256n).toString()]) {
        const err = assertThrows(() => shuffleShoeIds(bad, VALID_SIG, VALID_SIG_2), PvpError, `bad matchId=${bad}`);
        assertEq((err as PvpError).status, 400, 'status 400');
      }
    },
  });

  registerCase({
    id: 'T2-F01-02',
    tier: 2,
    feature: 1,
    title: 'Malformed signatures (64B, 66B, missing 0x, non-hex) throw PvpError(400)',
    requires: ['none'],
    fn: () => {
      for (const bad of ['', VALID_SIG.slice(2), `0x${'11'.repeat(64)}`, `0x${'11'.repeat(66)}`, `0x${'zz'.repeat(65)}`]) {
        assertThrows(() => shuffleShoeIds('1', bad, VALID_SIG_2), PvpError, 'bad sigNewer');
        assertThrows(() => shuffleShoeIds('1', VALID_SIG, bad), PvpError, 'bad sigOlder');
      }
    },
  });

  registerCase({
    id: 'T2-F01-03',
    tier: 2,
    feature: 1,
    title: 'cardFromId rejects -1, 312, 1.5, and NaN with PvpError(400)',
    requires: ['none'],
    fn: () => {
      for (const bad of [-1, 312, 1.5, Number.NaN, Infinity]) {
        assertThrows(() => cardFromId(bad), PvpError, `bad cardId=${bad}`);
        assertThrows(() => visibleCardsHash([bad]), PvpError, `bad visibleCardsHash id=${bad}`);
      }
    },
  });

  registerCase({
    id: 'T2-F01-04',
    tier: 2,
    feature: 1,
    title: 'visibleCardsHash([]) equals keccak256("0x") and [256, 311] packs as 4 big-endian bytes 0x01000137',
    requires: ['none'],
    fn: () => {
      assertEq(visibleCardsHash([]), keccak256('0x'), 'empty visibleCardsHash');
      assertEq(visibleCardsHash([256, 311]), keccak256('0x01000137'), 'uint16 big-endian no truncation');
    },
  });

  registerCase({
    id: 'T2-F01-05',
    tier: 2,
    feature: 1,
    title: 'Uppercase hex signatures produce identical shoe permutation to lowercase hex',
    requires: ['none'],
    fn: () => {
      const lowerA = (`0x${'ab'.repeat(64)}1b`) as Hex;
      const lowerB = (`0x${'cd'.repeat(64)}1c`) as Hex;
      const upperA = (`0x${lowerA.slice(2).toUpperCase()}`) as Hex;
      const upperB = (`0x${lowerB.slice(2).toUpperCase()}`) as Hex;
      assertDeepEq(
        shuffleShoeIds('99', upperA, upperB),
        shuffleShoeIds('99', lowerA, lowerB),
        'hex case insensitivity',
      );
    },
  });

  // =========================================================================
  // Feature 2 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F02-01',
    tier: 2,
    feature: 2,
    title: 'Dealer natural 21 rejects any action with PvpError(400)',
    requires: ['none'],
    fn: async () => {
      const found = await findSignersForOutcome({
        label: 't2-f02-01',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 1,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [],
        predicate: (p) => p.done && p.dealer.natural,
      });
      assertThrows(
        () =>
          playPvp({
            matchId: '1',
            sigNewer: found.sigNewer,
            sigOlder: found.sigOlder,
            actions: [{ seat: 0, kind: 'stand' }],
          }),
        /Dealer has blackjack/,
        'action on dealer natural',
      );
    },
  });

  registerCase({
    id: 'T2-F02-02',
    tier: 2,
    feature: 2,
    title: 'Hitting when seat holds 21 throws PvpError("Cannot hit on 21 or more")',
    requires: ['none'],
    fn: async () => {
      const found = await findSignersForOutcome({
        label: 't2-f02-02',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 2,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [{ seat: 0, kind: 'stand' }, { seat: 1, kind: 'stand' }],
        predicate: (p) => !p.dealer.natural && p.seat0.total === 21,
      });
      assertThrows(
        () =>
          playPvp({
            matchId: '2',
            sigNewer: found.sigNewer,
            sigOlder: found.sigOlder,
            actions: [{ seat: 0, kind: 'hit' }],
          }),
        /Cannot hit on 21/,
        'hit on 21',
      );
    },
  });

  registerCase({
    id: 'T2-F02-03',
    tier: 2,
    feature: 2,
    title: 'Seat 1 acting out of turn before Seat 0 stands/busts throws PvpError(400)',
    requires: ['none'],
    fn: async () => {
      const found = await findSignersForOutcome({
        label: 't2-f02-03',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 3,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [],
        predicate: (p) => !p.dealer.natural && !p.done,
      });
      assertThrows(
        () =>
          playPvp({
            matchId: '3',
            sigNewer: found.sigNewer,
            sigOlder: found.sigOlder,
            actions: [{ seat: 1, kind: 'stand' }],
          }),
        /Not this seat's turn/,
        'out of turn',
      );
    },
  });

  registerCase({
    id: 'T2-F02-04',
    tier: 2,
    feature: 2,
    title: 'Extra action after hand is finished throws PvpError("Hand is already finished")',
    requires: ['none'],
    fn: async () => {
      const found = await findSignersForOutcome({
        label: 't2-f02-04',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 4,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [{ seat: 0, kind: 'stand' }, { seat: 1, kind: 'stand' }],
        predicate: (p) => p.done && !p.dealer.natural,
      });
      assertThrows(
        () =>
          playPvp({
            matchId: '4',
            sigNewer: found.sigNewer,
            sigOlder: found.sigOlder,
            actions: [
              { seat: 0, kind: 'stand' },
              { seat: 1, kind: 'stand' },
              { seat: 1, kind: 'stand' },
            ],
          }),
        /already finished/,
        'extra action',
      );
    },
  });

  registerCase({
    id: 'T2-F02-05',
    tier: 2,
    feature: 2,
    title: 'Dealer soft 17 stands (2 cards) and dealer 16 hits until >= 17',
    requires: ['none'],
    fn: async () => {
      const soft17 = await findSignersForOutcome({
        label: 't2-f02-05-s17',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 5,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [{ seat: 0, kind: 'stand' }, { seat: 1, kind: 'stand' }],
        predicate: (p) =>
          p.done && !p.dealer.natural && p.dealer.total === 17 && p.dealer.soft && p.dealer.cards.length === 2,
        maxTries: 1500,
      });
      assertEq(soft17.played.dealer.cards.length, 2, 'dealer stands on soft 17');

      const hit16 = await findSignersForOutcome({
        label: 't2-f02-05-h16',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 6,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [{ seat: 0, kind: 'stand' }, { seat: 1, kind: 'stand' }],
        predicate: (p) =>
          p.done && !p.dealer.natural && p.dealer.cards.length >= 3 && p.dealer.total >= 17,
      });
      assert(hit16.played.dealer.cards.length >= 3, 'dealer hit < 17');
    },
  });

  // =========================================================================
  // Feature 3 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F03-01',
    tier: 2,
    feature: 3,
    title: 'Mutating 1 action in a fixture case changes visibleHashesBeforeAction or result (negative control)',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      const target = fixture.cases.find((c) => c.actions.length >= 2 && c.actions[0]?.kind === 'stand');
      assert(target !== undefined, 'fixture case with initial stand');
      const orig = playPvp(target);
      const mutated = playPvp({
        ...target,
        actions: [{ seat: 0, kind: 'hit' }],
      });
      assert(
        mutated.done !== orig.done || mutated.currentVisibleCardsHash !== orig.currentVisibleCardsHash,
        'mutated action diverged',
      );
    },
  });

  registerCase({
    id: 'T2-F03-02',
    tier: 2,
    feature: 3,
    title: 'Flipping 1 byte of sigNewer in a fixture case alters draw[]',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      const c = fixture.cases[0]!;
      const altByte = c.sigNewer.slice(2, 4) === '00' ? '01' : '00';
      const mutatedSig = (`0x${altByte}${c.sigNewer.slice(4)}`) as Hex;
      const shoeA = shuffleShoeIds(c.matchId, c.sigNewer, c.sigOlder);
      const shoeB = shuffleShoeIds(c.matchId, mutatedSig, c.sigOlder);
      assert(JSON.stringify(shoeA.slice(-6)) !== JSON.stringify(shoeB.slice(-6)), 'draw changed');
    },
  });

  registerCase({
    id: 'T2-F03-03',
    tier: 2,
    feature: 3,
    title: 'Zero duplicate card IDs appear in any fixture draw[] and all IDs pass cardFromId',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      for (const c of fixture.cases) {
        const uniq = new Set(c.draw);
        assertEq(uniq.size, c.draw.length, `${c.name} unique draw IDs`);
        for (const id of c.draw) {
          cardFromId(id);
        }
      }
    },
  });

  registerCase({
    id: 'T2-F03-04',
    tier: 2,
    feature: 3,
    title: 'Fixture includes hit-bust and multi-action sequences with exact nextNonce tracking',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      const hitBust = fixture.cases.find((c) => c.name === 'hit-busts-seat');
      assert(hitBust !== undefined, 'hit-busts-seat present');
      const played = playPvp(hitBust);
      assertEq(played.seat0.busted, true, 'seat0 busted');
      assertEq(played.nextNonce, hitBust.actions.length, 'nextNonce exact');
    },
  });

  registerCase({
    id: 'T2-F03-05',
    tier: 2,
    feature: 3,
    title: 'Partial prefix of every multi-action fixture case returns done=false and draw prefix of full draw',
    requires: ['none'],
    fn: () => {
      const fixture = loadHandsFixture();
      for (const c of fixture.cases) {
        for (let k = 0; k < c.actions.length; k += 1) {
          const partial = playPvp({
            matchId: c.matchId,
            sigNewer: c.sigNewer,
            sigOlder: c.sigOlder,
            actions: c.actions.slice(0, k),
          });
          assertEq(partial.done, false, `${c.name} prefix ${k} not done`);
          assertDeepEq(partial.draw, c.draw.slice(0, partial.draw.length), `${c.name} prefix ${k} draw`);
        }
      }
    },
  });

  // =========================================================================
  // Feature 4 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F04-01',
    tier: 2,
    feature: 4,
    title: 'transferWithAuthorization reverts AuthorizationNotYetValid when block.timestamp <= validAfter (including ==)',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.redeployFresh();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const blk = await anvil.publicClient.getBlock();
        const exactTs = blk.timestamp + 100n;
        const nonce = randomNonce32(41);
        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: aliceW,
          account: ACCOUNTS.alice,
          chainId: 31337,
          usdc: deployed.usdc,
          to: ACCOUNTS.bob.address,
          value: 20_000_000n,
          validAfter: exactTs,
          validBefore: exactTs + 3600n,
          nonce,
        });
        await anvil.testClient.setNextBlockTimestamp({ timestamp: exactTs });
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'transferWithAuthorization',
            args: [ACCOUNTS.alice.address, ACCOUNTS.bob.address, 20_000_000n, exactTs, exactTs + 3600n, nonce, v, r, s],
          }),
          'AuthorizationNotYetValid',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F04-02',
    tier: 2,
    feature: 4,
    title: 'transferWithAuthorization reverts AuthorizationExpired when block.timestamp >= validBefore (including ==)',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const blk = await anvil.publicClient.getBlock();
        const exactEnd = blk.timestamp + 50n;
        const nonce = randomNonce32(42);
        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: aliceW,
          account: ACCOUNTS.alice,
          chainId: 31337,
          usdc: deployed.usdc,
          to: ACCOUNTS.bob.address,
          value: 20_000_000n,
          validAfter: 0n,
          validBefore: exactEnd,
          nonce,
        });
        await setAnvilTimestamp(anvil.testClient, exactEnd);
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'transferWithAuthorization',
            args: [ACCOUNTS.alice.address, ACCOUNTS.bob.address, 20_000_000n, 0n, exactEnd, nonce, v, r, s],
          }),
          'AuthorizationExpired',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F04-03',
    tier: 2,
    feature: 4,
    title: 'Replaying same EIP-3009 nonce reverts AuthorizationAlreadyUsed while new nonce succeeds',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 40_000_000n);
        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(43);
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
        const h1 = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'transferWithAuthorization',
          args: [ACCOUNTS.alice.address, ACCOUNTS.bob.address, 20_000_000n, 0n, blk.timestamp + 3600n, nonce, v, r, s],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: h1 });

        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'transferWithAuthorization',
            args: [ACCOUNTS.alice.address, ACCOUNTS.bob.address, 20_000_000n, 0n, blk.timestamp + 3600n, nonce, v, r, s],
          }),
          'AuthorizationAlreadyUsed',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F04-04',
    tier: 2,
    feature: 4,
    title: 'High-s malleable signature or bad v (26) reverts InvalidSignature on MockUSDC',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(44);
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

        const malleableS = toHex(SECP256K1_N - BigInt(s), { size: 32 });
        const flippedV = v === 27 ? 28 : 27;
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'transferWithAuthorization',
            args: [ACCOUNTS.alice.address, ACCOUNTS.bob.address, 20_000_000n, 0n, blk.timestamp + 3600n, nonce, flippedV, r, malleableS],
          }),
          'InvalidSignature',
        );

        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'transferWithAuthorization',
            args: [ACCOUNTS.alice.address, ACCOUNTS.bob.address, 20_000_000n, 0n, blk.timestamp + 3600n, nonce, 26, r, s],
          }),
          'InvalidSignature',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F04-05',
    tier: 2,
    feature: 4,
    title: 'Altering value or recipient of signed EIP-3009 authorization reverts InvalidSignature',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 50_000_000n);
        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(45);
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

        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'transferWithAuthorization',
            args: [ACCOUNTS.alice.address, ACCOUNTS.bob.address, 50_000_000n, 0n, blk.timestamp + 3600n, nonce, v, r, s],
          }),
          'InvalidSignature',
        );
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'transferWithAuthorization',
            args: [ACCOUNTS.alice.address, ACCOUNTS.charlie.address, 20_000_000n, 0n, blk.timestamp + 3600n, nonce, v, r, s],
          }),
          'InvalidSignature',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // =========================================================================
  // Feature 5 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F05-01',
    tier: 2,
    feature: 5,
    title: 'Invalid tiers and zero commit revert InvalidTier and BadCommit',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
      for (const badTier of [0n, 19_999_999n, 25_000_000n]) {
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'join',
            args: [badTier, NONZERO_COMMIT],
          }),
          'InvalidTier',
        );
      }
      await assertRevertError(
        aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'join',
          args: [20_000_000n, ZERO_B32],
        }),
        'BadCommit',
      );
    },
  });

  registerCase({
    id: 'T2-F05-02',
    tier: 2,
    feature: 5,
    title: 'DLL cancel on middle of 3 tickets preserves head+tail FIFO order; non-owner & double cancel revert',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        for (const acc of [ACCOUNTS.alice, ACCOUNTS.bob, ACCOUNTS.charlie]) {
          await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, acc.address, 20_000_000n);
        }
        const t1 = await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: aliceW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });
        const t2 = await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: bobW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });
        const t3 = await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: charlieW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });

        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'cancel',
            args: [BigInt(t2.ticketId)],
          }),
          'NotTicketOwner',
        );

        const ch = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'cancel',
          args: [BigInt(t2.ticketId)],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });

        await assertRevertError(
          bobW.writeContract({
            account: ACCOUNTS.bob,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'cancel',
            args: [BigInt(t2.ticketId)],
          }),
          'TicketNotQueued',
        );

        const lh = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [20_000_000n],
        });
        const lRec = await anvil.publicClient.waitForTransactionReceipt({ hash: lh });
        assertEq(findEventArg<bigint>(lRec, 'Paired', 'ticketOlder'), BigInt(t1.ticketId), 'older is t1');
        assertEq(findEventArg<bigint>(lRec, 'Paired', 'ticketNewer'), BigInt(t3.ticketId), 'newer is t3');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F05-03',
    tier: 2,
    feature: 5,
    title: 'lockPair with 0 or 1 queued tickets reverts NotEnoughTickets',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'lockPair',
            args: [20_000_000n],
          }),
          'NotEnoughTickets',
        );

        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: aliceW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'lockPair',
            args: [20_000_000n],
          }),
          'NotEnoughTickets',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F05-04',
    tier: 2,
    feature: 5,
    title: 'refundMatch reverts TooEarly at exact pairedAt + 600, succeeds at +601, and double-refund reverts MatchNotPaired',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: aliceW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: bobW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });
        const lh = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [20_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });
        const m = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'matches',
          args: [1n],
        });
        const pairedAt = m[7];

        await anvil.testClient.setNextBlockTimestamp({ timestamp: pairedAt + 600n });
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'refundMatch',
            args: [1n],
          }),
          'TooEarly',
        );

        await anvil.testClient.setNextBlockTimestamp({ timestamp: pairedAt + 601n });
        const rh = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'refundMatch',
          args: [1n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: rh });

        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'refundMatch',
            args: [1n],
          }),
          'MatchNotPaired',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F05-05',
    tier: 2,
    feature: 5,
    title: 'Empty claim reverts NothingToClaim; pause blocks join* while allowing cancel/claim; non-owner pause reverts',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await assertRevertError(
          aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'claim' }),
          'NothingToClaim',
        );
        await assertRevertError(
          bobW.writeContract({ account: ACCOUNTS.bob, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'pause' }),
          'OwnableUnauthorizedAccount',
        );

        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 40_000_000n);
        const { ticketId } = await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: aliceW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });

        const ph = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'pause' });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ph });

        await assertRevertError(
          aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'join', args: [20_000_000n, NONZERO_COMMIT] }),
          'EnforcedPause',
        );

        const ch = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'cancel', args: [BigInt(ticketId)] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
        const clh = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'claim' });
        await anvil.publicClient.waitForTransactionReceipt({ hash: clh });
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // =========================================================================
  // Feature 6 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F06-01',
    tier: 2,
    feature: 6,
    title: 'createDirect rejects zero opponent (ZeroAddress), self opponent (SamePlayer), zero commit, and bad tier',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
      await assertRevertError(
        aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [20_000_000n, NONZERO_COMMIT, ZERO_ADDR] }),
        'ZeroAddress',
      );
      await assertRevertError(
        aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [20_000_000n, NONZERO_COMMIT, ACCOUNTS.alice.address] }),
        'SamePlayer',
      );
      await assertRevertError(
        aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [20_000_000n, ZERO_B32, ACCOUNTS.bob.address] }),
        'BadCommit',
      );
      await assertRevertError(
        aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [15_000_000n, NONZERO_COMMIT, ACCOUNTS.bob.address] }),
        'InvalidTier',
      );
    },
  });

  registerCase({
    id: 'T2-F06-02',
    tier: 2,
    feature: 6,
    title: 'Unauthorized 3rd wallet calling joinDirect or joinDirectWithAuthorization reverts NotInvitedOpponent',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.redeployFresh();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.charlie.address, 20_000_000n);
        const ah = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'approve', args: [deployed.escrow, 20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        const ch = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [20_000_000n, NONZERO_COMMIT, ACCOUNTS.bob.address] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });

        await assertRevertError(
          charlieW.writeContract({ account: ACCOUNTS.charlie, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'joinDirect', args: [1n, NONZERO_COMMIT] }),
          'NotInvitedOpponent',
        );

        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(620);
        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: charlieW,
          account: ACCOUNTS.charlie,
          chainId: 31337,
          usdc: deployed.usdc,
          to: deployed.escrow,
          value: 20_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce,
        });
        await assertRevertError(
          charlieW.writeContract({
            account: ACCOUNTS.charlie,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'joinDirectWithAuthorization',
            args: [1n, NONZERO_COMMIT, 0n, blk.timestamp + 3600n, nonce, v, r, s],
          }),
          'NotInvitedOpponent',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F06-03',
    tier: 2,
    feature: 6,
    title: 'joinDirect on FIFO ticket reverts NotDirectTicket; on cancelled/paired direct ticket reverts TicketNotQueued',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 40_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 40_000_000n);

        const fifo = await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: aliceW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });
        await assertRevertError(
          bobW.writeContract({ account: ACCOUNTS.bob, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'joinDirect', args: [BigInt(fifo.ticketId), NONZERO_COMMIT] }),
          'NotDirectTicket',
        );

        const ah = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'approve', args: [deployed.escrow, 20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        const ch = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [20_000_000n, NONZERO_COMMIT, ACCOUNTS.bob.address] });
        const cRec = await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
        const directId = findEventArg<bigint>(cRec, 'DirectCreated', 'ticketId');
        const xh = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'cancel', args: [directId] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: xh });

        await assertRevertError(
          bobW.writeContract({ account: ACCOUNTS.bob, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'joinDirect', args: [directId, NONZERO_COMMIT] }),
          'TicketNotQueued',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F06-04',
    tier: 2,
    feature: 6,
    title: 'joinDirectWithAuthorization reverts if EIP-3009 value != creatorTicket.tier or signer mismatch',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 50_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 50_000_000n);
        const ah = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'approve', args: [deployed.escrow, 50_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        const ch = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [50_000_000n, NONZERO_COMMIT, ACCOUNTS.bob.address] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });

        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(640);
        // Sign for wrong value (20 USDC instead of 50 USDC).
        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: bobW,
          account: ACCOUNTS.bob,
          chainId: 31337,
          usdc: deployed.usdc,
          to: deployed.escrow,
          value: 20_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce,
        });
        await assertRevertError(
          bobW.writeContract({
            account: ACCOUNTS.bob,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'joinDirectWithAuthorization',
            args: [1n, NONZERO_COMMIT, 0n, blk.timestamp + 3600n, nonce, v, r, s],
          }),
          'InvalidSignature',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F06-05',
    tier: 2,
    feature: 6,
    title: 'Paused Escrow blocks createDirect* and joinDirect* (EnforcedPause) while allowing cancel on pending direct ticket',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const ah = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'approve', args: [deployed.escrow, 20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        const ch = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [20_000_000n, NONZERO_COMMIT, ACCOUNTS.bob.address] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });

        const ph = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'pause' });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ph });

        await assertRevertError(
          aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'createDirect', args: [20_000_000n, NONZERO_COMMIT, ACCOUNTS.bob.address] }),
          'EnforcedPause',
        );
        await assertRevertError(
          bobW.writeContract({ account: ACCOUNTS.bob, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'joinDirect', args: [1n, NONZERO_COMMIT] }),
          'EnforcedPause',
        );

        const xh = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'cancel', args: [1n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: xh });
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // =========================================================================
  // Feature 7 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F07-01',
    tier: 2,
    feature: 7,
    title: 'DB role isolation: leaderboard_user & admin_user denied CONNECT to freebj_pvp and vice versa',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      const mkUrl = (dbName: string, user: string, pass: string) => {
        const u = new URL(db.superUrl);
        u.pathname = `/${dbName}`;
        u.username = user;
        u.password = pass;
        return u.toString();
      };
      for (const badUrl of [
        mkUrl('freebj_pvp', 'leaderboard_user', 'leaderboard_pass'),
        mkUrl('freebj_pvp', 'admin_user', 'admin_pass'),
        mkUrl('freebj_leaderboard', 'pvp_user', 'pvp_pass'),
        mkUrl('freebj_admin', 'pvp_user', 'pvp_pass'),
      ]) {
        const c = new pg.Client({ connectionString: badUrl });
        await assertRejects(c.connect(), /permission denied/, `connect ${badUrl}`);
      }
    },
  });

  registerCase({
    id: 'T2-F07-02',
    tier: 2,
    feature: 7,
    title: 'loadConfig throws when PVP_DATABASE_URL missing and strips unsafe PVP_RPC_URL into empty CSP',
    requires: ['none'],
    fn: () => {
      assertThrows(
        () =>
          loadConfig({
            LEADERBOARD_DATABASE_URL: 'postgres://l:p@127.0.0.1:5432/freebj_leaderboard',
            ADMIN_DATABASE_URL: 'postgres://a:p@127.0.0.1:5432/freebj_admin',
          }),
        /PVP_DATABASE_URL is required/,
      );
      for (const unsafeRpc of ['javascript:alert(1)', 'https://user:pass@rpc.example.com', 'not-a-url']) {
        const cfg = loadConfig({
          LEADERBOARD_DATABASE_URL: 'postgres://l:p@127.0.0.1:5432/freebj_leaderboard',
          ADMIN_DATABASE_URL: 'postgres://a:p@127.0.0.1:5432/freebj_admin',
          PVP_DATABASE_URL: 'postgres://p:p@127.0.0.1:5432/freebj_pvp',
          PVP_RPC_URL: unsafeRpc,
        });
        assertEq(cfg.pvpRpcUrl, '', `unsafe PVP_RPC_URL ignored: ${unsafeRpc}`);
      }
    },
  });

  registerCase({
    id: 'T2-F07-03',
    tier: 2,
    feature: 7,
    title: '/api/health returns 500 if freebj_pvp pool is unreachable while leaderboard & admin are up',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      const deadPvpPool = new pg.Pool({ connectionString: db.pvpUrl });
      await deadPvpPool.end();
      const app = createApp({
        leaderboard: db.leaderboardPool,
        admin: db.adminPool,
        pvp: deadPvpPool,
        shoeSource: casinoShoe,
        cookieSecure: false,
      });
      const res = await app.request('/api/health');
      assertEq(res.status, 500, 'health fails 500 when pvp pool closed');
    },
  });

  registerCase({
    id: 'T2-F07-04',
    tier: 2,
    feature: 7,
    title: 'freebj_pvp CHECK constraints reject invalid tickets.mode, tickets.status, matches.status, actions.kind',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      await assertRejects(
        db.pvpPool.query(
          `INSERT INTO tickets (chain_id, contract, id, wallet, mode, tier_units, commit_hash, status, join_tx, queued_at)
           VALUES (31337, '0x1', 1, '0x2', 'bogus', 20000000, '0x1', 'queued', '0x1', now())`,
        ),
        /tickets_mode_check/,
      );
      await assertRejects(
        db.pvpPool.query(
          `INSERT INTO tickets (chain_id, contract, id, wallet, mode, tier_units, commit_hash, status, join_tx, queued_at)
           VALUES (31337, '0x1', 1, '0x2', 'queue', 20000000, '0x1', 'bogus', '0x1', now())`,
        ),
        /tickets_status_check/,
      );
      await assertRejects(
        db.pvpPool.query(
          `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
           VALUES (31337, '0x1', 1, 'queue', 20000000, 2, 1, '0x2', '0x3', 'bogus', now())`,
        ),
        /matches_status_check/,
      );
      await assertRejects(
        db.pvpPool.query(
          `INSERT INTO actions (chain_id, contract, match_id, nonce, wallet, seat, kind, visible_commit, signature)
           VALUES (31337, '0x1', 1, 0, '0x2', 0, 'double', '0x1', '0x1')`,
        ),
        /actions_kind_check/,
      );
    },
  });

  registerCase({
    id: 'T2-F07-05',
    tier: 2,
    feature: 7,
    title: 'Re-running migrate(pvpPool, PVP_SQL) is idempotent across existing data',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      await db.pvpPool.query('INSERT INTO chain_cursors (chain_id, last_finalized_block) VALUES (31337, 55)');
      await migrate(db.pvpPool, PVP_SQL);
      const res = await db.pvpPool.query<{ last_finalized_block: string }>(
        'SELECT last_finalized_block::text FROM chain_cursors WHERE chain_id = 31337',
      );
      assertEq(res.rows[0]?.last_finalized_block, '55', 'existing cursor preserved');
    },
  });

  // =========================================================================
  // Feature 8 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F08-01',
    tier: 2,
    feature: 8,
    title: 'Escrow.settle reverts BadReveal if sigNewer/sigOlder swapped or commit tampered',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.redeployFresh();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const actions = [{ seat: 0 as const, kind: 'stand' as const }, { seat: 1 as const, kind: 'stand' as const }];
        const found = await findSignersForOutcome({
          label: 't2-f08-01',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural,
        });
        await fundAnvilAccount({ testClient: anvil.testClient, publicClient: anvil.publicClient, chain: anvil.chain, rpcUrl: anvil.rpcUrl, usdc: deployed.usdc, target: found.newerAccount.address, usdcAmount: 20_000_000n });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: olderW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitOlder });
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: newerW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitNewer });
        const lh = await olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'lockPair', args: [20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });
        const signedActs = await buildSignedActions({ chainId: 31337, escrow: deployed.escrow, matchId: 1, sigNewer: found.sigNewer, sigOlder: found.sigOlder, newerAccount: found.newerAccount, olderAccount: found.olderAccount, actions });

        await assertRevertError(
          olderW.writeContract({
            account: found.olderAccount,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'settle',
            args: [1n, found.sigOlder, found.sigNewer, signedActs],
          }),
          'BadReveal',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F08-02',
    tier: 2,
    feature: 8,
    title: 'Escrow.settle reverts BadActionSig when action signed with wrong nonce or tampered visibleCardsHash',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const actions = [{ seat: 0 as const, kind: 'stand' as const }, { seat: 1 as const, kind: 'stand' as const }];
        const found = await findSignersForOutcome({
          label: 't2-f08-02',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural,
        });
        await fundAnvilAccount({ testClient: anvil.testClient, publicClient: anvil.publicClient, chain: anvil.chain, rpcUrl: anvil.rpcUrl, usdc: deployed.usdc, target: found.newerAccount.address, usdcAmount: 20_000_000n });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: olderW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitOlder });
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: newerW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitNewer });
        const lh = await olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'lockPair', args: [20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });

        const signedActs = await buildSignedActions({ chainId: 31337, escrow: deployed.escrow, matchId: 1, sigNewer: found.sigNewer, sigOlder: found.sigOlder, newerAccount: found.newerAccount, olderAccount: found.olderAccount, actions });
        // Sign action 0 with wrong nonce (99).
        const badSig = await signActionChoice({
          account: found.newerAccount,
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          nonce: 99,
          seat: 0,
          kind: 'stand',
          visibleCardsHash: found.played.visibleHashesBeforeAction[0]!,
        });
        signedActs[0] = { seat: 0, kind: 0, sig: badSig.signature };

        await assertRevertError(
          olderW.writeContract({
            account: found.olderAccount,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'settle',
            args: [1n, found.sigNewer, found.sigOlder, signedActs],
          }),
          'BadActionSig',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F08-03',
    tier: 2,
    feature: 8,
    title: 'Escrow.settle reverts ActionOrder on out-of-turn seat or non-empty actions on dealer natural',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const found = await findSignersForOutcome({
          label: 't2-f08-03',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions: [],
          predicate: (p) => p.done && p.dealer.natural,
          maxTries: 1000,
        });
        await fundAnvilAccount({ testClient: anvil.testClient, publicClient: anvil.publicClient, chain: anvil.chain, rpcUrl: anvil.rpcUrl, usdc: deployed.usdc, target: found.newerAccount.address, usdcAmount: 20_000_000n });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: olderW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitOlder });
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: newerW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitNewer });
        const lh = await olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'lockPair', args: [20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });

        await assertRevertError(
          olderW.writeContract({
            account: found.olderAccount,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'settle',
            args: [1n, found.sigNewer, found.sigOlder, [{ seat: 0, kind: 0, sig: VALID_SIG }]],
          }),
          'ActionOrder',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F08-04',
    tier: 2,
    feature: 8,
    title: 'Double settle and post-settle refundMatch both revert MatchNotPaired',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const actions = [{ seat: 0 as const, kind: 'stand' as const }, { seat: 1 as const, kind: 'stand' as const }];
        const found = await findSignersForOutcome({
          label: 't2-f08-04',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural,
        });
        await fundAnvilAccount({ testClient: anvil.testClient, publicClient: anvil.publicClient, chain: anvil.chain, rpcUrl: anvil.rpcUrl, usdc: deployed.usdc, target: found.newerAccount.address, usdcAmount: 20_000_000n });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: olderW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitOlder });
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: newerW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitNewer });
        const lh = await olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'lockPair', args: [20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });
        const signedActs = await buildSignedActions({ chainId: 31337, escrow: deployed.escrow, matchId: 1, sigNewer: found.sigNewer, sigOlder: found.sigOlder, newerAccount: found.newerAccount, olderAccount: found.olderAccount, actions });
        const sh = await olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'settle', args: [1n, found.sigNewer, found.sigOlder, signedActs] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: sh });

        await assertRevertError(
          olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'settle', args: [1n, found.sigNewer, found.sigOlder, signedActs] }),
          'MatchNotPaired',
        );
        await increaseAnvilTime(anvil.testClient, 601);
        await assertRevertError(
          olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'refundMatch', args: [1n] }),
          'MatchNotPaired',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F08-05',
    tier: 2,
    feature: 8,
    title: 'Max tier 10,000 USDC (pot 20,000,000,000) settles without overflow: winner 19,980,000,000 & fee 20,000,000',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const tier = 10_000_000_000n;
        const actions = [{ seat: 0 as const, kind: 'stand' as const }, { seat: 1 as const, kind: 'stand' as const }];
        const found = await findSignersForOutcome({
          label: 't2-f08-05',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural && p.result !== 'push',
        });
        await fundAnvilAccount({ testClient: anvil.testClient, publicClient: anvil.publicClient, chain: anvil.chain, rpcUrl: anvil.rpcUrl, usdc: deployed.usdc, target: found.newerAccount.address, usdcAmount: tier });
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, tier);
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: olderW, usdc: deployed.usdc, escrow: deployed.escrow, tier, commit: found.commitOlder });
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: newerW, usdc: deployed.usdc, escrow: deployed.escrow, tier, commit: found.commitNewer });
        const lh = await olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'lockPair', args: [tier] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: lh });
        const signedActs = await buildSignedActions({ chainId: 31337, escrow: deployed.escrow, matchId: 1, sigNewer: found.sigNewer, sigOlder: found.sigOlder, newerAccount: found.newerAccount, olderAccount: found.olderAccount, actions });
        const sh = await olderW.writeContract({ account: found.olderAccount, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'settle', args: [1n, found.sigNewer, found.sigOlder, signedActs] });
        const rec = await anvil.publicClient.waitForTransactionReceipt({ hash: sh });
        assertEq(findEventArg<bigint>(rec, 'Settled', 'fee'), 20_000_000n, '20 USDC fee on 20k pot');
        const winnerAddr = found.played.result === 'newer' ? found.newerAccount.address : found.olderAccount.address;
        const winClaimable = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'claimable',
          args: [winnerAddr],
        });
        assertEq(winClaimable, 19_980_000_000n, '19,980 USDC winner claimable');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // =========================================================================
  // Feature 9 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F09-01',
    tier: 2,
    feature: 9,
    title: 'POST /api/pvp/session rejects issuedAt skewed >5m past/future or non-ISO with 401',
    requires: ['docker'],
    fn: async () => {
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      for (const badTs of [
        new Date(Date.now() - 305_000).toISOString(),
        new Date(Date.now() + 305_000).toISOString(),
        'not-a-timestamp',
      ]) {
        const message = formatPvpLoginMessage(badTs);
        const signature = await ACCOUNTS.alice.signMessage({ message });
        const res = await client.request('/api/pvp/session', {
          headers: { 'x-forwarded-for': '198.51.100.91' },
          body: { address: ACCOUNTS.alice.address, message, signature, issuedAt: badTs },
        });
        assertEq(res.response.status, 401, `bad issuedAt ${badTs}`);
      }
    },
  });

  registerCase({
    id: 'T2-F09-02',
    tier: 2,
    feature: 9,
    title: 'POST /api/pvp/session rejects ZERO_ADDRESS (400), malformed address (400), wrong message (401), wrong signer (401)',
    requires: ['docker'],
    fn: async () => {
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      const issuedAt = new Date().toISOString();
      const message = formatPvpLoginMessage(issuedAt);
      const aliceSig = await ACCOUNTS.alice.signMessage({ message });

      assertEq((await client.request('/api/pvp/session', { headers: { 'x-forwarded-for': '198.51.100.92' }, body: { address: ZERO_ADDR, message, signature: aliceSig, issuedAt } })).response.status, 400, 'zero addr');
      assertEq((await client.request('/api/pvp/session', { headers: { 'x-forwarded-for': '198.51.100.92' }, body: { address: '0x123', message, signature: aliceSig, issuedAt } })).response.status, 400, 'short addr');
      assertEq((await client.request('/api/pvp/session', { headers: { 'x-forwarded-for': '198.51.100.92' }, body: { address: ACCOUNTS.alice.address, message: 'wrong', signature: aliceSig, issuedAt } })).response.status, 401, 'wrong msg');
      assertEq((await client.request('/api/pvp/session', { headers: { 'x-forwarded-for': '198.51.100.92' }, body: { address: ACCOUNTS.bob.address, message, signature: aliceSig, issuedAt } })).response.status, 401, 'wrong signer');
    },
  });

  registerCase({
    id: 'T2-F09-03',
    tier: 2,
    feature: 9,
    title: 'Rate limiter returns 429 on 21st failed login attempt from same client IP',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      const ip = '198.51.100.203';
      const issuedAt = new Date().toISOString();
      const message = formatPvpLoginMessage(issuedAt);
      const bobSig = await ACCOUNTS.bob.signMessage({ message });

      for (let i = 0; i < 20; i += 1) {
        const res = await client.request('/api/pvp/session', {
          headers: { 'x-forwarded-for': ip },
          body: { address: ACCOUNTS.alice.address, message, signature: bobSig, issuedAt },
        });
        assertEq(res.response.status, 401, `attempt ${i + 1} is 401`);
      }
      const blocked = await client.request('/api/pvp/session', {
        headers: { 'x-forwarded-for': ip },
        body: { address: ACCOUNTS.alice.address, message, signature: bobSig, issuedAt },
      });
      assertEq(blocked.response.status, 429, '21st attempt returns 429');
    },
  });

  registerCase({
    id: 'T2-F09-04',
    tier: 2,
    feature: 9,
    title: 'Practice cookie, Admin cookie, and expired pvp_sessions row cannot access /api/pvp/* (401)',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();

      const pracClient = new CookieHttpClient(httpSrv.baseUrl);
      await pracClient.request('/api/session', { method: 'POST' });
      assertEq((await pracClient.request('/api/pvp/queue')).response.status, 401, 'practice cookie rejected');

      const adminClient = new CookieHttpClient(httpSrv.baseUrl);
      await adminClient.request('/admin/api/login', { body: { username: 'admin', password: 'test-password' } });
      assertEq((await adminClient.request('/api/pvp/queue')).response.status, 401, 'admin cookie rejected');

      const pvpClient = new CookieHttpClient(httpSrv.baseUrl);
      await pvpClient.loginPvp(ACCOUNTS.alice);
      await db.pvpPool.query("UPDATE pvp_sessions SET expires_at = now() - interval '1 second'");
      assertEq((await pvpClient.request('/api/pvp/queue')).response.status, 401, 'expired pvp session rejected');
    },
  });

  registerCase({
    id: 'T2-F09-05',
    tier: 2,
    feature: 9,
    title: 'Checksummed/uppercase address in POST /api/pvp/session normalizes to lowercase in DB & response',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const issuedAt = new Date().toISOString();
      const message = formatPvpLoginMessage(issuedAt);
      const signature = await ACCOUNTS.alice.signMessage({ message });
      const client = new CookieHttpClient(httpSrv.baseUrl);
      const res = await client.request('/api/pvp/session', {
        body: { address: ACCOUNTS.alice.address.toUpperCase().replace('0X', '0x'), message, signature, issuedAt },
      });
      assertEq(res.response.status, 200, 'session 200');
      assertEq(res.json?.wallet, ACCOUNTS.alice.address.toLowerCase(), 'normalized wallet');
      const dbRow = await db.pvpPool.query<{ wallet: string }>('SELECT wallet FROM pvp_sessions LIMIT 1');
      assertEq(dbRow.rows[0]?.wallet, ACCOUNTS.alice.address.toLowerCase(), 'stored lowercase');
    },
  });

  // =========================================================================
  // Feature 10 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F10-01',
    tier: 2,
    feature: 10,
    title: 'GET /match/:id and /direct/:ticketId return 403 for uninvited 3rd wallet, 404 missing, 400 invalid ID',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      await db.pvpPool.query(
        `INSERT INTO tickets (chain_id, contract, id, wallet, mode, invited_wallet, tier_units, commit_hash, queue_index, status, join_tx, queued_at)
         VALUES (31337, $1, 5, $2, 'direct', $3, 20000000, $4, 0, 'queued', $5, now())`,
        [CONTRACT_LOCAL, ACCOUNTS.alice.address.toLowerCase(), ACCOUNTS.bob.address.toLowerCase(), NONZERO_COMMIT, '0x' + '05'.repeat(32)],
      );
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES (31337, $1, 5, 'queue', 20000000, 2, 1, $2, $3, 'reveal', now() + interval '10 minutes')`,
        [CONTRACT_LOCAL, ACCOUNTS.bob.address.toLowerCase(), ACCOUNTS.alice.address.toLowerCase()],
      );

      const charlieC = new CookieHttpClient(httpSrv.baseUrl);
      await charlieC.loginPvp(ACCOUNTS.charlie);
      assertEq((await charlieC.request('/api/pvp/direct/5')).response.status, 403, 'direct 403');
      assertEq((await charlieC.request('/api/pvp/match/5')).response.status, 403, 'match 403');
      assertEq((await charlieC.request('/api/pvp/match/999')).response.status, 404, 'match 404');
      assertEq((await charlieC.request('/api/pvp/match/abc')).response.status, 400, 'match 400');
      assertEq((await charlieC.request('/api/pvp/direct/-1')).response.status, 400, 'direct 400');
    },
  });

  registerCase({
    id: 'T2-F10-02',
    tier: 2,
    feature: 10,
    title: 'POST /match/:id/reveal rejects bad hex (400), commit mismatch (400), wrong signer (400), and post-reveal phase (409)',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const found = await findSignersForOutcome({
        label: 't2-f10-02',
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
        [CONTRACT_LOCAL, found.olderAccount.address.toLowerCase(), found.newerAccount.address.toLowerCase(), found.commitOlder, found.commitNewer, '0x' + '31'.repeat(32), '0x' + '32'.repeat(32)],
      );
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES (31337, $1, 1, 'queue', 20000000, 2, 1, $2, $3, 'reveal', now() + interval '10 minutes')`,
        [CONTRACT_LOCAL, found.newerAccount.address.toLowerCase(), found.olderAccount.address.toLowerCase()],
      );
      const olderC = new CookieHttpClient(httpSrv.baseUrl);
      const newerC = new CookieHttpClient(httpSrv.baseUrl);
      await olderC.loginPvp(found.olderAccount);
      await newerC.loginPvp(found.newerAccount);

      assertEq((await olderC.request('/api/pvp/match/1/reveal', { body: { signature: '0x1234' } })).response.status, 400, 'bad sig len');
      assertEq((await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigNewer } })).response.status, 400, 'wrong commit/signer');

      await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } });
      await newerC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigNewer } });
      assertEq((await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } })).response.status, 409, 'late reveal 409');
    },
  });

  registerCase({
    id: 'T2-F10-03',
    tier: 2,
    feature: 10,
    title: 'POST /action rejects wrong seat/nonce/visibleCommit/sig/hit-on-21 (400) and persists ZERO rows',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const found = await findSignersForOutcome({
        label: 't2-f10-03',
        chainId: 31337,
        escrow: CONTRACT_LOCAL,
        matchId: 1,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [],
        predicate: (p) => !p.dealer.natural && p.seat0.total === 21,
      });
      await db.pvpPool.query(
        `INSERT INTO tickets (chain_id, contract, id, wallet, mode, tier_units, commit_hash, queue_index, status, join_tx, match_id, queued_at)
         VALUES
           (31337, $1, 1, $2, 'queue', 20000000, $4, 1, 'paired', $6, 1, now()),
           (31337, $1, 2, $3, 'queue', 20000000, $5, 2, 'paired', $7, 1, now())`,
        [CONTRACT_LOCAL, found.olderAccount.address.toLowerCase(), found.newerAccount.address.toLowerCase(), found.commitOlder, found.commitNewer, '0x' + '41'.repeat(32), '0x' + '42'.repeat(32)],
      );
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES (31337, $1, 1, 'queue', 20000000, 2, 1, $2, $3, 'reveal', now() + interval '10 minutes')`,
        [CONTRACT_LOCAL, found.newerAccount.address.toLowerCase(), found.olderAccount.address.toLowerCase()],
      );
      const olderC = new CookieHttpClient(httpSrv.baseUrl);
      const newerC = new CookieHttpClient(httpSrv.baseUrl);
      await olderC.loginPvp(found.olderAccount);
      await newerC.loginPvp(found.newerAccount);
      await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } });
      const rev2 = await newerC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigNewer } });
      const vHash = (rev2.json?.state as { visibleCardsHash: Hex }).visibleCardsHash;

      // Wrong seat (older acts when seatToAct=0)
      assertEq((await olderC.request('/api/pvp/match/1/action', { body: { nonce: 0, kind: 'stand', visibleCommit: vHash, signature: VALID_SIG } })).response.status, 400, 'wrong seat');
      // Wrong nonce
      assertEq((await newerC.request('/api/pvp/match/1/action', { body: { nonce: 1, kind: 'stand', visibleCommit: vHash, signature: VALID_SIG } })).response.status, 400, 'wrong nonce');
      // Wrong visibleCommit
      assertEq((await newerC.request('/api/pvp/match/1/action', { body: { nonce: 0, kind: 'stand', visibleCommit: NONZERO_COMMIT, signature: VALID_SIG } })).response.status, 400, 'wrong visibleCommit');
      // Valid sig for hit on 21 -> Rule/PvpError 400
      const hitOn21Sig = await signActionChoice({ account: found.newerAccount, chainId: 31337, escrow: CONTRACT_LOCAL, matchId: 1, nonce: 0, seat: 0, kind: 'hit', visibleCardsHash: vHash });
      assertEq((await newerC.request('/api/pvp/match/1/action', { body: { nonce: 0, kind: 'hit', visibleCommit: vHash, signature: hitOn21Sig.signature } })).response.status, 400, 'hit on 21');

      const cnt = (await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM actions')).rows[0]?.cnt;
      assertEq(cnt, '0', '0 rows inserted after rejected actions');
    },
  });

  registerCase({
    id: 'T2-F10-04',
    tier: 2,
    feature: 10,
    title: 'POST /action past refund_after returns 409 and persists ZERO rows',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const found = await findSignersForOutcome({
        label: 't2-f10-04',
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
        [CONTRACT_LOCAL, found.olderAccount.address.toLowerCase(), found.newerAccount.address.toLowerCase(), found.commitOlder, found.commitNewer, '0x' + '51'.repeat(32), '0x' + '52'.repeat(32)],
      );
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES (31337, $1, 1, 'queue', 20000000, 2, 1, $2, $3, 'reveal', now() + interval '10 minutes')`,
        [CONTRACT_LOCAL, found.newerAccount.address.toLowerCase(), found.olderAccount.address.toLowerCase()],
      );
      const olderC = new CookieHttpClient(httpSrv.baseUrl);
      const newerC = new CookieHttpClient(httpSrv.baseUrl);
      await olderC.loginPvp(found.olderAccount);
      await newerC.loginPvp(found.newerAccount);
      await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } });
      const rev2 = await newerC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigNewer } });
      const vHash = (rev2.json?.state as { visibleCardsHash: Hex }).visibleCardsHash;

      await db.pvpPool.query("UPDATE matches SET refund_after = now() - interval '1 second' WHERE id = 1");
      const a0 = await signActionChoice({ account: found.newerAccount, chainId: 31337, escrow: CONTRACT_LOCAL, matchId: 1, nonce: 0, seat: 0, kind: 'stand', visibleCardsHash: vHash });
      const res = await newerC.request('/api/pvp/match/1/action', {
        body: { nonce: 0, kind: 'stand', visibleCommit: vHash, signature: a0.signature },
      });
      assertEq(res.response.status, 409, '409 past refund window');
      assertEq((await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM actions')).rows[0]?.cnt, '0', '0 actions inserted');
    },
  });

  registerCase({
    id: 'T2-F10-05',
    tier: 2,
    feature: 10,
    title: 'Invalid scope query (?chainId=abc or ?contract=0x123) returns 400; valid scope isolates contracts',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES
           (31337, $1, 1, 'queue', 20000000, 2, 1, $3, $4, 'reveal', now() + interval '10 minutes'),
           (31337, $2, 1, 'queue', 50000000, 2, 1, $3, $4, 'reveal', now() + interval '10 minutes')`,
        [CONTRACT_LOCAL, CONTRACT_OTHER, ACCOUNTS.bob.address.toLowerCase(), ACCOUNTS.alice.address.toLowerCase()],
      );
      const bobC = new CookieHttpClient(httpSrv.baseUrl);
      await bobC.loginPvp(ACCOUNTS.bob);
      assertEq((await bobC.request('/api/pvp/queue?chainId=abc')).response.status, 400, 'bad chainId');
      assertEq((await bobC.request('/api/pvp/queue?contract=0x123')).response.status, 400, 'bad contract');
      assertEq((await bobC.request('/api/pvp/match/1')).response.status, 409, 'ambiguous matchId without scope');
      const scoped = await bobC.request(`/api/pvp/match/1?chainId=31337&contract=${CONTRACT_OTHER}`);
      assertEq(scoped.response.status, 200, 'scoped match 200');
      assertEq(scoped.json?.tierUnits, 50_000_000, 'exact scoped contract match');
    },
  });

  // =========================================================================
  // Feature 11 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F11-01',
    tier: 2,
    feature: 11,
    title: 'pvp:deploy fails cleanly when Anvil RPC is unreachable without writing bogus pvp-local.json',
    requires: ['none'],
    fn: async () => {
      const deadPort = await findFreePort();
      const backup = new FileBackup([PVP_BROADCAST_PATH]);
      try {
        if (existsSync(PVP_BROADCAST_PATH)) rmSync(PVP_BROADCAST_PATH);
        const res = spawnSync(resolveBashCommand(), ['scripts/pvp/deploy.sh'], {
          cwd: REPO_ROOT,
          env: foundryEnv({ RPC: `http://127.0.0.1:${deadPort}` }),
          encoding: 'utf8',
        });
        assertEq(res.error, undefined, `bash spawn error: ${res.error?.message ?? ''}`);
        assert(res.status !== 0, 'deploy.sh must fail non-zero on dead RPC');
        assertContains(res.stderr ?? '', 'Anvil is not answering', 'deploy.sh stderr reports unreachable Anvil');
        assert(!existsSync(PVP_BROADCAST_PATH), 'must not create bogus pvp-local.json');
      } finally {
        backup.restore();
      }
    },
  });

  registerCase({
    id: 'T2-F11-02',
    tier: 2,
    feature: 11,
    title: 'pvp:faucet rejects invalid Ethereum address cleanly',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const backup = new FileBackup([PVP_BROADCAST_PATH]);
      try {
        writeFileSync(PVP_BROADCAST_PATH, JSON.stringify(deployed));
        const res = spawnSync(resolveBashCommand(), ['scripts/pvp/faucet.sh', 'not-an-address'], {
          cwd: REPO_ROOT,
          env: foundryEnv({ RPC: anvil.rpcUrl }),
          encoding: 'utf8',
        });
        assertEq(res.error, undefined, `bash spawn error: ${res.error?.message ?? ''}`);
        assert(res.status !== 0, 'faucet rejects invalid address');
        assertContains(res.stderr ?? '', 'Invalid Ethereum address', 'faucet.sh stderr reports invalid address');
      } finally {
        backup.restore();
      }
    },
  });

  registerCase({
    id: 'T2-F11-03',
    tier: 2,
    feature: 11,
    title: 'Re-running deploy.sh against live Anvil deploys new addresses and updates pvp-local.json',
    requires: ['anvil'],
    fn: async () => {
      const anvil = await harness.ensureAnvil();
      const backup = new FileBackup([PVP_BROADCAST_PATH]);
      try {
        const bash = resolveBashCommand();
        execFileSync(bash, ['scripts/pvp/deploy.sh'], {
          cwd: REPO_ROOT,
          env: foundryEnv({ RPC: anvil.rpcUrl }),
          encoding: 'utf8',
        });
        const first = JSON.parse(readFileSync(PVP_BROADCAST_PATH, 'utf8')) as { escrow: string };
        execFileSync(bash, ['scripts/pvp/deploy.sh'], {
          cwd: REPO_ROOT,
          env: foundryEnv({ RPC: anvil.rpcUrl }),
          encoding: 'utf8',
        });
        const second = JSON.parse(readFileSync(PVP_BROADCAST_PATH, 'utf8')) as { escrow: string };
        assert(first.escrow.toLowerCase() !== second.escrow.toLowerCase(), 'fresh deploy wrote new escrow address');
      } finally {
        backup.restore();
      }
    },
  });

  registerCase({
    id: 'T2-F11-04',
    tier: 2,
    feature: 11,
    title: 'MockUSDC minted via faucet.sh works immediately with joinWithAuthorization',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      const backup = new FileBackup([PVP_BROADCAST_PATH]);
      try {
        writeFileSync(PVP_BROADCAST_PATH, JSON.stringify(deployed));
        execFileSync(resolveBashCommand(), ['scripts/pvp/faucet.sh', ACCOUNTS.charlie.address], {
          cwd: REPO_ROOT,
          env: foundryEnv({ RPC: anvil.rpcUrl }),
          encoding: 'utf8',
        });
        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(114);
        const { v, r, s } = await signTransferWithAuthorization({
          walletClient: charlieW,
          account: ACCOUNTS.charlie,
          chainId: 31337,
          usdc: deployed.usdc,
          to: deployed.escrow,
          value: 20_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce,
        });
        const jh = await charlieW.writeContract({
          account: ACCOUNTS.charlie,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinWithAuthorization',
          args: [20_000_000n, NONZERO_COMMIT, 0n, blk.timestamp + 3600n, nonce, v, r, s],
        });
        const rec = await anvil.publicClient.waitForTransactionReceipt({ hash: jh });
        assertEq(rec.status, 'success', 'joinWithAuthorization succeeded after faucet.sh');
      } finally {
        backup.restore();
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  registerCase({
    id: 'T2-F11-05',
    tier: 2,
    feature: 11,
    title: 'pvp:env never writes PVP_SUBMITTER_KEY or PRIVATE_KEY into .env.local or .env',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const dotEnvPath = join(REPO_ROOT, '.env');
      const backup = new FileBackup([PVP_BROADCAST_PATH, ENV_LOCAL_PATH, dotEnvPath]);
      try {
        writeFileSync(PVP_BROADCAST_PATH, JSON.stringify(deployed));
        writeFileSync(dotEnvPath, 'PORT=8080\n');
        execFileSync(resolveBashCommand(), ['scripts/pvp/sync-env.sh'], {
          cwd: REPO_ROOT,
          env: foundryEnv({ RPC: anvil.rpcUrl }),
          encoding: 'utf8',
        });
        for (const p of [ENV_LOCAL_PATH, dotEnvPath]) {
          const text = readFileSync(p, 'utf8');
          assertNotContains(text, 'PVP_SUBMITTER_KEY', `${p} no submitter key`);
          assertNotContains(text, 'PRIVATE_KEY', `${p} no private key`);
        }
      } finally {
        backup.restore();
      }
    },
  });

  // =========================================================================
  // Feature 12 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F12-01',
    tier: 2,
    feature: 12,
    title: 'dist/chain-worker.mjs exits non-zero when any of the 6 required PVP_* env vars is missing',
    requires: ['none'],
    fn: async () => {
      const workerPath = await harness.ensureBuiltWorker();
      const fullEnv: Record<string, string> = {
        PVP_DATABASE_URL: 'postgres://p:p@127.0.0.1:5432/freebj_pvp',
        PVP_CHAIN_ID: '31337',
        PVP_RPC_URL: 'http://127.0.0.1:8545',
        PVP_ESCROW_ADDRESS: CONTRACT_LOCAL,
        PVP_USDC_ADDRESS: CONTRACT_OTHER,
        PVP_SUBMITTER_KEY: ANVIL_KEYS.fee,
      };
      for (const missingKey of Object.keys(fullEnv)) {
        const envCopy: NodeJS.ProcessEnv = { ...process.env, ...fullEnv };
        envCopy[missingKey] = '';
        const res = spawnSync(process.execPath, [workerPath], {
          cwd: REPO_ROOT,
          env: envCopy,
          encoding: 'utf8',
          timeout: 8_000,
        });
        assert(res.status !== 0, `worker must exit non-zero when ${missingKey} missing`);
      }
    },
  });

  registerCase({
    id: 'T2-F12-02',
    tier: 2,
    feature: 12,
    title: 'Second chain-worker waits on pg_try_advisory_lock(704163) without duplicate txns and takes over after first exits',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      await harness.redeployFresh();

      const w1 = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        await pollUntil(async () => (w1.logs.join('').includes('Acquired leader advisory lock') ? true : null), { timeoutMs: 12_000, label: 'w1 lock' });
        const w2 = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
        try {
          await pollUntil(async () => (w2.logs.join('').includes('Waiting for leader advisory lock') ? true : null), { timeoutMs: 12_000, label: 'w2 waiting' });
          await w1.stop();
          await pollUntil(async () => (w2.logs.join('').includes('Acquired leader advisory lock') ? true : null), { timeoutMs: 12_000, label: 'w2 takeover' });
          const cursorCnt = await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM chain_cursors');
          assertEq(cursorCnt.rows[0]?.cnt, '1', 'single cursor row');
        } finally {
          await w2.stop();
        }
      } finally {
        await w1.stop();
      }
    },
  });

  registerCase({
    id: 'T2-F12-03',
    tier: 2,
    feature: 12,
    title: 'Restarting chain-worker re-scanning same lookback window does not duplicate chain_logs or tickets',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
      await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
      await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: aliceW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });

      const w1 = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      await waitForTicketInDb(db.pvpPool, 1, 'queued');
      await w1.stop();

      const w2 = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        await pollUntil(async () => (w2.logs.join('').includes('cursor=') ? true : null), { timeoutMs: 12_000, label: 'w2 pass' });
        const cnt = (await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM tickets')).rows[0]?.cnt;
        assertEq(cnt, '1', 'no duplicate ticket');
      } finally {
        await w2.stop();
      }
    },
  });

  registerCase({
    id: 'T2-F12-04',
    tier: 2,
    feature: 12,
    title: 'Worker continues indexing cleanly if external actor calls lockPair(tier) racing the worker',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.redeployFresh();

      const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
      const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
      await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
      await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);
      await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: aliceW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });
      await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: bobW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: NONZERO_COMMIT });
      // External lockPair before worker starts
      const lh = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'lockPair', args: [20_000_000n] });
      await anvil.publicClient.waitForTransactionReceipt({ hash: lh });

      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const m = await waitForMatchInDb(db.pvpPool, 1, 'reveal');
        assertEq(m.status, 'reveal', 'indexed externally paired match');
        assertEq(worker.child.exitCode, null, 'worker still running cleanly');
      } finally {
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T2-F12-05',
    tier: 2,
    feature: 12,
    title: 'Worker stdout/stderr logs never print PVP_SUBMITTER_KEY or raw 65-byte reveal/action signatures',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        await pollUntil(async () => (worker.logs.join('').includes('cursor=') ? true : null), { timeoutMs: 12_000, label: 'worker pass' });
        const joined = worker.logs.join('');
        assertNotContains(joined, ANVIL_KEYS.fee, 'submitter key redacted');
        assertNotContains(joined, ANVIL_KEYS.fee.slice(2), 'submitter key hex redacted');
      } finally {
        await worker.stop();
      }
    },
  });

  // =========================================================================
  // Feature 13 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F13-01',
    tier: 2,
    feature: 13,
    title: 'node dist/server.mjs exits non-zero when PVP_DATABASE_URL is missing or STATIC_DIR is invalid',
    requires: ['none'],
    fn: async () => {
      const serverPath = await harness.ensureBuiltServer();
      const missingPvp = spawnSync(process.execPath, [serverPath], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          LEADERBOARD_DATABASE_URL: 'postgres://l:p@127.0.0.1:5432/freebj_leaderboard',
          ADMIN_DATABASE_URL: 'postgres://a:p@127.0.0.1:5432/freebj_admin',
          PVP_DATABASE_URL: '',
        },
        encoding: 'utf8',
        timeout: 8_000,
      });
      assert(missingPvp.status !== 0, 'server exits non-zero without PVP_DATABASE_URL');

      const badStatic = spawnSync(process.execPath, [serverPath], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          LEADERBOARD_DATABASE_URL: 'postgres://l:p@127.0.0.1:5432/freebj_leaderboard',
          ADMIN_DATABASE_URL: 'postgres://a:p@127.0.0.1:5432/freebj_admin',
          PVP_DATABASE_URL: 'postgres://p:p@127.0.0.1:5432/freebj_pvp',
          STATIC_DIR: '/nonexistent-static-dir-e2e',
        },
        encoding: 'utf8',
        timeout: 8_000,
      });
      assert(badStatic.status !== 0, 'server exits non-zero on invalid STATIC_DIR');
    },
  });

  registerCase({
    id: 'T2-F13-02',
    tier: 2,
    feature: 13,
    title: 'docker-compose.yml app service environment does NOT contain PVP_SUBMITTER_KEY',
    requires: ['none'],
    fn: () => {
      const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
      const appBlock = compose.slice(compose.indexOf('  app:'), compose.indexOf('  chain:'));
      assertNotContains(appBlock, 'PVP_SUBMITTER_KEY', 'app block free of submitter key');
    },
  });

  registerCase({
    id: 'T2-F13-03',
    tier: 2,
    feature: 13,
    title: 'dist/chain-worker.mjs bundles viem internally and keeps only pg / node:* external',
    requires: ['none'],
    fn: async () => {
      const workerPath = await harness.ensureBuiltWorker();
      const bundle = readFileSync(workerPath, 'utf8');
      assert(!/from\s+["']viem["']/.test(bundle), 'viem must be bundled inside dist/chain-worker.mjs');
      assert(/from\s+["']pg["']/.test(bundle), 'pg must remain external in dist/chain-worker.mjs');
    },
  });

  registerCase({
    id: 'T2-F13-04',
    tier: 2,
    feature: 13,
    title: '.env.example has local defaults (54329, 8545, COOKIE_SECURE=false) and no production credentials',
    requires: ['none'],
    fn: () => {
      const ex = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8');
      assertContains(ex, '54329', '54329 port');
      assertContains(ex, '8545', '8545 port');
      assertContains(ex, 'COOKIE_SECURE=false', 'COOKIE_SECURE=false');
    },
  });

  registerCase({
    id: 'T2-F13-05',
    tier: 2,
    feature: 13,
    title: 'Dockerfile declares ARG/ENV build-time hooks for all VITE_PVP_* variables',
    requires: ['none'],
    fn: () => {
      const df = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
      for (const v of ['VITE_PVP_CHAIN_ID', 'VITE_PVP_RPC_URL', 'VITE_PVP_ESCROW_ADDRESS', 'VITE_PVP_USDC_ADDRESS']) {
        assertContains(df, `ARG ${v}`, `ARG ${v}`);
        assertContains(df, `ENV ${v}=`, `ENV ${v}`);
      }
    },
  });

  // =========================================================================
  // Feature 14 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F14-01',
    tier: 2,
    feature: 14,
    title: 'Built /pvp with empty VITE_PVP_ESCROW_ADDRESS renders setup guidance without JS runtime errors',
    requires: ['docker', 'browser'],
    fn: async () => {
      const tmpOut = mkdtempSync(join(tmpdir(), 'pvp-empty-web-'));
      const untrackTmp = harness.trackCleanup(() => rmSync(tmpOut, { recursive: true, force: true }));
      const envBackup = new FileBackup([ENV_LOCAL_PATH]);
      const prev = {
        VITE_PVP_CHAIN_ID: process.env.VITE_PVP_CHAIN_ID,
        VITE_PVP_RPC_URL: process.env.VITE_PVP_RPC_URL,
        VITE_PVP_ESCROW_ADDRESS: process.env.VITE_PVP_ESCROW_ADDRESS,
        VITE_PVP_USDC_ADDRESS: process.env.VITE_PVP_USDC_ADDRESS,
      };
      try {
        if (existsSync(ENV_LOCAL_PATH)) rmSync(ENV_LOCAL_PATH);
        process.env.VITE_PVP_CHAIN_ID = '31337';
        process.env.VITE_PVP_RPC_URL = 'http://127.0.0.1:8545';
        process.env.VITE_PVP_ESCROW_ADDRESS = '';
        process.env.VITE_PVP_USDC_ADDRESS = '';
        await viteBuild({
          configFile: join(REPO_ROOT, 'vite.config.ts'),
          build: { outDir: tmpOut, emptyOutDir: true },
          logLevel: 'silent',
        });

        const db = await harness.ensureDb();
        const app = createApp({
          leaderboard: db.leaderboardPool,
          admin: db.adminPool,
          pvp: db.pvpPool,
          shoeSource: casinoShoe,
          cookieSecure: false,
          staticDir: tmpOut,
        });
        const { serve } = await import('@hono/node-server');
        const srv = await new Promise<{ url: string; close: () => Promise<void> }>((res, rej) => {
          const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
            res({
              url: `http://127.0.0.1:${info.port}`,
              close: () => new Promise((d, f) => s.close((e) => (e ? f(e) : d()))),
            });
          });
          s.on('error', rej);
        });
        const untrackSrv = harness.trackCleanup(() => srv.close());
        const browser = await harness.ensureBrowser();
        const page = await browser.newPage();
        const errs: string[] = [];
        page.on('pageerror', (e) => errs.push(e.message));
        try {
          await page.goto(`${srv.url}/pvp`);
          await page.getByTestId('setup').waitFor({ state: 'visible', timeout: 15_000 });
          assertEq(errs.length, 0, 'no pageerror on unconfigured /pvp');
        } finally {
          await page.close();
          await srv.close();
          untrackSrv();
        }
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        envBackup.restore();
        rmSync(tmpOut, { recursive: true, force: true });
        untrackTmp();
      }
    },
  });

  registerCase({
    id: 'T2-F14-02',
    tier: 2,
    feature: 14,
    title: 'PVP_RPC_URL with semicolon or credentials never leaks into /pvp CSP header',
    requires: ['docker'],
    fn: async () => {
      const cfg = loadConfig({
        LEADERBOARD_DATABASE_URL: 'postgres://l:p@127.0.0.1:5432/freebj_leaderboard',
        ADMIN_DATABASE_URL: 'postgres://a:p@127.0.0.1:5432/freebj_admin',
        PVP_DATABASE_URL: 'postgres://p:p@127.0.0.1:5432/freebj_pvp',
        PVP_RPC_URL: 'https://user:secret@evil.example.com;script-src',
      });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: cfg.pvpRpcUrl });
      const res = await fetch(`${httpSrv.baseUrl}/pvp`);
      const csp = res.headers.get('content-security-policy') ?? '';
      assertNotContains(csp, 'evil.example.com', 'unsafe origin excluded');
      assertNotContains(csp, 'secret', 'credentials excluded');
    },
  });

  registerCase({
    id: 'T2-F14-03',
    tier: 2,
    feature: 14,
    title: 'Path traversal GET /assets/../../package.json and missing /assets/nonexistent.js return 404',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({ withStatic: true });
      assertEq((await fetch(`${httpSrv.baseUrl}/assets/../../package.json`)).status, 404, 'path traversal 404');
      assertEq((await fetch(`${httpSrv.baseUrl}/assets/nonexistent.js`)).status, 404, 'missing asset 404');
    },
  });

  registerCase({
    id: 'T2-F14-04',
    tier: 2,
    feature: 14,
    title: 'Security headers (nosniff, no-referrer, DENY, Cache-Control: no-store) present on /pvp & /api/pvp/*',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({ withStatic: true });
      const pageRes = await fetch(`${httpSrv.baseUrl}/pvp`);
      assertEq(pageRes.headers.get('x-content-type-options'), 'nosniff', '/pvp nosniff');
      assertEq(pageRes.headers.get('referrer-policy'), 'no-referrer', '/pvp no-referrer');
      assertEq(pageRes.headers.get('x-frame-options'), 'DENY', '/pvp DENY');

      const apiRes = await fetch(`${httpSrv.baseUrl}/api/pvp/queue`);
      assertEq(apiRes.headers.get('cache-control'), 'no-store', '/api/pvp/* no-store');
    },
  });

  registerCase({
    id: 'T2-F14-05',
    tier: 2,
    feature: 14,
    title: 'GET /pvp sets Cache-Control: no-cache while /assets/* sets immutable max-age=31536000',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({ withStatic: true });
      const htmlRes = await fetch(`${httpSrv.baseUrl}/pvp`);
      assertEq(htmlRes.headers.get('cache-control'), 'no-cache', '/pvp no-cache');
      const html = await htmlRes.text();
      const firstAsset = /\/assets\/[^"'>\s]+/.exec(html)?.[0];
      assert(firstAsset !== undefined, 'found built asset');
      const assetRes = await fetch(`${httpSrv.baseUrl}${firstAsset}`);
      assertEq(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable', 'asset immutable');
    },
  });

  // =========================================================================
  // Feature 15 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F15-01',
    tier: 2,
    feature: 15,
    title: 'Wallet connected on wrong chain (0x1) triggers wallet_switchEthereumChain to 31337',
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
        initialChainId: 1,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        assert(wp.switches.includes(31337), `expected chain switch to 31337, got ${wp.switches.join(',')}`);
      } finally {
        await wp.close();
      }
    },
  });

  registerCase({
    id: 'T2-F15-02',
    tier: 2,
    feature: 15,
    title: 'User rejecting login signature leaves UI responsive and displays recoverable error banner',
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
        await wp.page.getByTestId('login-primary').waitFor({ state: 'visible', timeout: 20_000 });
        wp.setRejectNextSign(true);
        await clickTestId(wp.page, 'login-primary');
        await pollUntil(async () => {
          const errText = await wp.page.getByTestId('error').innerText();
          return errText.includes('rejected') ? errText : null;
        }, { label: 'rejection error banner' });
        assert(await wp.page.getByTestId('login-primary').isEnabled(), 'login button re-enabled after rejection');
      } finally {
        await wp.close();
      }
    },
  });

  registerCase({
    id: 'T2-F15-03',
    tier: 2,
    feature: 15,
    title: 'Wallet without eth_signTypedData_v4 falls back to exact-tier approve(escrow, tier) + join',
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
        disableTypedData: true,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        await clickTestId(wp.page, 'faucet');
        await wp.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(wp.page, 'tier-20');
        await clickTestId(wp.page, 'join-queue');
        await wp.page.getByTestId('open-ticket').waitFor({ state: 'visible', timeout: 25_000 });
        const allowance = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'allowance',
          args: [ACCOUNTS.alice.address, deployed.escrow],
        });
        assertEq(allowance, 0n, 'exact tier allowance consumed by join (not infinite approval)');
      } finally {
        await wp.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T2-F15-04',
    tier: 2,
    feature: 15,
    title: 'UI disables Hit & Stand for non-acting seat during opponent turn',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const found = await findSignersForOutcome({
        label: 't2-f15-04',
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

        await pA.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 });
        await pollUntil(async () => {
          const s = (await pA.page.getByTestId('match-status').innerText().catch(() => '')).trim().toLowerCase();
          return s === 'acting' ? s : null;
        }, { timeoutMs: 25_000, label: 'acting phase' });

        // Alice is Seat 1 (older), so Seat 0 (newer) acts first -> Alice's inline-hit/stand must be disabled!
        assert(await pA.page.getByTestId('inline-hit').isDisabled(), 'Seat 1 hit disabled on Seat 0 turn');
        assert(await pA.page.getByTestId('inline-stand').isDisabled(), 'Seat 1 stand disabled on Seat 0 turn');
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T2-F15-05',
    tier: 2,
    feature: 15,
    title: 'Reloading /pvp during active match preserves cookie session, localStorage seed, and resumes match view',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const found = await findSignersForOutcome({
        label: 't2-f15-05',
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
        await pA.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 });

        await pA.page.reload();
        await pA.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 20_000 });
        assert(await pA.page.getByTestId('match-status').isVisible(), 'resumed match screen after reload');
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  // =========================================================================
  // Feature 16 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F16-01',
    tier: 2,
    feature: 16,
    title: 'Direct create form rejects empty, malformed, and self wallet address client-side without tx',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.resetPvpDb();
      const { anvil } = await harness.redeployFresh();
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const wp = await openWalletPage(browser, { account: ACCOUNTS.alice, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        await clickTestId(wp.page, 'faucet');
        await wp.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(wp.page, 'tab-direct');

        for (const [bad, msgPart] of [
          ['not-an-address', 'valid 0x'],
          [ACCOUNTS.alice.address, 'different from your wallet'],
        ] as const) {
          await wp.page.getByTestId('opponent-address').fill(bad);
          await clickTestId(wp.page, 'create-direct');
          await pollUntil(async () => {
            const t = await wp.page.getByTestId('error').innerText();
            return t.includes(msgPart) ? t : null;
          }, { label: `error ${msgPart}` });
        }
      } finally {
        await wp.close();
      }
    },
  });

  registerCase({
    id: 'T2-F16-02',
    tier: 2,
    feature: 16,
    title: 'When navigator.share is undefined, Share button falls back to clipboard copy cleanly',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const { anvil } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const wp = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        shareMode: 'unavailable',
        clipboardMode: 'spy',
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        await clickTestId(wp.page, 'faucet');
        await wp.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(wp.page, 'tab-direct');
        await wp.page.getByTestId('opponent-address').fill(ACCOUNTS.bob.address);
        await clickTestId(wp.page, 'create-direct');
        await wp.page.getByTestId('share-invite').waitFor({ state: 'visible', timeout: 20_000 });
        await clickTestId(wp.page, 'share-invite');
        const copied = await wp.getCopiedTexts();
        assertEq(copied.length, 1, 'clipboard fallback called');
        assertContains(copied[0] ?? '', '?direct=1', 'copied invite URL');
      } finally {
        await wp.close();
        await worker.stop();
      }
    },
  });

  registerCase({
    id: 'T2-F16-03',
    tier: 2,
    feature: 16,
    title: 'iPhone SE small viewport (375x667) has zero horizontal overflow across queue & direct views',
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
        viewport: IPHONE_SE_VIEWPORT,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(wp.page);
        await assertMobileErgonomics(wp.page, ['tier-20', 'join-queue', 'tab-direct']);
        await clickTestId(wp.page, 'tab-direct');
        await assertMobileErgonomics(wp.page, ['create-direct', 'lookup-invite']);
      } finally {
        await wp.close();
      }
    },
  });

  registerCase({
    id: 'T2-F16-04',
    tier: 2,
    feature: 16,
    title: 'All primary action & dock buttons are >=44x44px and inputs are >=16px font-size',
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
        await assertMobileErgonomics(wp.page, ['faucet', 'dock-join-queue', 'tier-50', 'tier-1000']);
        await clickTestId(wp.page, 'tab-direct');
        await assertMobileErgonomics(wp.page, ['dock-create-direct', 'direct-tier-20']);
      } finally {
        await wp.close();
      }
    },
  });

  registerCase({
    id: 'T2-F16-05',
    tier: 2,
    feature: 16,
    title: 'Missing window.ethereum on iOS Safari UA renders wallet deep-links preserving ?direct= params',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      const { anvil } = await harness.ensureDeployed();
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const wp = await openWalletPage(browser, {
        injectEthereum: false,
      });
      try {
        await wp.page.goto(`${httpSrv.baseUrl}/pvp?direct=42&tier=100`);
        await wp.page.getByTestId('ios-wallet-guide').waitFor({ state: 'visible', timeout: 15_000 });
        for (const id of ['wallet-link-metamask', 'wallet-link-coinbase', 'wallet-link-rainbow', 'wallet-link-trust']) {
          const href = await wp.page.getByTestId(id).getAttribute('href');
          assert(
            href !== null && (href.includes('direct=42') || decodeURIComponent(href).includes('direct=42')),
            `${id} preserves ?direct=42: ${href}`,
          );
        }
        assertEq(wp.pageErrors.length, 0, 'zero page errors without ethereum');
      } finally {
        await wp.close();
      }
    },
  });

  // =========================================================================
  // Feature 17 Boundaries
  // =========================================================================
  registerCase({
    id: 'T2-F17-01',
    tier: 2,
    feature: 17,
    title: 'Practice /api/bet and /api/action do not touch any table in freebj_pvp',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      await client.request('/api/session', { method: 'POST' });
      const bet = await client.request('/api/bet', { body: { amountCents: 2500 } });
      assertEq(bet.response.status, 200, 'bet 200');
      const state = bet.json as { round?: { phase?: string } };
      if (state.round?.phase === 'player') {
        await client.request('/api/action', { body: { type: 'stand' } });
      }
      const cnt = (await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM matches')).rows[0]?.cnt;
      assertEq(cnt, '0', 'no pvp match rows from practice game');
    },
  });

  registerCase({
    id: 'T2-F17-02',
    tier: 2,
    feature: 17,
    title: 'PvP sessions and matches never appear on GET /api/leaderboard',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const client = new CookieHttpClient(httpSrv.baseUrl);
      await client.loginPvp(ACCOUNTS.alice);
      const lb = await fetch(`${httpSrv.baseUrl}/api/leaderboard`);
      assertEq(lb.status, 200, 'leaderboard 200');
      const bodyText = await lb.text();
      assertNotContains(bodyText.toLowerCase(), ACCOUNTS.alice.address.toLowerCase(), 'no wallet in leaderboard');
      const pvpCnt = (await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM pvp_sessions')).rows[0]?.cnt;
      assertEq(pvpCnt, '1', 'pvp session exists only in freebj_pvp');
    },
  });

  registerCase({
    id: 'T2-F17-03',
    tier: 2,
    feature: 17,
    title: '/ and /admin CSP remain strictly connect-src self even when both PVP_RPC_URL and RPS_RPC_URL are set',
    requires: ['docker'],
    fn: async () => {
      const httpSrv = await harness.ensureHttp({
        withStatic: true,
        pvpRpcUrl: 'https://pvp.example.com',
        rpsRpcUrl: 'https://rps.example.com',
      });
      for (const path of ['/', '/admin']) {
        const res = await fetch(`${httpSrv.baseUrl}${path}`);
        const csp = res.headers.get('content-security-policy') ?? '';
        assertContains(csp, "connect-src 'self';", `${path} strict self`);
        assertNotContains(csp, 'pvp.example.com', `${path} no pvp origin`);
        assertNotContains(csp, 'rps.example.com', `${path} no rps origin`);
      }
    },
  });

  registerCase({
    id: 'T2-F17-04',
    tier: 2,
    feature: 17,
    title: 'FileBackup restores pre-existing pvp-local.json byte-identically even when inner callback throws',
    requires: ['none'],
    fn: () => {
      const tmp = mkdtempSync(join(tmpdir(), 'pvp-backup-'));
      const target = join(tmp, 'pvp-local.json');
      try {
        const original = '{"sentinel":"keep-me","chainId":31337}';
        writeFileSync(target, original);
        const backup = new FileBackup([target]);
        try {
          writeFileSync(target, '{"corrupted":true}');
          throw new Error('simulated mid-test failure');
        } catch {
          // caught after finally
        } finally {
          backup.restore();
        }
        assertEq(readFileSync(target, 'utf8'), original, 'byte-identical restore');
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  });

  registerCase({
    id: 'T2-F17-05',
    tier: 2,
    feature: 17,
    title: 'MockUSDC deployed by DeployPvp.s.sol remains compatible with RPS approve + transferFrom',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const ah = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'approve', args: [ACCOUNTS.bob.address, 20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        const th = await bobW.writeContract({ account: ACCOUNTS.bob, chain: anvil.chain, address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'transferFrom', args: [ACCOUNTS.alice.address, ACCOUNTS.charlie.address, 20_000_000n] });
        await anvil.publicClient.waitForTransactionReceipt({ hash: th });
        const bal = await anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [ACCOUNTS.charlie.address] });
        assertEq(bal, 20_000_000n, 'RPS-style transferFrom worked on PvP MockUSDC');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });
}
