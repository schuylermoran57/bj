import { type Hex } from 'viem';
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
  FULL_ESCROW_ABI,
  FULL_USDC_ABI,
  increaseAnvilTime,
  makeWallet,
  mintUsdc,
  signActionChoice,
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
  playStandoutMatchInPages,
  waitForMatchInDb,
  waitForTicketInDb,
} from '../lib/pvp-helpers.ts';
import { registerCase } from '../lib/registry.ts';
import { IPHONE_14_VIEWPORT, IPHONE_SE_VIEWPORT, openWalletPage } from '../lib/wallet.ts';

const ZERO_COMMIT = (`0x${'00'.repeat(31)}01`) as Hex;

export function registerTier4(): void {
  // T4-01: Public FIFO Two-Phone Match (EIP-3009 -> Worker lockPair -> Play -> Worker settle -> Claim)
  registerCase({
    id: 'T4-01',
    tier: 4,
    feature: 15,
    title: 'Scenario: Public FIFO two-phone match end-to-end (EIP-3009 -> Worker lockPair -> Play -> settle -> Claim)',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      await truncateLeaderboardAndAdmin(db.leaderboardPool, db.adminPool);
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();
      const pA = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        viewport: IPHONE_14_VIEWPORT,
      });
      const pB = await openWalletPage(browser, {
        account: ACCOUNTS.bob,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        viewport: IPHONE_14_VIEWPORT,
      });
      try {
        await Promise.all([pA.page.goto(`${httpSrv.baseUrl}/pvp`), pB.page.goto(`${httpSrv.baseUrl}/pvp`)]);
        await Promise.all([connectAndLoginUi(pA.page), connectAndLoginUi(pB.page)]);
        await Promise.all([clickTestId(pA.page, 'faucet'), clickTestId(pB.page, 'faucet')]);
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));

        await clickTestId(pA.page, 'tier-20');
        await clickTestId(pB.page, 'tier-20');
        await clickTestId(pA.page, 'join-queue');
        await waitForTicketInDb(db.pvpPool, 1, 'queued');
        await clickTestId(pB.page, 'join-queue');

        await playStandoutMatchInPages(pB.page, pA.page);
        const settled = await waitForMatchInDb(db.pvpPool, 1, 'settled');

        await Promise.all([
          pollUntil(async () => ((await pA.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'pA settled' }),
          pollUntil(async () => ((await pB.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'pB settled' }),
        ]);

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
          { timeoutMs: 15_000, label: 'both seats claimed' },
        );

        const [aliceBal, bobBal, feeClaimable] = await Promise.all([
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [ACCOUNTS.alice.address] }),
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [ACCOUNTS.bob.address] }),
          anvil.publicClient.readContract({ address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'claimable', args: [deployed.feeRecipient] }),
        ]);

        const base = 100_000_000_000n;
        if (settled.result === 'push') {
          assertEq(aliceBal, base, 'alice push balance');
          assertEq(bobBal, base, 'bob push balance');
          assertEq(feeClaimable, 0n, '0 fee on push');
        } else if (settled.result === 'newer') {
          assertEq(bobBal, base + 19_960_000n, 'bob winner balance');
          assertEq(aliceBal, base - 20_000_000n, 'alice loser balance');
          assertEq(feeClaimable, 40_000n, '0.04 USDC fee');
        } else {
          assertEq(aliceBal, base + 19_960_000n, 'alice winner balance');
          assertEq(bobBal, base - 20_000_000n, 'bob loser balance');
          assertEq(feeClaimable, 40_000n, '0.04 USDC fee');
        }

        const lbCnt = (await db.leaderboardPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM sessions')).rows[0]?.cnt;
        assertEq(lbCnt, '0', 'leaderboard untouched by PvP');
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  // T4-02: Nearby Direct Friend Match via QR / Share-Link on Two iPhones (FIFO isolated)
  registerCase({
    id: 'T4-02',
    tier: 4,
    feature: 16,
    title: 'Scenario: Nearby Direct friend match via QR & Share-Link on two iPhones leaving Carol queued in FIFO',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();

      const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
      const carolW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
      await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.charlie.address, 20_000_000n);
      const carolTicket = await approveAndJoinQueue({
        publicClient: anvil.publicClient,
        walletClient: carolW,
        usdc: deployed.usdc,
        escrow: deployed.escrow,
        tier: 20_000_000n,
        commit: ZERO_COMMIT,
      });
      await waitForTicketInDb(db.pvpPool, carolTicket.ticketId, 'queued');

      const pA = await openWalletPage(browser, {
        account: ACCOUNTS.alice,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        viewport: IPHONE_14_VIEWPORT,
        shareMode: 'spy',
      });
      const pB = await openWalletPage(browser, {
        account: ACCOUNTS.bob,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
        viewport: IPHONE_14_VIEWPORT,
      });
      try {
        await pA.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(pA.page);
        await clickTestId(pA.page, 'faucet');
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));

        await clickTestId(pA.page, 'tab-direct');
        await clickTestId(pA.page, 'direct-tier-100');
        await pA.page.getByTestId('opponent-address').fill(ACCOUNTS.bob.address);
        await clickTestId(pA.page, 'create-direct');

        await pA.page.getByTestId('direct-qr-svg').waitFor({ state: 'visible', timeout: 20_000 });
        const qrBox = await pA.page.getByTestId('direct-qr-svg').boundingBox();
        assert(qrBox !== null && qrBox.width > 100 && qrBox.height > 100, 'QR code visible');

        await clickTestId(pA.page, 'share-invite');
        const shareCalls = await pA.getSharedCalls();
        assertEq(shareCalls.length, 1, 'navigator.share called');
        const inviteUrl = shareCalls[0]!.url!;
        assertContains(inviteUrl, 'direct=2', 'invite URL references ticket #2');

        await pB.page.goto(inviteUrl);
        await connectAndLoginUi(pB.page);
        await clickTestId(pB.page, 'faucet');
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pB.page.getByTestId('direct-invite-preview').waitFor({ state: 'visible', timeout: 15_000 });
        await clickTestId(pB.page, 'join-direct');

        await playStandoutMatchInPages(pB.page, pA.page);
        const directMatch = await waitForMatchInDb(db.pvpPool, 1, 'settled');
        await Promise.all([
          pollUntil(async () => ((await pA.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'pA settled' }),
          pollUntil(async () => ((await pB.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'pB settled' }),
        ]);

        const claimants =
          directMatch.result === 'push'
            ? [pA, pB]
            : directMatch.result === 'newer'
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
          { timeoutMs: 15_000, label: 'direct match both seats claimed' },
        );

        assertEq(directMatch.mode, 'direct', 'direct match settled');
        const [aliceBal, bobBal, feeClaimable] = await Promise.all([
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [ACCOUNTS.alice.address] }),
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [ACCOUNTS.bob.address] }),
          anvil.publicClient.readContract({ address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'claimable', args: [deployed.feeRecipient] }),
        ]);
        const base = 100_000_000_000n;
        if (directMatch.result === 'push') {
          assertEq(directMatch.fee_units, '0', '0 USDC fee on direct push');
          assertEq(aliceBal, base, 'alice direct push balance');
          assertEq(bobBal, base, 'bob direct push balance');
          assertEq(feeClaimable, 0n, '0 fee claimable on push');
        } else if (directMatch.result === 'newer') {
          assertEq(directMatch.fee_units, '200000', '0.20 USDC fee on 100 USDC tier');
          assertEq(bobBal, base + 99_800_000n, 'bob direct winner balance');
          assertEq(aliceBal, base - 100_000_000n, 'alice direct loser balance');
          assertEq(feeClaimable, 200_000n, '0.20 USDC fee claimable');
        } else {
          assertEq(directMatch.fee_units, '200000', '0.20 USDC fee on 100 USDC tier');
          assertEq(aliceBal, base + 99_800_000n, 'alice direct winner balance');
          assertEq(bobBal, base - 100_000_000n, 'bob direct loser balance');
          assertEq(feeClaimable, 200_000n, '0.20 USDC fee claimable');
        }

        // Verify Carol's public FIFO ticket stayed untouched in queue
        const carolRow = await waitForTicketInDb(db.pvpPool, carolTicket.ticketId, 'queued');
        assertEq(carolRow.status, 'queued', 'Carol still queued in FIFO');
        const q = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'tierQueues',
          args: [20_000_000n],
        });
        assertEq(q[0], BigInt(carolTicket.ticketId), 'Carol still FIFO head');
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  // T4-03: Push / Tie Hand Zero-Fee Settlement
  registerCase({
    id: 'T4-03',
    tier: 4,
    feature: 8,
    title: 'Scenario: Push / tie hand settles with 0.00 USDC fee and returns exact stakes to both players',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });

      const found = await findSignersForOutcome({
        label: 't4-03-push',
        chainId: 31337,
        escrow: deployed.escrow,
        matchId: 1,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [
          { seat: 0, kind: 'stand' },
          { seat: 1, kind: 'stand' },
        ],
        predicate: (p) => p.done && !p.dealer.natural && p.result === 'push',
        olderAccount: ACCOUNTS.alice,
      });
      await anvil.testClient.setBalance({
        address: found.newerAccount.address,
        value: 10n * 10n ** 18n,
      });

      const browser = await harness.ensureBrowser();
      const pOlder = await openWalletPage(browser, {
        account: found.olderAccount,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
      });
      const pNewer = await openWalletPage(browser, {
        account: found.newerAccount,
        chain: anvil.chain,
        rpcUrl: anvil.rpcUrl,
      });
      try {
        await Promise.all([pOlder.page.goto(`${httpSrv.baseUrl}/pvp`), pNewer.page.goto(`${httpSrv.baseUrl}/pvp`)]);
        await Promise.all([connectAndLoginUi(pOlder.page), connectAndLoginUi(pNewer.page)]);
        await Promise.all([clickTestId(pOlder.page, 'faucet'), clickTestId(pNewer.page, 'faucet')]);
        await pOlder.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pNewer.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));

        // Older joins first (#1), Newer joins second (#2) -> match #1
        await clickTestId(pOlder.page, 'join-queue');
        await waitForTicketInDb(db.pvpPool, 1, 'queued');
        await clickTestId(pNewer.page, 'join-queue');

        await playStandoutMatchInPages(pNewer.page, pOlder.page);
        await Promise.all([
          pollUntil(async () => ((await pOlder.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'older settled' }),
          pollUntil(async () => ((await pNewer.page.getByTestId('match-status').innerText()).trim().toLowerCase() === 'settled' ? true : null), { timeoutMs: 25_000, label: 'newer settled' }),
        ]);

        const feeText = await pOlder.page.getByTestId('fee-breakdown').innerText();
        assertContains(feeText, '0% on push', 'UI displays 0% on push');

        await Promise.all([
          clickTestId(pOlder.page, 'claim-settled'),
          clickTestId(pNewer.page, 'claim-settled'),
        ]);

        await pollUntil(
          async () => {
            const [bO, bN] = await Promise.all([
              anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [found.olderAccount.address] }),
              anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [found.newerAccount.address] }),
            ]);
            return bO === 100_000_000_000n && bN === 100_000_000_000n ? true : null;
          },
          { timeoutMs: 15_000, label: 'push stakes returned' },
        );

        const feeClaimable = await anvil.publicClient.readContract({
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'claimable',
          args: [deployed.feeRecipient],
        });
        assertEq(feeClaimable, 0n, '0 fee credited on push');
      } finally {
        await pOlder.close();
        await pNewer.close();
        await worker.stop();
      }
    },
  });

  // T4-04: FIFO Queue Join, Position Tracking, Cancel & Claim Before Pairing
  registerCase({
    id: 'T4-04',
    tier: 4,
    feature: 5,
    title: 'Scenario: FIFO join, place #1 display, Cancel & Claim before pairing, then Bob joins alone',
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
        await pA.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(pA.page);
        await clickTestId(pA.page, 'faucet');
        await pA.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pA.page, 'tier-50');
        await clickTestId(pA.page, 'join-queue');
        await pA.page.getByTestId('open-ticket').waitFor({ state: 'visible', timeout: 20_000 });
        assertContains(await pA.page.getByTestId('open-ticket').innerText(), 'Place in line: #1', 'Alice #1');

        await clickTestId(pA.page, 'cancel-ticket');
        await pA.page.getByTestId('join-queue').waitFor({ state: 'visible', timeout: 20_000 });
        await waitForTicketInDb(db.pvpPool, 1, 'closed');
        const aliceBal = await anvil.publicClient.readContract({
          address: deployed.usdc,
          abi: FULL_USDC_ABI,
          functionName: 'balanceOf',
          args: [ACCOUNTS.alice.address],
        });
        assertEq(aliceBal, 100_000_000_000n, 'Alice recovered full 50 USDC');

        await pB.page.goto(`${httpSrv.baseUrl}/pvp`);
        await connectAndLoginUi(pB.page);
        await clickTestId(pB.page, 'faucet');
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pB.page, 'tier-50');
        await clickTestId(pB.page, 'join-queue');
        await pB.page.getByTestId('open-ticket').waitFor({ state: 'visible', timeout: 20_000 });
        assertContains(await pB.page.getByTestId('open-ticket').innerText(), 'Place in line: #1', 'Bob alone #1');

        const matchCnt = (await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM matches')).rows[0]?.cnt;
        assertEq(matchCnt, '0', 'no match created with cancelled ticket');
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  // T4-05: Stalled Opponent Timeout & Permissionless Refund (>10 min)
  registerCase({
    id: 'T4-05',
    tier: 4,
    feature: 10,
    title: 'Scenario: Stalled opponent timeout (>10 min) blocks late API play and Alice refunds & claims 0-fee',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const found = await findSignersForOutcome({
        label: 't4-05',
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
        await waitForTicketInDb(db.pvpPool, 2);
        await waitForMatchInDb(db.pvpPool, 1, 'acting');
        await pB.close();

        await pA.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 20_000 });
        await increaseAnvilTime(anvil.testClient, 601);
        await db.pvpPool.query("UPDATE matches SET refund_after = now() - interval '1 second' WHERE id = 1");

        const bobC = new CookieHttpClient(httpSrv.baseUrl);
        await bobC.loginPvp(found.newerAccount);
        const viewRes = await bobC.request('/api/pvp/match/1');
        assertEq(viewRes.response.status, 200, 'get match view');
        const vHash = ((viewRes.json?.state as { visibleCardsHash?: string } | undefined)?.visibleCardsHash ?? '') as Hex;
        const lateActSig = await signActionChoice({
          account: found.newerAccount,
          chainId: 31337,
          escrow: deployed.escrow,
          matchId: 1,
          nonce: 0,
          seat: 0,
          kind: 'stand',
          visibleCardsHash: vHash,
        });
        const lateRes = await bobC.request('/api/pvp/match/1/action', {
          body: { nonce: 0, kind: 'stand', visibleCommit: vHash, signature: lateActSig.signature },
        });
        assertEq(lateRes.response.status, 409, 'late API action rejected with 409 after timeout');

        await pA.page.getByTestId('refund-match').waitFor({ state: 'visible', timeout: 15_000 });
        assert(await pA.page.getByTestId('inline-stand').isDisabled(), 'inline-stand disabled past refund window');
        await clickTestId(pA.page, 'refund-match');

        await waitForMatchInDb(db.pvpPool, 1, 'refunded');
        const [aliceBal, bobClaimable] = await Promise.all([
          anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [found.olderAccount.address] }),
          anvil.publicClient.readContract({ address: deployed.escrow, abi: FULL_ESCROW_ABI, functionName: 'claimable', args: [found.newerAccount.address] }),
        ]);
        assertEq(aliceBal, 100_000_000_000n, 'Alice recovered full stake');
        assertEq(bobClaimable, 20_000_000n, 'Bob credited full stake');
      } finally {
        await pA.close();
        await pB.close().catch(() => undefined);
        await worker.stop();
      }
    },
  });

  // T4-06: Owner Emergency Pause During Active Match
  registerCase({
    id: 'T4-06',
    tier: 4,
    feature: 5,
    title: 'Scenario: Owner pauses Escrow mid-match; new joins fail, queued Dan cancels, active match settles & claims, unpause restores joins',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();

      const found = await findSignersForOutcome({
        label: 't4-06',
        chainId: 31337,
        escrow: deployed.escrow,
        matchId: 1,
        ticketNewer: 2,
        ticketOlder: 1,
        actions: [],
        predicate: (p) => !p.done && !p.dealer.natural,
        olderAccount: ACCOUNTS.bob,
      });
      await anvil.testClient.setBalance({
        address: found.newerAccount.address,
        value: 10n * 10n ** 18n,
      });

      const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice); // owner
      const pBob = await openWalletPage(browser, { account: found.olderAccount, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      const pCharlie = await openWalletPage(browser, { account: found.newerAccount, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      const pDan = await openWalletPage(browser, { account: ACCOUNTS.dan, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
      try {
        await Promise.all([
          pBob.page.goto(`${httpSrv.baseUrl}/pvp`),
          pCharlie.page.goto(`${httpSrv.baseUrl}/pvp`),
          pDan.page.goto(`${httpSrv.baseUrl}/pvp`),
        ]);
        await Promise.all([connectAndLoginUi(pBob.page), connectAndLoginUi(pCharlie.page), connectAndLoginUi(pDan.page)]);
        await Promise.all([
          clickTestId(pBob.page, 'faucet'),
          clickTestId(pCharlie.page, 'faucet'),
          clickTestId(pDan.page, 'faucet'),
        ]);
        await pBob.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pCharlie.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await pDan.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));

        // Bob & Charlie pair on tier 20; Dan queues on tier 1000 (strictly serialized)
        await clickTestId(pBob.page, 'join-queue');
        await pBob.page.getByTestId('open-ticket').waitFor({ state: 'visible', timeout: 25_000 });
        await waitForTicketInDb(db.pvpPool, 1, 'queued');

        await clickTestId(pCharlie.page, 'join-queue');
        await waitForMatchInDb(db.pvpPool, 1);
        await pCharlie.page.getByTestId('match-screen').waitFor({ state: 'visible', timeout: 25_000 });

        await clickTestId(pDan.page, 'tier-1000');
        await clickTestId(pDan.page, 'join-queue');
        await pDan.page.getByTestId('open-ticket').waitFor({ state: 'visible', timeout: 25_000 });
        await waitForTicketInDb(db.pvpPool, 3, 'queued');

        // Owner pauses contract
        const ph = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'pause',
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: ph });

        await pDan.page.getByTestId('paused-banner').waitFor({ state: 'visible', timeout: 15_000 });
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

        // Dan cancels & claims while paused; Bob & Charlie finish active hand & settle
        await clickTestId(pDan.page, 'cancel-ticket');
        await waitForTicketInDb(db.pvpPool, 3, 'closed');

        await playStandoutMatchInPages(pCharlie.page, pBob.page);
        await waitForMatchInDb(db.pvpPool, 1, 'settled');

        // Owner unpauses -> new join succeeds again
        const uh = await aliceW.writeContract({
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          address: deployed.escrow,
          abi: FULL_ESCROW_ABI,
          functionName: 'unpause',
        });
        await anvil.publicClient.waitForTransactionReceipt({ hash: uh });

        await mintUsdc(anvil.publicClient, aliceW, deployed.usdc, ACCOUNTS.alice.address, 20_000_000n);
        const res = await approveAndJoinQueue({
          publicClient: anvil.publicClient,
          walletClient: aliceW,
          usdc: deployed.usdc,
          escrow: deployed.escrow,
          tier: 20_000_000n,
          commit: ZERO_COMMIT,
        });
        assert(res.ticketId >= 4, 'new join succeeded after unpause');
      } finally {
        await pBob.close();
        await pCharlie.close();
        await pDan.close();
        await worker.stop();
      }
    },
  });

  // T4-07: iPhone Safari UX, Deep-Link Guidance & Walletless Fallback
  registerCase({
    id: 'T4-07',
    tier: 4,
    feature: 16,
    title: 'Scenario: iPhone SE (375x667) & iPhone 14 (390x844) walletless deep-links, clipboard fallback, and mobile ergonomics',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.resetPvpDb();
      const { anvil } = await harness.ensureDeployed();
      const httpSrv = await harness.ensureHttp({ withStatic: true, pvpRpcUrl: anvil.rpcUrl });
      const browser = await harness.ensureBrowser();

      for (const vp of [IPHONE_SE_VIEWPORT, IPHONE_14_VIEWPORT]) {
        const walletless = await openWalletPage(browser, {
          injectEthereum: false,
          shareMode: 'unavailable',
          clipboardMode: 'spy',
          viewport: vp,
        });
        try {
          await walletless.page.goto(`${httpSrv.baseUrl}/pvp?direct=7&tier=50`);
          await walletless.page.getByTestId('ios-wallet-guide').waitFor({ state: 'visible', timeout: 15_000 });
          const overflow = await walletless.page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            viewport: document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '',
          }));
          assert(overflow.scrollWidth <= overflow.innerWidth + 1, `no overflow at ${vp.width}x${vp.height}`);
          assertContains(overflow.viewport, 'viewport-fit=cover', 'viewport-fit=cover');

          for (const id of ['wallet-link-metamask', 'wallet-link-coinbase', 'wallet-link-rainbow', 'wallet-link-trust']) {
            const href = await walletless.page.getByTestId(id).getAttribute('href');
            assert(href !== null && (href.includes('direct=7') || decodeURIComponent(href).includes('direct=7')), `${id} keeps direct=7`);
          }
          await clickTestId(walletless.page, 'copy-dapp-url');
          const copied = await walletless.getCopiedTexts();
          assertEq(copied.length, 1, 'copy-dapp-url copied');
          assertEq(walletless.pageErrors.length, 0, 'zero pageErrors walletless');
        } finally {
          await walletless.close();
        }

        const withWallet = await openWalletPage(browser, {
          account: ACCOUNTS.alice,
          chain: anvil.chain,
          rpcUrl: anvil.rpcUrl,
          viewport: vp,
        });
        try {
          await withWallet.page.goto(`${httpSrv.baseUrl}/pvp`);
          await connectAndLoginUi(withWallet.page);
          await assertMobileErgonomics(withWallet.page, ['tier-20', 'tier-10000', 'join-queue', 'dock-join-queue']);
          await clickTestId(withWallet.page, 'tab-direct');
          await assertMobileErgonomics(withWallet.page, ['create-direct', 'lookup-invite', 'dock-create-direct']);
        } finally {
          await withWallet.close();
        }
      }
    },
  });

  // T4-08: Chain Worker Crash Recovery & Database Rebuild from Anvil Logs
  registerCase({
    id: 'T4-08',
    tier: 4,
    feature: 12,
    title: 'Scenario: Worker crash recovery rebuilds tickets, settled matches, claims, and cursor from Anvil block 0',
    requires: ['docker', 'anvil'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      const { anvil, deployed } = await harness.redeployFresh();
      const worker1 = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      try {
        const actions = [
          { seat: 0 as const, kind: 'stand' as const },
          { seat: 1 as const, kind: 'stand' as const },
        ];
        const found = await findSignersForOutcome({
          label: 't4-08',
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
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, found.olderAccount.address, 20_000_000n);
        await mintUsdc(anvil.publicClient, olderW, deployed.usdc, ACCOUNTS.charlie.address, 50_000_000n);

        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: olderW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitOlder });
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: newerW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 20_000_000n, commit: found.commitNewer });
        await waitForMatchInDb(db.pvpPool, 1, 'reveal');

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
        await anvil.publicClient.waitForTransactionReceipt({ hash: sh });

        // Leave ticket #3 queued at tier 50
        await approveAndJoinQueue({ publicClient: anvil.publicClient, walletClient: charlieW, usdc: deployed.usdc, escrow: deployed.escrow, tier: 50_000_000n, commit: ZERO_COMMIT });
        await waitForMatchInDb(db.pvpPool, 1, 'settled');
        await waitForTicketInDb(db.pvpPool, 3, 'queued');
      } finally {
        await worker1.stop();
      }

      // Wipe Postgres PvP tables and rebuild from Anvil logs with fresh worker
      await harness.resetPvpDb();
      const worker2 = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee, startBlock: 0 });
      try {
        const rebuiltMatch = await waitForMatchInDb(db.pvpPool, 1, 'settled');
        const rebuiltT3 = await waitForTicketInDb(db.pvpPool, 3, 'queued');
        assertEq(rebuiltMatch.status, 'settled', 'match 1 rebuilt as settled');
        assertEq(rebuiltT3.status, 'queued', 'ticket 3 rebuilt as queued');
        const claimsCnt = (await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM claims WHERE match_id = 1')).rows[0]?.cnt;
        assertEq(claimsCnt, '2', 'win + fee claims rebuilt');
      } finally {
        await worker2.stop();
      }
    },
  });

  // T4-09: Unauthorized Third-Party Direct Invite Link Hijack Attempt
  registerCase({
    id: 'T4-09',
    tier: 4,
    feature: 6,
    title: 'Scenario: Unauthorized 3rd wallet opening direct invite URL is rejected in API, UI, and Escrow before Bob joins',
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
      const pC = await openWalletPage(browser, { account: ACCOUNTS.charlie, chain: anvil.chain, rpcUrl: anvil.rpcUrl });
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
        await waitForTicketInDb(db.pvpPool, 1, 'queued');

        // Charlie attempts to hijack invite link in UI + on-chain
        await pC.page.goto(inviteUrl);
        await connectAndLoginUi(pC.page);
        await pC.page.getByTestId('direct-invite-preview').waitFor({ state: 'visible', timeout: 15_000 });
        const previewText = await pC.page.getByTestId('direct-invite-preview').innerText();
        assertContains(previewText, 'not the invited wallet', 'unauthorized UI notice');
        assertEq(await pC.page.getByTestId('join-direct').count(), 0, 'join-direct hidden for 3rd party');

        const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
        await assertRevertError(
          charlieW.writeContract({
            account: ACCOUNTS.charlie,
            chain: anvil.chain,
            address: deployed.escrow,
            abi: FULL_ESCROW_ABI,
            functionName: 'joinDirect',
            args: [1n, ZERO_COMMIT],
          }),
          'NotInvitedOpponent',
        );

        // Bob (intended friend) opens link and completes match
        await pB.page.goto(inviteUrl);
        await connectAndLoginUi(pB.page);
        await clickTestId(pB.page, 'faucet');
        await pB.page.waitForFunction(() => (document.querySelector('[data-testid="usdc-balance"]')?.textContent ?? '').includes('100,000'));
        await clickTestId(pB.page, 'join-direct');
        await playStandoutMatchInPages(pB.page, pA.page);
        await waitForMatchInDb(db.pvpPool, 1, 'settled');
      } finally {
        await pA.close();
        await pC.close();
        await pB.close();
        await worker.stop();
      }
    },
  });

  // T4-10: Practice Blackjack (/), /admin, /rps, and /pvp Full Regression & Isolation
  registerCase({
    id: 'T4-10',
    tier: 4,
    feature: 17,
    title: 'Scenario: Full PvP match followed by / practice hand, /admin comp, /rps CSP check, and DB/MockUSDC isolation',
    requires: ['docker', 'anvil', 'browser'],
    fn: async () => {
      await harness.stopAllWorkers();
      await harness.resetPvpDb();
      const db = await harness.ensureDb();
      await truncateLeaderboardAndAdmin(db.leaderboardPool, db.adminPool);
      const { anvil, deployed } = await harness.redeployFresh();
      const worker = await harness.startWorker({ submitterKey: ANVIL_KEYS.fee });
      const httpSrv = await harness.ensureHttp({
        withStatic: true,
        pvpRpcUrl: anvil.rpcUrl,
        rpsRpcUrl: 'https://rps-regression.example.com',
      });
      const browser = await harness.ensureBrowser();

      // 1. Complete a full PvP match first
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
        await waitForMatchInDb(db.pvpPool, 1, 'settled');
      } finally {
        await pA.close();
        await pB.close();
        await worker.stop();
      }

      // 2. Play practice blackjack hand at / in Playwright
      const pracCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const pracPage = await pracCtx.newPage();
      try {
        await pracPage.goto(`${httpSrv.baseUrl}/`);
        await pracPage.getByTestId('bankroll').waitFor({ state: 'visible', timeout: 15_000 });
        assertEq(await pracPage.getByTestId('bankroll').innerText(), '$100,000.00', 'practice stack $100k');
        assertEq(await pracPage.getByTestId('bet').innerText(), '$25.00', 'practice default bet $25');
        await clickTestId(pracPage, 'deal');

        await pollUntil(async () => {
          if (await pracPage.getByTestId('result').isVisible().catch(() => false)) return 'done';
          for (const id of ['action-decline', 'action-stand', 'action-even_money']) {
            const btn = pracPage.getByTestId(id);
            if (await btn.isVisible().catch(() => false)) {
              if (await btn.isEnabled().catch(() => false)) await btn.click().catch(() => undefined);
            }
          }
          return null;
        }, { timeoutMs: 15_000, label: 'practice hand finished' });
      } finally {
        await pracCtx.close();
      }

      // 3. Admin login & comp practice session
      const adminClient = new CookieHttpClient(httpSrv.baseUrl);
      const loginRes = await adminClient.request('/admin/api/login', {
        body: { username: 'admin', password: 'test-password' },
      });
      assertEq(loginRes.response.status, 200, 'admin login');
      const sessRow = (await db.leaderboardPool.query<{ id: string }>('SELECT id FROM sessions LIMIT 1')).rows[0];
      assert(sessRow !== undefined, 'practice session created');
      const adj = await adminClient.request(`/admin/api/sessions/${sessRow.id}/adjust`, {
        body: { deltaCents: 10_000, reason: 'E2E regression comp' },
      });
      assertEq(adj.response.status, 200, 'admin comp succeeded');

      // 4. CSP & DB isolation checks
      for (const route of ['/', '/admin']) {
        const csp = (await fetch(`${httpSrv.baseUrl}${route}`)).headers.get('content-security-policy') ?? '';
        assertContains(csp, "connect-src 'self';", `${route} strict self CSP`);
        assertNotContains(csp, 'rps-regression.example.com', `${route} no RPS RPC`);
      }
      const rpsCsp = (await fetch(`${httpSrv.baseUrl}/rps`)).headers.get('content-security-policy') ?? '';
      assertContains(rpsCsp, 'https://rps-regression.example.com', '/rps CSP preserved');

      const lbCount = (await db.leaderboardPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM sessions')).rows[0]?.cnt;
      assertEq(lbCount, '1', 'only practice session in leaderboard');
      const pvpMatchCount = (await db.pvpPool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM matches')).rows[0]?.cnt;
      assertEq(pvpMatchCount, '1', 'only 1 PvP match in freebj_pvp');

      // 5. MockUSDC RPS approve + transferFrom compatibility
      const aliceW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.alice);
      const charlieW = makeWallet(anvil.chain, anvil.rpcUrl, ACCOUNTS.charlie);
      const ah = await aliceW.writeContract({ account: ACCOUNTS.alice, chain: anvil.chain, address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'approve', args: [ACCOUNTS.charlie.address, 5_000_000n] });
      await anvil.publicClient.waitForTransactionReceipt({ hash: ah });
      const th = await charlieW.writeContract({ account: ACCOUNTS.charlie, chain: anvil.chain, address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'transferFrom', args: [ACCOUNTS.alice.address, ACCOUNTS.dan.address, 5_000_000n] });
      await anvil.publicClient.waitForTransactionReceipt({ hash: th });
      const danBal = await anvil.publicClient.readContract({ address: deployed.usdc, abi: FULL_USDC_ABI, functionName: 'balanceOf', args: [ACCOUNTS.dan.address] });
      assertEq(danBal, 5_000_000n, 'RPS approve+transferFrom intact');
    },
  });
}
