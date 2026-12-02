import type pg from 'pg';
import type { Account, Address, Hex, PublicClient, WalletClient } from 'viem';
import { playPvp, PVP_TIER_UNITS } from '../game/pvp.ts';
import { ESCROW_ABI, extractRevertErrorName, sanitizeRpcError } from './indexer.ts';

export interface SubmitterOptions {
  pool: pg.Pool;
  publicClient: PublicClient;
  walletClient: WalletClient;
  account: Account;
  chainId: number;
  escrowAddress: Address;
  secrets?: readonly string[];
}

interface QueuedTicketRow {
  id: number | string;
  queue_index: number | string;
}

interface ReadyMatchRow {
  id: number | string;
  ticket_newer: number | string;
  ticket_older: number | string;
  sig_newer: string;
  sig_older: string;
}

interface ActionRow {
  nonce: number;
  seat: number;
  kind: 'hit' | 'stand';
  signature: string;
}

const TX_RECEIPT_TIMEOUT_MS = 30_000;

export async function submitLockPairs(opts: SubmitterOptions): Promise<number> {
  const { pool, publicClient, walletClient, account, chainId, escrowAddress } = opts;
  const contract = escrowAddress.toLowerCase();
  const secrets = opts.secrets ?? [];
  let submitted = 0;

  for (const tierUnits of PVP_TIER_UNITS) {
    // Only public FIFO queue tickets participate in lockPair(tier); mode = 'direct' is isolated.
    const res = await pool.query<QueuedTicketRow>(
      `SELECT id, queue_index
       FROM tickets
       WHERE chain_id = $1
         AND contract = $2
         AND tier_units = $3
         AND mode = 'queue'
         AND status = 'queued'
       ORDER BY queue_index ASC, id ASC
       LIMIT 2`,
      [chainId, contract, tierUnits],
    );

    if (res.rows.length < 2) {
      continue;
    }

    try {
      const { request } = await publicClient.simulateContract({
        account,
        address: escrowAddress,
        abi: ESCROW_ABI,
        functionName: 'lockPair',
        args: [BigInt(tierUnits)],
      });
      const hash = await walletClient.writeContract(request);
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        timeout: TX_RECEIPT_TIMEOUT_MS,
      });
      if (receipt.status === 'success') {
        submitted += 1;
        console.log(`lockPair submitted tier=${tierUnits} tx=${hash}`);
      } else {
        console.warn(`lockPair mined with reverted status tier=${tierUnits} tx=${hash}`);
      }
    } catch (error) {
      const revertName = extractRevertErrorName(error);
      if (revertName === 'NotEnoughTickets' || revertName === 'TicketNotQueued') {
        console.log(`lockPair skipped tier=${tierUnits} (${revertName}; likely already paired)`);
        continue;
      }
      console.warn(`lockPair failed tier=${tierUnits}: ${sanitizeRpcError(error, secrets)}`);
    }
  }

  return submitted;
}

export async function submitSettles(opts: SubmitterOptions): Promise<number> {
  const { pool, publicClient, walletClient, account, chainId, escrowAddress } = opts;
  const contract = escrowAddress.toLowerCase();
  const secrets = opts.secrets ?? [];
  let submitted = 0;

  const readyRes = await pool.query<ReadyMatchRow>(
    `SELECT m.id,
            m.ticket_newer,
            m.ticket_older,
            rn.signature AS sig_newer,
            ro.signature AS sig_older
     FROM matches m
     JOIN reveals rn
       ON rn.chain_id = m.chain_id
      AND rn.contract = m.contract
      AND rn.ticket_id = m.ticket_newer
     JOIN reveals ro
       ON ro.chain_id = m.chain_id
      AND ro.contract = m.contract
      AND ro.ticket_id = m.ticket_older
     WHERE m.chain_id = $1
       AND m.contract = $2
       AND m.status = 'ready'
     ORDER BY m.id ASC`,
    [chainId, contract],
  );

  for (const matchRow of readyRes.rows) {
    const matchId = BigInt(matchRow.id);
    const matchIdStr = matchId.toString();

    const actionRes = await pool.query<ActionRow>(
      `SELECT nonce, seat, kind, signature
       FROM actions
       WHERE chain_id = $1
         AND contract = $2
         AND match_id = $3
       ORDER BY nonce ASC`,
      [chainId, contract, matchIdStr],
    );

    let contiguous = true;
    for (let i = 0; i < actionRes.rows.length; i += 1) {
      if (Number(actionRes.rows[i]!.nonce) !== i) {
        contiguous = false;
        break;
      }
    }
    if (!contiguous) {
      console.warn(`Skipping settle for match=${matchIdStr}: non-contiguous action nonces`);
      continue;
    }

    try {
      const replay = playPvp({
        matchId: matchIdStr,
        sigNewer: matchRow.sig_newer,
        sigOlder: matchRow.sig_older,
        actions: actionRes.rows.map((a) => ({
          seat: Number(a.seat) === 0 ? 0 : 1,
          kind: a.kind === 'stand' ? 'stand' : 'hit',
        })),
      });
      if (!replay.done) {
        console.warn(`Skipping settle for match=${matchIdStr}: hand replay not finished`);
        continue;
      }
    } catch (error) {
      console.warn(
        `Skipping settle for match=${matchIdStr}: replay verification failed (${sanitizeRpcError(error, secrets)})`,
      );
      continue;
    }

    try {
      const onChainMatch = await publicClient.readContract({
        address: escrowAddress,
        abi: ESCROW_ABI,
        functionName: 'matches',
        args: [matchId],
      });
      const onChainStatus = Number(onChainMatch[2]);
      if (onChainStatus !== 1) {
        console.log(
          `Match=${matchIdStr} already resolved on-chain (status=${onChainStatus}), awaiting finalized log`,
        );
        continue;
      }

      const contractActions = actionRes.rows.map((a) => ({
        seat: Number(a.seat),
        kind: a.kind === 'stand' ? 0 : 1,
        sig: a.signature as Hex,
      }));

      const { request } = await publicClient.simulateContract({
        account,
        address: escrowAddress,
        abi: ESCROW_ABI,
        functionName: 'settle',
        args: [matchId, matchRow.sig_newer as Hex, matchRow.sig_older as Hex, contractActions],
      });
      const hash = await walletClient.writeContract(request);
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        timeout: TX_RECEIPT_TIMEOUT_MS,
      });

      if (receipt.status === 'success') {
        submitted += 1;
        console.log(`settle submitted match=${matchIdStr} tx=${hash}`);
      } else {
        console.warn(`settle mined with reverted status match=${matchIdStr} tx=${hash}`);
      }
    } catch (error) {
      const revertName = extractRevertErrorName(error);
      if (revertName === 'MatchNotPaired') {
        console.log(
          `Match=${matchIdStr} reverted MatchNotPaired (already settled/refunded on-chain), awaiting log`,
        );
        continue;
      }
      console.warn(`settle failed match=${matchIdStr}: ${sanitizeRpcError(error, secrets)}`);
    }
  }

  return submitted;
}
