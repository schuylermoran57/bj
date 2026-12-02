import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Address, type Hex } from 'viem';
import { createApp } from '../../../src/app.ts';
import { casinoShoe } from '../../../src/game/shoe.ts';
import { playPvp } from '../../../src/game/pvp.ts';
import {
  assert,
  assertContains,
  assertEq,
  assertNotContains,
  assertRevertError,
  pollUntil,
} from '../lib/assert.ts';
import {
  ACCOUNTS,
  ANVIL_KEYS,
  findEventArg,
  FULL_ESCROW_ABI,
  FULL_USDC_ABI,
  increaseAnvilTime,
  makeWallet,
  mintUsdc,
  randomNonce32,
  REPO_ROOT,
  revertAnvil,
  signActionChoice,
  signRevealSeed,
  signTransferWithAuthorization,
  snapshotAnvil,
} from '../lib/chain.ts';
import { harness } from '../lib/harness.ts';
import { CookieHttpClient } from '../lib/http.ts';
import {
  approveAndJoinQueue,
  buildSignedActions,
  clickTestId,
  connectAndLoginUi,
  findSignersForOutcome,
  fundAnvilAccount,
  loadHandsFixture,
  playStandoutMatchInPages,
  waitForMatchInDb,
  waitForTicketInDb,
} from '../lib/pvp-helpers.ts';
import { registerCase } from '../lib/registry.ts';
import { openWalletPage } from '../lib/wallet.ts';

const ZERO_COMMIT = (`0x${'00'.repeat(31)}01`) as Hex;

function collectProdDepNames(pkgRoot: string, seedNames: readonly string[]): string[] {
  const visited = new Set<string>();
  const queue = [...seedNames];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (visited.has(name)) continue;
    const pkgJsonPath = join(pkgRoot, 'node_modules', name, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    visited.add(name);
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    for (const dep of Object.keys(parsed.dependencies ?? {})) {
      if (!visited.has(dep)) queue.push(dep);
    }
  }
  return Array.from(visited);
}

export function registerTier3(): void {
  // T3-01: Engine + Fixture + Escrow.settle (F01 + F02 + F03 + F08)
  registerCase({
    id: 'T3-01',
    tier: 3,
    feature: 8,
    title: 'Engine <-> Fixture <-> Escrow.settle parity across canonical outcomes on Anvil',
    requires: ['anvil'],
    fn: async () => {
      const fixture = loadHandsFixture();
      assertEq(fixture.version, 1, 'fixture version');
      assert(fixture.cases.length >= 6, 'fixture cases present');
      for (const c of fixture.cases) {
        const played = playPvp({
          matchId: c.matchId,
          sigNewer: c.sigNewer,
          sigOlder: c.sigOlder,
          actions: c.actions,
        });
        assertEq(played.result, c.result, `fixture ${c.name} result`);
      }

      const { anvil, deployed } = await harness.redeployFresh();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const scenarios = [
          {
            label: 't3-01-win',
            actions: [
              { seat: 0 as const, kind: 'stand' as const },
              { seat: 1 as const, kind: 'stand' as const },
            ],
            predicate: (p: ReturnType<typeof playPvp>) =>
              p.done && !p.dealer.natural && p.result === 'newer',
          },
          {
            label: 't3-01-push',
            actions: [
              { seat: 0 as const, kind: 'stand' as const },
              { seat: 1 as const, kind: 'stand' as const },
            ],
            predicate: (p: ReturnType<typeof playPvp>) =>
              p.done && !p.dealer.natural && p.result === 'push',
          },
          {
            label: 't3-01-dealer-nat',
            actions: [] as { seat: 0 | 1; kind: 'hit' | 'stand' }[],
            predicate: (p: ReturnType<typeof playPvp>) => p.done && p.dealer.natural,
          },
          {
            label: 't3-01-hit-stand',
            actions: [
              { seat: 0 as const, kind: 'hit' as const },
              { seat: 0 as const, kind: 'stand' as const },
              { seat: 1 as const, kind: 'stand' as const },
            ],
            predicate: (p: ReturnType<typeof playPvp>) =>
              p.done && !p.dealer.natural && !p.seat0.busted && p.result !== null,
          },
        ];

        for (let idx = 0; idx < scenarios.length; idx += 1) {
          const sc = scenarios[idx]!;
          const matchId = idx + 1;
          const ticketOlder = idx * 2 + 1;
          const ticketNewer = idx * 2 + 2;

          const found = await findSignersForOutcome({
            label: sc.label,
            chainId: 31337,
            escrow: deployed.escrow,
            matchId,
            ticketNewer,
            ticketOlder,
            actions: sc.actions,
            predicate: sc.predicate,
            maxTries: 2000,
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
          await mintUsdc(
            anvil.publicClient,
            olderW,
            deployed.usdc,
            found.olderAccount.address,
            20_000_000n,
          );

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
            matchId,
            sigNewer: found.sigNewer,
            sigOlder: found.sigOlder,
            newerAccount: found.newerAccount,
            olderAccount: found.olderAccount,
            actions: sc.actions,
          });

          const sh = await olderW.writeContract({
            account: found.olderAccount,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'settle',
            args: [BigInt(matchId), found.sigNewer, found.sigOlder, signedActs],
          });
          const rec = await anvil.publicClient.waitForTransactionReceipt({ hash: sh });
          const expectedRes =
            found.played.result === 'newer' ? 0 : found.played.result === 'older' ? 1 : 2;
          const expectedFee = expectedRes === 2 ? 0n : 40_000n;
          assertEq(Number(findEventArg(rec, 'Settled', 'result')), expectedRes, `${sc.label} result`);
          assertEq(findEventArg<bigint>(rec, 'Settled', 'fee'), expectedFee, `${sc.label} fee`);
        }
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // T3-02: EIP-3009 + FIFO Queue (F04 + F05)
  registerCase({
    id: 'T3-02',
    tier: 3,
    feature: 5,
    title: 'EIP-3009 joinWithAuthorization pairs cleanly with approve+join in FIFO lockPair and blocks nonce replay',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 100_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 50_000_000n);

        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(302);
        const { commit: aliceCommit } = await signRevealSeed(ACCOUNTS.alice, 31337, deployed.escrow, 1);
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

        const j1 = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinWithAuthorization',
          args: [50_000_000n, aliceCommit, 0n, blk.timestamp + 3600n, nonce, v, r, s],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: j1 });

        const { commit: bobCommit } = await signRevealSeed(ACCOUNTS.bob, 31337, deployed.escrow, 2);
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: bobW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 50_000_000n,
          commit: bobCommit,
        });

        const lh = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'lockPair',
          args: [50_000_000n],
        });
        const lRec = await anvil.publicClient.waitForTransactionReceipt({ hash: lh });
        assertEq(findEventArg<bigint>(lRec, 'Paired', 'ticketOlder'), 1n, 'Alice older');
        assertEq(findEventArg<bigint>(lRec, 'Paired', 'ticketNewer'), 2n, 'Bob newer');

        const used = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'authorizationState',
          args: [ACCOUNTS.alice.address, nonce],
        });
        assertEq(used, true, 'EIP-3009 nonce marked used');

        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'joinWithAuthorization',
            args: [50_000_000n, aliceCommit, 0n, blk.timestamp + 3600n, nonce, v, r, s],
          }),
          'AuthorizationAlreadyUsed',
        );
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // T3-03: EIP-3009 + Direct Pairing (F04 + F06)
  registerCase({
    id: 'T3-03',
    tier: 3,
    feature: 6,
    title: 'createDirectWithAuthorization + joinDirectWithAuthorization pair via EIP-3009 leaving tierQueues empty',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.ensureDeployed();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 100_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 100_000_000n);
        const blk = await anvil.publicClient.getBlock();

        const nA = randomNonce32(3031);
        const nB = randomNonce32(3032);
        const authA = await signTransferWithAuthorization({
          walletClient: aliceW,
          account: ACCOUNTS.alice,
          chainId: 31337,
          usdc: deployed.usdc,
          to: deployed.escrow,
          value: 100_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce: nA,
        });
        const authB = await signTransferWithAuthorization({
          walletClient: bobW,
          account: ACCOUNTS.bob,
          chainId: 31337,
          usdc: deployed.usdc,
          to: deployed.escrow,
          value: 100_000_000n,
          validAfter: 0n,
          validBefore: blk.timestamp + 3600n,
          nonce: nB,
        });

        const ch = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirectWithAuthorization',
          args: [
            100_000_000n,
            ZERO_COMMIT,
            ACCOUNTS.bob.address,
            0n,
            blk.timestamp + 3600n,
            nA,
            authA.v,
            authA.r,
            authA.s,
          ],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });

        const jh = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinDirectWithAuthorization',
          args: [1n, ZERO_COMMIT, 0n, blk.timestamp + 3600n, nB, authB.v, authB.r, authB.s],
        });
        const jRec = await anvil.publicClient.waitForTransactionReceipt({ hash: jh });
        assertEq(findEventArg<bigint>(jRec, 'DirectJoined', 'matchId'), 1n, 'direct match 1 paired');

        const q = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'tierQueues',
          args: [100_000_000n],
        });
        assertEq(q[0], 0n, 'FIFO head empty');
        assertEq(q[1], 0n, 'FIFO tail empty');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });

  // T3-04: Direct Pairing <-> FIFO Queue Isolation across Worker & HTTP API (F05 + F06 + F10 + F12)
  registerCase({
    id: 'T3-04',
    tier: 3,
    feature: 6,
    title: 'Direct match isolates from FIFO queue across Escrow, Worker, and /api/pvp/queue',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp();
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        const danW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.dan);
        for (const acc of [ACCOUNTS.alice, ACCOUNTS.bob, ACCOUNTS.charlie, ACCOUNTS.dan]) {
          await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, acc.address, 20_000_000n);
        }

        // Carol joins public FIFO tier 20 (#1)
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: charlieW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        await waitForTicketInDb(db.pvpPool, 1, 'queued');

        // Alice & Bob create and join Direct at tier 20 (#2 -> #3 -> match #1)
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
        const jh = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinDirect',
          args: [2n, ZERO_COMMIT],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: jh });

        const m1 = await waitForMatchInDb(db.pvpPool, 1, 'reveal');
        assertEq(m1.mode, 'direct', 'direct match 1');

        // Queue API still shows exactly 1 queued (Carol) in tier 20
        const carolC = new CookieHttpClient(httpSrv.baseUrl);
        await carolC.loginPvp(ACCOUNTS.charlie);
        const qRes = await carolC.request('/api/pvp/queue');
        const tiers = qRes.json?.tiers as { tierUnits: number; queuedCount: number; place: number | null }[];
        const t20 = tiers.find((t) => t.tierUnits === 20_000_000)!;
        assertEq(t20.queuedCount, 1, 'FIFO count excludes direct');
        assertEq(t20.place, 0, 'Carol is #1 in line');

        await assertRevertError(
          charlieW.writeContract({
            account: ACCOUNTS.charlie,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'lockPair',
            args: [20_000_000n],
          }),
          'NotEnoughTickets',
        );

        // Dan joins FIFO tier 20 (#4) -> worker lockPair pairs Carol & Dan in match #2
        await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: danW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        const m2 = await waitForMatchInDb(db.pvpPool, 2, 'reveal');
        assertEq(m2.mode, 'queue', 'FIFO match 2');
        assertEq(m2.wallet_older, ACCOUNTS.charlie.address.toLowerCase(), 'Carol older');
        assertEq(m2.wallet_newer, ACCOUNTS.dan.address.toLowerCase(), 'Dan newer');
      } finally {
        await worker.stop();
      }
    },
  });

  // T3-05: Escrow <-> DB <-> Worker Indexer (F05 + F07 + F12)
  registerCase({
    id: 'T3-05',
    tier: 3,
    feature: 12,
    title: 'Worker indexes Queued -> Cancelled -> Queued -> Queued -> Paired lifecycle accurately',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 40_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 20_000_000n);

        // Ticket 1: Alice joins then cancels
        const t1 = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        await waitForTicketInDb(db.pvpPool, t1.ticketId, 'queued');
        const ch = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'cancel',
          args: [BigInt(t1.ticketId)],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
        await waitForTicketInDb(db.pvpPool, t1.ticketId, 'closed');

        // Ticket 2 (Alice) & Ticket 3 (Bob) -> paired into Match 1
        const t2 = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        const t3 = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: bobW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        const m = await waitForMatchInDb(db.pvpPool, 1, 'reveal');
        assertEq(m.ticket_older, String(t2.ticketId), 'ticketOlder');
        assertEq(m.ticket_newer, String(t3.ticketId), 'ticketNewer');
      } finally {
        await worker.stop();
      }
    },
  });

  // T3-06: Auth Session <-> HTTP API (F09 + F10)
  registerCase({
    id: 'T3-06',
    tier: 3,
    feature: 9,
    title: 'Alice logout invalidates her session for GET /match/:id while Bob session remains active',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const contract = '0x1111111111111111111111111111111111111111';
      await db.pvpPool.query(
        `INSERT INTO matches (chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older, status, refund_after)
         VALUES (31337, $1, 1, 'queue', 20000000, 2, 1, $2, $3, 'reveal', now() + interval '10 minutes')`,
        [contract, ACCOUNTS.bob.address.toLowerCase(), ACCOUNTS.alice.address.toLowerCase()],
      );

      const aliceC = new CookieHttpClient(httpSrv.baseUrl);
      const bobC = new CookieHttpClient(httpSrv.baseUrl);
      await aliceC.loginPvp(ACCOUNTS.alice);
      await bobC.loginPvp(ACCOUNTS.bob);

      assertEq((await aliceC.request('/api/pvp/match/1')).response.status, 200, 'alice before logout');
      await aliceC.request('/api/pvp/logout', { method: 'POST' });

      assertEq((await aliceC.request('/api/pvp/match/1')).response.status, 401, 'alice after logout');
      assertEq((await bobC.request('/api/pvp/match/1')).response.status, 200, 'bob unaffected');
    },
  });

  // T3-07: Engine <-> HTTP API <-> Hole Hiding (F02 + F10)
  registerCase({
    id: 'T3-07',
    tier: 3,
    feature: 10,
    title: 'GET /match/:id redacts dealer hole card and reveal sigs until final action moves match to ready',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      await harness.resetPvpDb();
      const httpSrv = await harness.ensureHttp();
      const contract = '0x1111111111111111111111111111111111111111' as Address;

      const found = await findSignersForOutcome({
        label: 't3-07',
        chainId: 31337,
        escrow: contract,
        matchId: 1,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [],
        predicate: (p) => !p.dealer.natural && p.seat0.total < 21,
      });

      await db.pvpPool.query(
        `INSERT INTO tickets (chain_id, contract, id, wallet, mode, tier_units, commit_hash, queue_index, status, join_tx, match_id, queued_at)
         VALUES
           (31337, $1, 1, $2, 'queue', 20000000, $4, 1, 'paired', $6, 1, now()),
           (31337, $1, 2, $3, 'queue', 20000000, $5, 2, 'paired', $7, 1, now())`,
        [
          contract,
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
        [contract, found.newerAccount.address.toLowerCase(), found.olderAccount.address.toLowerCase()],
      );

      const newerC = new CookieHttpClient(httpSrv.baseUrl);
      const olderC = new CookieHttpClient(httpSrv.baseUrl);
      await newerC.loginPvp(found.newerAccount);
      await olderC.loginPvp(found.olderAccount);

      await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } });
      await newerC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigNewer } });

      const actingView = await newerC.request('/api/pvp/match/1');
      assertEq(actingView.json?.status, 'acting', 'acting');
      assertEq(actingView.json?.sigNewer, undefined, 'sigNewer hidden in acting');
      assertEq(actingView.json?.sigOlder, undefined, 'sigOlder hidden in acting');
      const st0 = actingView.json?.state as {
        dealerCards: unknown[];
        dealerTotal: number | null;
        visibleCardsHash: Hex;
      };
      assertEq(st0.dealerCards.length, 1, 'only dealer up card exposed');
      assertEq(st0.dealerTotal, null, 'dealerTotal null');

      const a0 = await signActionChoice({
        account: found.newerAccount,
        chainId: 31337,
        escrow: contract,
        matchId: 1,
        nonce: 0,
        seat: 0,
        kind: 'stand',
        visibleCardsHash: st0.visibleCardsHash,
      });
      const r0 = await newerC.request('/api/pvp/match/1/action', {
        body: { nonce: 0, kind: 'stand', visibleCommit: st0.visibleCardsHash, signature: a0.signature },
      });
      const st1 = r0.json?.state as {
        dealerCards: unknown[];
        dealerTotal: number | null;
        visibleCardsHash: Hex;
      };
      assertEq(st1.dealerCards.length, 1, 'hole still hidden during seat 1 turn');

      const a1 = await signActionChoice({
        account: found.olderAccount,
        chainId: 31337,
        escrow: contract,
        matchId: 1,
        nonce: 1,
        seat: 1,
        kind: 'stand',
        visibleCardsHash: st1.visibleCardsHash,
      });
      const r1 = await olderC.request('/api/pvp/match/1/action', {
        body: { nonce: 1, kind: 'stand', visibleCommit: st1.visibleCardsHash, signature: a1.signature },
      });
      assertEq(r1.json?.status, 'ready', 'ready');
      assertEq(r1.json?.sigNewer, found.sigNewer, 'sigNewer exposed at ready');
      assertEq(r1.json?.sigOlder, found.sigOlder, 'sigOlder exposed at ready');
      const stFinal = r1.json?.state as { dealerCards: unknown[]; dealerTotal: number | null };
      assert(stFinal.dealerCards.length >= 2, 'full dealer cards exposed at ready');
      assert(stFinal.dealerTotal !== null, 'dealerTotal exposed at ready');
    },
  });

  // T3-08: HTTP API <-> Worker settle (F10 + F12 + F08)
  registerCase({
    id: 'T3-08',
    tier: 3,
    feature: 12,
    title: 'API reveal/actions reach ready and Worker automatically submits settle + indexes settleTx',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp();
      try {
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const found = await findSignersForOutcome({
          label: 't3-08',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural,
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
        await mintUsdc(
          anvil.publicClient,
          olderW,
          deployed.usdc,
          found.olderAccount.address,
          20_000_000n,
        );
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

        await waitForMatchInDb(db.pvpPool, 1, 'settled');
        const apiView = await newerC.request('/api/pvp/match/1');
        assertEq(apiView.json?.status, 'settled', 'API shows settled');
        assert(typeof apiView.json?.settleTx === 'string' && apiView.json.settleTx.startsWith('0x'), 'settleTx exposed');
      } finally {
        await worker.stop();
      }
    },
  });

  // T3-09: Timeout Window <-> API <-> Escrow (F05 + F10)
  registerCase({
    id: 'T3-09',
    tier: 3,
    feature: 5,
    title: 'Elapsed refund window blocks API action (409), permits Escrow.refundMatch, and Worker indexes refunded',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp();
      try {
        const found = await findSignersForOutcome({
          label: 't3-09',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions: [],
          predicate: (p) => !p.dealer.natural,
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
        await mintUsdc(
          anvil.publicClient,
          olderW,
          deployed.usdc,
          found.olderAccount.address,
          20_000_000n,
        );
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

        const olderC = new CookieHttpClient(httpSrv.baseUrl);
        const newerC = new CookieHttpClient(httpSrv.baseUrl);
        await olderC.loginPvp(found.olderAccount);
        await newerC.loginPvp(found.newerAccount);
        await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } });
        const rev2 = await newerC.request('/api/pvp/match/1/reveal', {
          body: { signature: found.sigNewer },
        });
        const vHash = (rev2.json?.state as { visibleCardsHash: Hex }).visibleCardsHash;

        await increaseAnvilTime(anvil.testClient, 601);
        await db.pvpPool.query("UPDATE matches SET refund_after = now() - interval '1 second' WHERE id = 1");

        const actSig = await signActionChoice({
          account: found.newerAccount,
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          nonce: 0,
          seat: 0,
          kind: 'stand',
          visibleCardsHash: vHash,
        });
        const actRes = await newerC.request('/api/pvp/match/1/action', {
          body: { nonce: 0, kind: 'stand', visibleCommit: vHash, signature: actSig.signature },
        });
        assertEq(actRes.response.status, 409, 'API rejects action past refund window');

        const rh = await olderW.writeContract({
          account: found.olderAccount,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'refundMatch',
          args: [1n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: rh });

        const refunded = await waitForMatchInDb(db.pvpPool, 1, 'refunded');
        assertEq(refunded.fee_units, '0', '0 fee on refund');
        const claims = await db.pvpPool.query<{ cnt: string }>(
          "SELECT count(*)::text AS cnt FROM claims WHERE match_id = 1 AND kind = 'refund'",
        );
        assertEq(claims.rows[0]?.cnt, '2', 'both refund claims indexed');
      } finally {
        await worker.stop();
      }
    },
  });

  // T3-10: Pause <-> Active Match & Worker (F05 + F06 + F12)
  registerCase({
    id: 'T3-10',
    tier: 3,
    feature: 5,
    title: 'Escrow.pause blocks new join/createDirect while queued cancel, API actions, worker settle, and claim succeed',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp();
      try {
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const found = await findSignersForOutcome({
          label: 't3-10',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural && p.result !== 'push',
          olderAccount: ACCOUNTS.bob,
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
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice); // owner
        const olderW = makeWallet(anvil.chain, anvil.rpcUrl, found.olderAccount);
        const newerW = makeWallet(anvil.chain, anvil.rpcUrl, found.newerAccount);
        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, found.olderAccount.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.charlie.address, 50_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);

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
        const charlieT = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: charlieW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 50_000_000n,
          commit: ZERO_COMMIT,
        });
        await waitForMatchInDb(db.pvpPool, 1, 'reveal');
        await waitForTicketInDb(db.pvpPool, charlieT.ticketId, 'queued');

        // Owner pauses contract
        const ph = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'pause',
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ph });

        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'join',
            args: [20_000_000n, ZERO_COMMIT],
          }),
          'EnforcedPause',
        );
        await assertRevertError(
          aliceW.writeContract({
            account: ACCOUNTS.alice,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'createDirect',
            args: [20_000_000n, ZERO_COMMIT, ACCOUNTS.bob.address],
          }),
          'EnforcedPause',
        );

        // Queued Charlie cancels & claims while paused
        const ch = await charlieW.writeContract({
          account: ACCOUNTS.charlie,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'cancel',
          args: [BigInt(charlieT.ticketId)],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
        const clh = await charlieW.writeContract({
          account: ACCOUNTS.charlie,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'claim',
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: clh });
        await waitForTicketInDb(db.pvpPool, charlieT.ticketId, 'closed');

        // Active match finishes via API and worker settles while paused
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

        await waitForMatchInDb(db.pvpPool, 1, 'settled');
      } finally {
        await worker.stop();
      }
    },
  });

  // T3-11: Deploy Scripts <-> /pvp Vite Build (F11 + F14)
  registerCase({
    id: 'T3-11',
    tier: 3,
    feature: 14,
    title: 'Fresh DeployPvp -> Vite build -> Hono /pvp serves matching addresses and connects to Anvil RPC',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.resetPvpDb();
      const { anvil, deployed } = await harness.redeployFresh();
      await harness.ensureBuiltWeb();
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
        const bal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.alice.address],
        });
        assertEq(bal, 100_000_000_000n, 'UI faucet hit freshly deployed MockUSDC');
      } finally {
        await wp.close();
      }
    },
  });

  // T3-12: Worker Bundle <-> Production Deps (F12 + F13)
  registerCase({
    id: 'T3-12',
    tier: 3,
    feature: 13,
    title: 'dist/chain-worker.mjs runs in isolated viem-free production module tree (pg external only)',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.ensureDeployed();
      const workerOut = await harness.ensureBuiltWorker();

      const isoDir = mkdtempSync(join(tmpdir(), 'pvp-prod-worker-'));
      const untrackDir = harness.trackCleanup(() => rmSync(isoDir, { recursive: true, force: true }));
      try {
        writeFileSync(join(isoDir, 'package.json'), '{"name":"prod-worker-check","type":"module"}\n');
        cpSync(workerOut, join(isoDir, 'chain-worker.mjs'));
        mkdirSync(join(isoDir, 'node_modules'), { recursive: true });
        const prodDeps = collectProdDepNames(REPO_ROOT, ['pg']);
        assert(!prodDeps.includes('viem'), 'viem must not be a production dep of pg');
        for (const dep of prodDeps) {
          symlinkSync(join(REPO_ROOT, 'node_modules', dep), join(isoDir, 'node_modules', dep), 'junction');
        }

        const child = spawn(process.execPath, [join(isoDir, 'chain-worker.mjs')], {
          cwd: isoDir,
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
        const untrackChild = harness.trackCleanup(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
        });
        const out: string[] = [];
        child.stdout?.on('data', (c: Buffer) => out.push(c.toString('utf8')));
        child.stderr?.on('data', (c: Buffer) => out.push(c.toString('utf8')));
        try {
          await pollUntil(async () => (out.join('').includes('cursor=') ? true : null), {
            timeoutMs: 12_000,
            label: 'isolated worker cursor log',
          });
        } finally {
          child.kill('SIGTERM');
          await new Promise<void>((resolveExit) => {
            child.once('exit', () => resolveExit());
            setTimeout(resolveExit, 3000);
          });
          if (child.exitCode === null) child.kill('SIGKILL');
          untrackChild();
        }
      } finally {
        rmSync(isoDir, { recursive: true, force: true });
        untrackDir();
      }
    },
  });

  // T3-13: /pvp UI <-> Auth Session Expiry (F09 + F14 + F15)
  registerCase({
    id: 'T3-13',
    tier: 3,
    feature: 15,
    title: '/pvp UI detects 401 session expiry on poll and prompts re-login preserving wallet connection',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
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

        await db.pvpPool.query('DELETE FROM pvp_sessions');
        await wp.page.getByTestId('login-primary').waitFor({ state: 'visible', timeout: 15_000 });
        const walletText = await wp.page.getByTestId('wallet-address').innerText();
        assertContains(walletText.toLowerCase(), ACCOUNTS.alice.address.slice(0, 6).toLowerCase(), 'wallet still connected');
        assertEq(wp.pageErrors.length, 0, 'zero page errors on session expiry');

        await clickTestId(wp.page, 'login-primary');
        await wp.page.getByTestId('logout-button').waitFor({ state: 'visible', timeout: 15_000 });
      } finally {
        await wp.close();
      }
    },
  });

  // T3-14: /pvp UI <-> Direct QR <-> API /direct/:ticketId (F10 + F16)
  registerCase({
    id: 'T3-14',
    tier: 3,
    feature: 16,
    title: 'Direct invite URL created in Phone A loads /api/pvp/direct/:id preview in Phone B and joins match',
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
        await pA.page.getByTestId('direct-qr-svg').waitFor({ state: 'visible', timeout: 20_000 });
        const inviteUrl = await pA.page.getByTestId('direct-invite-url').inputValue();

        await pB.page.goto(inviteUrl);
        await connectAndLoginUi(pB.page);
        await clickTestId(pB.page, 'faucet');
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pB.page.getByTestId('direct-invite-preview').waitFor({ state: 'visible', timeout: 15_000 });
        await clickTestId(pB.page, 'join-direct');
        await Promise.all([
          pA.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 }),
          pB.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 }),
        ]);
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  // T3-15: /pvp UI <-> Chain Worker lockPair (F12 + F15)
  registerCase({
    id: 'T3-15',
    tier: 3,
    feature: 15,
    title: 'Mixed EIP-3009 and approve+join queue entries in UI are paired by Worker and auto-open match',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const pA = await openWalletPage(browser, { account: ACCOUNTS.alice, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      const pB = await openWalletPage(browser, {
        account: ACCOUNTS.bob,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        disableTypedData: true,
      });
      try {
        await Promise.all([pA.page.goto(`${httpSrv.baseUrl}/pvp`), pB.page.goto(`${httpSrv.baseUrl}/pvp`)]);
        await Promise.all([connectAndLoginUi(pA.page), connectAndLoginUi(pB.page)]);
        await Promise.all([clickTestId(pA.page, 'faucet'), clickTestId(pB.page, 'faucet')]);
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));

        await clickTestId(pA.page, 'tier-100');
        await clickTestId(pB.page, 'tier-100');
        await clickTestId(pA.page, 'join-queue');
        await waitForTicketInDb(db.pvpPool, 1, 'queued');
        await clickTestId(pB.page, 'join-queue');

        await Promise.all([
          pA.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 }),
          pB.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 }),
        ]);
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  // T3-16: /pvp UI <-> localStorage Reveal <-> Manual UI Settle & Claim (F08 + F15)
  registerCase({
    id: 'T3-16',
    tier: 3,
    feature: 8,
    title: 'Reload mid-hand preserves localStorage seed & session, then manual UI Settle & Claim updates balances',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const found = await findSignersForOutcome({
        label: 't3-16',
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
      let worker2: Awaited<ReturnType<typeof harness.startWorker>> | null = null;
      try {
        await Promise.all([pA.page.goto(`${httpSrv.baseUrl}/pvp`), pB.page.goto(`${httpSrv.baseUrl}/pvp`)]);
        await Promise.all([connectAndLoginUi(pA.page), connectAndLoginUi(pB.page)]);
        await Promise.all([clickTestId(pA.page, 'faucet'), clickTestId(pB.page, 'faucet')]);
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));

        const [preOlderBal, preNewerBal] = await Promise.all([
          anvil.publicClient.readContract({
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'balanceOf',
            args: [found.olderAccount.address],
          }),
          anvil.publicClient.readContract({
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'balanceOf',
            args: [found.newerAccount.address],
          }),
        ]);
        assertEq(preOlderBal, 100_000_000_000n, 'older pre-join USDC balance');
        assertEq(preNewerBal, 100_000_000_000n, 'newer pre-join USDC balance');

        await clickTestId(pA.page, 'join-queue');
        await waitForTicketInDb(db.pvpPool, 1, 'queued');
        await clickTestId(pB.page, 'join-queue');

        await waitForMatchInDb(db.pvpPool, 1);
        // Stop worker before settle so player can click settle-match directly in UI.
        await worker.stop();

        await pA.page.reload();
        await pA.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 20_000 });
        await pB.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 20_000 });

        await playStandoutMatchInPages(pB.page, pA.page);
        const preSettleOnChain = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'matches',
          args: [1n],
        });
        assertEq(Number(preSettleOnChain[2]), 1, 'match still Paired before manual settle-match');

        await pA.page.getByTestId('settle-match').waitFor({ state: 'visible', timeout: 15_000 });
        await clickTestId(pA.page, 'settle-match');

        await pollUntil(
          async () => {
            const m = await anvil.publicClient.readContract({
              address: deployed.escrow,
              abi: FULL_ESCROW_ABI,
              functionName: 'matches',
              args: [1n],
            });
            return Number(m[2]) === 2 ? true : null; // MatchStatus.Settled
          },
          { timeoutMs: 15_000, label: 'on-chain settled via UI' },
        );

        // Restart worker to index Settled event so UI transitions to 'settled' and exposes claim-settled.
        worker2 = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
        const settled = await waitForMatchInDb(db.pvpPool, 1, 'settled');
        await Promise.all([
          pollUntil(async () => ((await pA.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'pA settled' }),
          pollUntil(async () => ((await pB.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'pB settled' }),
        ]);

        // settleMatchAndClaim on pA (older) already claimed if older won or pushed; claim remaining seat via UI if needed.
        if (settled.result === 'newer' || settled.result === 'push') {
          await pB.page.getByTestId('claim-settled').waitFor({ state: 'visible', timeout: 15_000 });
          await clickTestId(pB.page, 'claim-settled');
        }

        await pollUntil(
          async () => {
            const [olderClaimable, newerClaimable] = await Promise.all([
              anvil.publicClient.readContract({
                address: deployed.escrow,
                abi: FULL_ESCROW_ABI,
                functionName: 'claimable',
                args: [found.olderAccount.address],
              }),
              anvil.publicClient.readContract({
                address: deployed.escrow,
                abi: FULL_ESCROW_ABI,
                functionName: 'claimable',
                args: [found.newerAccount.address],
              }),
            ]);
            return olderClaimable === 0n && newerClaimable === 0n ? true : null;
          },
          { timeoutMs: 15_000, label: 'post-claim claimable zero for both seats' },
        );

        const [postOlderBal, postNewerBal, feeClaimable] = await Promise.all([
          anvil.publicClient.readContract({
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'balanceOf',
            args: [found.olderAccount.address],
          }),
          anvil.publicClient.readContract({
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'balanceOf',
            args: [found.newerAccount.address],
          }),
          anvil.publicClient.readContract({
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'claimable',
            args: [deployed.feeRecipient],
          }),
        ]);

        if (settled.result === 'push') {
          assertEq(postOlderBal, preOlderBal, 'older push post-claim USDC');
          assertEq(postNewerBal, preNewerBal, 'newer push post-claim USDC');
          assertEq(feeClaimable, 0n, '0 fee on push');
          await Promise.all([
            pollUntil(async () => ((await pA.page.getByTestId('usdc-balance').innerText()).includes('100,000.00') ? true : null), { label: 'older push UI usdc-balance' }),
            pollUntil(async () => ((await pB.page.getByTestId('usdc-balance').innerText()).includes('100,000.00') ? true : null), { label: 'newer push UI usdc-balance' }),
          ]);
        } else if (settled.result === 'newer') {
          assertEq(postNewerBal, preNewerBal + 19_960_000n, 'newer winner post-claim USDC');
          assertEq(postOlderBal, preOlderBal - 20_000_000n, 'older loser post-claim USDC');
          assertEq(feeClaimable, 40_000n, '0.04 USDC fee');
          await pollUntil(async () => ((await pB.page.getByTestId('usdc-balance').innerText()).includes('100,019.96') ? true : null), { label: 'newer winner UI usdc-balance' });
        } else {
          assertEq(postOlderBal, preOlderBal + 19_960_000n, 'older winner post-claim USDC');
          assertEq(postNewerBal, preNewerBal - 20_000_000n, 'newer loser post-claim USDC');
          assertEq(feeClaimable, 40_000n, '0.04 USDC fee');
          await pollUntil(async () => ((await pA.page.getByTestId('usdc-balance').innerText()).includes('100,019.96') ? true : null), { label: 'older winner UI usdc-balance' });
        }
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
        await worker2?.stop();
      }
    },
  });

  // T3-17: CSP Headers <-> Cross-Route Isolation (F13 + F14 + F17)
  registerCase({
    id: 'T3-17',
    tier: 3,
    feature: 14,
    title: 'Single createApp enforces distinct CSP connect-src across /, /admin, /rps, and /pvp',
    requires: ['docker'],
    fn: async () => {
      const db = await harness.ensureDb();
      const staticDir = await harness.ensureBuiltWeb();
      const app = createApp({
        leaderboard: db.leaderboardPool,
        admin: db.adminPool,
        pvp: db.pvpPool,
        shoeSource: casinoShoe,
        cookieSecure: false,
        staticDir,
        rpsRpcUrl: 'https://rps-rpc.example.com',
        pvpRpcUrl: 'https://pvp-rpc.example.com',
      });

      const rootCsp = (await app.request('/')).headers.get('content-security-policy') ?? '';
      const adminCsp = (await app.request('/admin')).headers.get('content-security-policy') ?? '';
      const rpsCsp = (await app.request('/rps')).headers.get('content-security-policy') ?? '';
      const pvpCsp = (await app.request('/pvp')).headers.get('content-security-policy') ?? '';

      assertContains(rootCsp, "connect-src 'self';", '/ CSP');
      assertContains(adminCsp, "connect-src 'self';", '/admin CSP');
      assertContains(rpsCsp, 'https://rps-rpc.example.com', '/rps includes rpsRpcUrl');
      assertNotContains(rpsCsp, 'https://pvp-rpc.example.com', '/rps excludes pvpRpcUrl');
      assertContains(pvpCsp, 'https://pvp-rpc.example.com', '/pvp includes pvpRpcUrl');
      assertNotContains(pvpCsp, 'https://rps-rpc.example.com', '/pvp excludes rpsRpcUrl');
    },
  });

  // T3-18: DB Roles <-> API + Worker (F07 + F10 + F12)
  registerCase({
    id: 'T3-18',
    tier: 3,
    feature: 7,
    title: 'Full match runs end-to-end under strict least-privilege pvp_user DB role',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const roleRes = await db.pvpPool.query<{ u: string }>('SELECT current_user AS u');
      assertEq(roleRes.rows[0]?.u, 'pvp_user', 'connected as pvp_user');

      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp();
      try {
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const found = await findSignersForOutcome({
          label: 't3-18',
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          ticketNewer: 2,
          ticketOlder: 1,
          actions,
          predicate: (p) => p.done && !p.dealer.natural,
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
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: olderW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitOlder });
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: newerW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitNewer });
        await waitForMatchInDb(db.pvpPool, 1, 'reveal');

        const olderC = new CookieHttpClient(httpSrv.baseUrl);
        const newerC = new CookieHttpClient(httpSrv.baseUrl);
        await olderC.loginPvp(found.olderAccount);
        await newerC.loginPvp(found.newerAccount);
        await olderC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigOlder } });
        const rev2 = await newerC.request('/api/pvp/match/1/reveal', { body: { signature: found.sigNewer } });
        const st0 = rev2.json?.state as { visibleCardsHash: Hex };
        const a0 = await signActionChoice({ account: found.newerAccount, chainId: 31337, escrow: deployed.escrow, matchId: 1, nonce: 0, seat: 0, kind: 'stand', visibleCardsHash: st0.visibleCardsHash });
        const r0 = await newerC.request('/api/pvp/match/1/action', { body: { nonce: 0, kind: 'stand', visibleCommit: st0.visibleCardsHash, signature: a0.signature } });
        const st1 = r0.json?.state as { visibleCardsHash: Hex };
        const a1 = await signActionChoice({ account: found.olderAccount, chainId: 31337, escrow: deployed.escrow, matchId: 1, nonce: 1, seat: 1, kind: 'stand', visibleCardsHash: st1.visibleCardsHash });
        await olderC.request('/api/pvp/match/1/action', { body: { nonce: 1, kind: 'stand', visibleCommit: st1.visibleCardsHash, signature: a1.signature } });

        await waitForMatchInDb(db.pvpPool, 1, 'settled');
      } finally {
        await worker.stop();
      }
    },
  });

  // T3-19: Direct Match <-> Timeout Refund (F06 + F08 + F12)
  registerCase({
    id: 'T3-19',
    tier: 3,
    feature: 6,
    title: 'Direct match stalling >10 min refunds both seats with 0 fee and Worker indexes Refunded',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 50_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 50_000_000n);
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
            args: [deployed.escrow, 50_000_000n],
          });
          await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        }
        const ch = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'createDirect',
          args: [50_000_000n, ZERO_COMMIT, ACCOUNTS.bob.address],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ch });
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
        assertEq(m.mode, 'direct', 'direct mode');

        await increaseAnvilTime(anvil.testClient, 601);
        const rh = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'refundMatch',
          args: [1n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: rh });

        const refunded = await waitForMatchInDb(db.pvpPool, 1, 'refunded');
        assertEq(refunded.fee_units, '0', '0 fee');
        for (const [acc, w] of [
          [ACCOUNTS.alice, aliceW],
          [ACCOUNTS.bob, bobW],
        ] as const) {
          const clh = await w.writeContract({
            account: acc,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'claim',
          });
          await anvil.publicClient.waitForTransactionReceipt({ hash: clh });
          const bal = await anvil.publicClient.readContract({
            address: deployed.usdc,
            abi: FULL_USDC_ABI,
            functionName: 'balanceOf',
            args: [acc.address],
          });
          assertEq(bal, 50_000_000n, `${acc.address} recovered 50 USDC`);
        }
      } finally {
        await worker.stop();
      }
    },
  });

  // T3-20: MockUSDC RPS <-> PvP Dual Usage (F04 + F11 + F17)
  registerCase({
    id: 'T3-20',
    tier: 3,
    feature: 4,
    title: 'Single MockUSDC supports RPS approve+transferFrom and PvP joinWithAuthorization concurrently',
    requires: ['anvil'],
    fn: async () => {
      const { anvil, deployed } = await harness.redeployFresh();
      const snap = await snapshotAnvil(anvil.testClient);
      try {
        const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
        const bobW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.bob);
        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 40_000_000n);
        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.bob.address, 40_000_000n);

        // RPS-style approve + transferFrom for Alice -> Charlie
        const ah = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'approve',
          args: [ACCOUNTS.charlie.address, 15_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
        const th = await charlieW.writeContract({
          account: ACCOUNTS.charlie,
          chain: anvil.chain,
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'transferFrom',
          args: [ACCOUNTS.alice.address, ACCOUNTS.dan.address, 15_000_000n],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: th });

        // Concurrent PvP EIP-3009 joinWithAuthorization by Bob
        const blk = await anvil.publicClient.getBlock();
        const nonce = randomNonce32(320);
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
        const jh = await bobW.writeContract({
          account: ACCOUNTS.bob,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'joinWithAuthorization',
          args: [20_000_000n, ZERO_COMMIT, 0n, blk.timestamp + 3600n, nonce, v, r, s],
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: jh });

        const danBal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.dan.address],
        });
        const bobBal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.bob.address],
        });
        assertEq(danBal, 15_000_000n, 'RPS transferFrom balance');
        assertEq(bobBal, 20_000_000n, 'Bob remaining after PvP joinWithAuthorization');
      } finally {
        await revertAnvil(anvil.testClient, snap);
      }
    },
  });
}
