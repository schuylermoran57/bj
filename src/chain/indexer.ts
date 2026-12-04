import type pg from 'pg';
import {
  BaseError,
  ContractFunctionRevertedError,
  parseAbi,
  type Address,
  type PublicClient,
} from 'viem';
import { withTx } from '../db/tx.ts';

export const ESCROW_EVENTS = parseAbi([
  'event Queued(uint64 indexed ticketId, address indexed wallet, uint256 tier, bytes32 commit, uint64 queueIndex)',
  'event DirectCreated(uint64 indexed ticketId, address indexed creator, address indexed opponent, uint256 tier, bytes32 commit)',
  'event DirectJoined(uint64 indexed matchId, uint64 indexed creatorTicketId, uint64 indexed joinerTicketId, address joiner, bytes32 joinerCommit)',
  'event Cancelled(uint64 indexed ticketId, address indexed wallet, uint256 tier)',
  'event Paired(uint64 indexed matchId, uint64 indexed ticketNewer, uint64 indexed ticketOlder, uint256 tier, uint64 refundAfter)',
  'event Settled(uint64 indexed matchId, uint8 result, uint256 fee)',
  'event Refunded(uint64 indexed matchId, address walletNewer, address walletOlder, uint256 tier)',
  'event Claimed(address indexed wallet, uint256 amount)',
]);

export const ESCROW_ABI = parseAbi([
  'event Queued(uint64 indexed ticketId, address indexed wallet, uint256 tier, bytes32 commit, uint64 queueIndex)',
  'event DirectCreated(uint64 indexed ticketId, address indexed creator, address indexed opponent, uint256 tier, bytes32 commit)',
  'event DirectJoined(uint64 indexed matchId, uint64 indexed creatorTicketId, uint64 indexed joinerTicketId, address joiner, bytes32 joinerCommit)',
  'event Cancelled(uint64 indexed ticketId, address indexed wallet, uint256 tier)',
  'event Paired(uint64 indexed matchId, uint64 indexed ticketNewer, uint64 indexed ticketOlder, uint256 tier, uint64 refundAfter)',
  'event Settled(uint64 indexed matchId, uint8 result, uint256 fee)',
  'event Refunded(uint64 indexed matchId, address walletNewer, address walletOlder, uint256 tier)',
  'event Claimed(address indexed wallet, uint256 amount)',
  'function feeRecipient() view returns (address)',
  'function lockPair(uint256 tier) returns (uint64 matchId)',
  'function matches(uint64 matchId) view returns (address walletNewer, uint64 ticketNewer, uint8 status, bool isDirect, address walletOlder, uint64 ticketOlder, uint64 tier, uint64 pairedAt)',
  'function settle(uint64 matchId, bytes sigNewer, bytes sigOlder, (uint8 seat, uint8 kind, bytes sig)[] actions)',
  'error ZeroAddress()',
  'error InvalidTier()',
  'error BadCommit()',
  'error SamePlayer()',
  'error TicketNotQueued()',
  'error NotTicketOwner()',
  'error NotDirectTicket()',
  'error NotInvitedOpponent()',
  'error NotEnoughTickets()',
  'error MatchNotPaired()',
  'error TooEarly()',
  'error NothingToClaim()',
  'error BadReveal()',
  'error BadActionSig()',
  'error ActionOrder()',
  'error ShoeExhausted()',
]);

const CHUNK_SIZE = 2000n;
const DEFAULT_BLOCKS_BACK = 6;

const feeRecipientCache = new Map<string, string>();

export interface IndexerOptions {
  pool: pg.Pool;
  publicClient: PublicClient;
  chainId: number;
  escrowAddress: Address;
  startBlock?: bigint;
  blocksBack?: number;
  confirmations?: number;
}

export interface IndexResult {
  fromBlock: bigint;
  toBlock: bigint;
  targetBlock: bigint;
  cursorAfter: bigint;
  applied: number;
}

export function extractRevertErrorName(error: unknown): string | null {
  if (!(error instanceof BaseError)) return null;
  const reverted = error.walk((err) => err instanceof ContractFunctionRevertedError);
  if (reverted instanceof ContractFunctionRevertedError) {
    return reverted.data?.errorName ?? null;
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceCaseInsensitive(text: string, needle: string, replacement: string): string {
  return text.replace(new RegExp(escapeRegExp(needle), 'gi'), replacement);
}

export function sanitizeRpcError(error: unknown, secrets: readonly string[] = []): string {
  const errorName = extractRevertErrorName(error);
  let text: string;
  if (errorName) {
    text = `ContractFunctionReverted(${errorName})`;
  } else if (error instanceof BaseError) {
    text = error.shortMessage || error.name;
  } else if (error instanceof Error) {
    text = error.message;
  } else {
    text = String(error);
  }

  for (const secret of secrets) {
    if (!secret) continue;
    text = replaceCaseInsensitive(text, secret, '<redacted>');
    if (/^0x[0-9a-fA-F]+$/.test(secret)) {
      text = replaceCaseInsensitive(text, secret.slice(2), '<redacted>');
    }
  }
  return text.replace(/0x[0-9a-fA-F]{128,}/g, '0x<redacted>');
}

async function resolveTargetBlock(
  publicClient: PublicClient,
  chainId: number,
  lastFinalized: bigint | null,
  confirmations?: number,
): Promise<bigint> {
  if (confirmations !== undefined && confirmations >= 0) {
    const latestNum = await publicClient.getBlockNumber({ cacheTime: 0 });
    const conf = BigInt(confirmations);
    return latestNum > conf ? latestNum - conf : 0n;
  }

  let finalizedNum: bigint | null = null;
  try {
    const finalizedBlock = await publicClient.getBlock({ blockTag: 'finalized' });
    finalizedNum = finalizedBlock.number;
  } catch {
    if (chainId !== 31337) {
      throw new Error(`Failed to read finalized block on chain ${chainId}`);
    }
  }

  if (chainId !== 31337) {
    if (finalizedNum === null) {
      throw new Error(`RPC returned null finalized block on chain ${chainId}`);
    }
    return finalizedNum;
  }

  const latestNum = await publicClient.getBlockNumber({ cacheTime: 0 });
  if (
    finalizedNum === null ||
    (lastFinalized !== null && finalizedNum <= lastFinalized) ||
    (finalizedNum === 0n && latestNum > 0n)
  ) {
    return latestNum;
  }
  return finalizedNum;
}

async function getFeeRecipient(
  publicClient: PublicClient,
  chainId: number,
  escrowAddress: Address,
): Promise<string> {
  const cacheKey = `${chainId}:${escrowAddress.toLowerCase()}`;
  const cached = feeRecipientCache.get(cacheKey);
  if (cached) return cached;

  const recipient = await publicClient.readContract({
    address: escrowAddress,
    abi: ESCROW_ABI,
    functionName: 'feeRecipient',
  });
  const normalized = recipient.toLowerCase();
  feeRecipientCache.set(cacheKey, normalized);
  return normalized;
}

async function upsertClaim(
  client: pg.PoolClient,
  chainId: number,
  contract: string,
  matchId: string,
  wallet: string,
  kind: 'win' | 'refund' | 'fee',
  amountUnits: bigint,
): Promise<void> {
  await client.query(
    `INSERT INTO claims (chain_id, contract, match_id, wallet, kind, amount_units, claim_tx)
     VALUES ($1, $2, $3, $4, $5, $6, NULL)
     ON CONFLICT (chain_id, contract, match_id, wallet, kind)
     DO UPDATE SET amount_units = claims.amount_units + EXCLUDED.amount_units`,
    [chainId, contract, matchId, wallet.toLowerCase(), kind, amountUnits.toString()],
  );
}

export async function indexOnce(opts: IndexerOptions): Promise<IndexResult> {
  const { pool, publicClient, chainId, escrowAddress } = opts;
  const contract = escrowAddress.toLowerCase();
  const startBlock = opts.startBlock ?? 0n;
  const blocksBack = BigInt(opts.blocksBack ?? DEFAULT_BLOCKS_BACK);

  const cursorRes = await pool.query<{ last_finalized_block: number | string }>(
    'SELECT last_finalized_block FROM chain_cursors WHERE chain_id = $1',
    [chainId],
  );
  const lastFinalized =
    cursorRes.rows.length > 0 ? BigInt(cursorRes.rows[0]!.last_finalized_block) : null;

  const targetBlock = await resolveTargetBlock(
    publicClient,
    chainId,
    lastFinalized,
    opts.confirmations,
  );

  if (
    (chainId === 31337 || opts.confirmations !== undefined) &&
    lastFinalized !== null &&
    targetBlock < lastFinalized
  ) {
    console.warn(
      `Chain ${chainId} target block (${targetBlock}) is behind cursor (${lastFinalized}); skipping pass`,
    );
    return {
      fromBlock: targetBlock,
      toBlock: targetBlock,
      targetBlock,
      cursorAfter: lastFinalized,
      applied: 0,
    };
  }

  let fromBlock: bigint;
  if (lastFinalized === null) {
    fromBlock = startBlock;
  } else {
    const nextBlock = lastFinalized + 1n;
    const lookbackStart = nextBlock > blocksBack ? nextBlock - blocksBack : 0n;
    fromBlock = lookbackStart > startBlock ? lookbackStart : startBlock;
  }

  if (targetBlock < fromBlock) {
    return {
      fromBlock,
      toBlock: targetBlock,
      targetBlock,
      cursorAfter: lastFinalized ?? startBlock - 1n,
      applied: 0,
    };
  }

  const blockTimestamps = new Map<bigint, Date>();
  let applied = 0;

  for (let chunkFrom = fromBlock; chunkFrom <= targetBlock; chunkFrom += CHUNK_SIZE) {
    const maxTo = chunkFrom + CHUNK_SIZE - 1n;
    const chunkTo = maxTo < targetBlock ? maxTo : targetBlock;

    const rawLogs = await publicClient.getLogs({
      address: escrowAddress,
      events: ESCROW_EVENTS,
      fromBlock: chunkFrom,
      toBlock: chunkTo,
      blockRange: CHUNK_SIZE,
    });

    const logs = rawLogs
      .filter((log) => !log.removed)
      .sort((a, b) => {
        const blockA = a.blockNumber ?? 0n;
        const blockB = b.blockNumber ?? 0n;
        if (blockA !== blockB) return blockA < blockB ? -1 : 1;
        return (a.logIndex ?? 0) - (b.logIndex ?? 0);
      });

    // Prefetch block timestamps and feeRecipient outside the Postgres transaction.
    for (const log of logs) {
      if (
        (log.eventName === 'Queued' ||
          log.eventName === 'DirectCreated' ||
          log.eventName === 'DirectJoined') &&
        log.blockNumber !== null &&
        log.blockNumber !== undefined &&
        !blockTimestamps.has(log.blockNumber)
      ) {
        const block = await publicClient.getBlock({ blockNumber: log.blockNumber });
        blockTimestamps.set(log.blockNumber, new Date(Number(block.timestamp) * 1000));
      }
      if (log.eventName === 'Settled' && log.args.fee !== undefined && log.args.fee > 0n) {
        await getFeeRecipient(publicClient, chainId, escrowAddress);
      }
    }

    const chunkApplied = await withTx(pool, async (client) => {
      let count = 0;

      for (const log of logs) {
        if (
          !log.eventName ||
          !log.transactionHash ||
          log.logIndex === null ||
          log.logIndex === undefined ||
          log.blockNumber === null ||
          log.blockNumber === undefined
        ) {
          continue;
        }

        const txHash = log.transactionHash.toLowerCase();
        const logIndex = Number(log.logIndex);
        const blockNumber = log.blockNumber;

        const dedup = await client.query<{ tx_hash: string }>(
          `INSERT INTO chain_logs (chain_id, tx_hash, log_index, block_number, event_name)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING
           RETURNING tx_hash`,
          [chainId, txHash, logIndex, blockNumber.toString(), log.eventName],
        );
        if (dedup.rows.length === 0) {
          continue;
        }

        switch (log.eventName) {
          case 'Queued': {
            const { ticketId, wallet, tier, commit, queueIndex } = log.args;
            if (
              ticketId === undefined ||
              !wallet ||
              tier === undefined ||
              !commit ||
              queueIndex === undefined
            ) {
              throw new Error(`Malformed Queued log at ${txHash}:${logIndex}`);
            }
            const queuedAt = blockTimestamps.get(blockNumber);
            if (!queuedAt) {
              throw new Error(`Missing block timestamp for block ${blockNumber}`);
            }
            await client.query(
              `INSERT INTO tickets (
                 chain_id, contract, id, wallet, mode, invited_wallet, tier_units,
                 commit_hash, queue_index, status, join_tx, match_id, queued_at
               ) VALUES ($1, $2, $3, $4, 'queue', NULL, $5, $6, $7, 'queued', $8, NULL, $9)
               ON CONFLICT (chain_id, contract, id) DO NOTHING`,
              [
                chainId,
                contract,
                ticketId.toString(),
                wallet.toLowerCase(),
                tier.toString(),
                commit.toLowerCase(),
                queueIndex.toString(),
                txHash,
                queuedAt,
              ],
            );
            break;
          }

          case 'DirectCreated': {
            const { ticketId, creator, opponent, tier, commit } = log.args;
            if (
              ticketId === undefined ||
              !creator ||
              !opponent ||
              tier === undefined ||
              !commit
            ) {
              throw new Error(`Malformed DirectCreated log at ${txHash}:${logIndex}`);
            }
            const queuedAt = blockTimestamps.get(blockNumber);
            if (!queuedAt) {
              throw new Error(`Missing block timestamp for block ${blockNumber}`);
            }
            await client.query(
              `INSERT INTO tickets (
                 chain_id, contract, id, wallet, mode, invited_wallet, tier_units,
                 commit_hash, queue_index, status, join_tx, match_id, queued_at
               ) VALUES ($1, $2, $3, $4, 'direct', $5, $6, $7, 0, 'queued', $8, NULL, $9)
               ON CONFLICT (chain_id, contract, id) DO NOTHING`,
              [
                chainId,
                contract,
                ticketId.toString(),
                creator.toLowerCase(),
                opponent.toLowerCase(),
                tier.toString(),
                commit.toLowerCase(),
                txHash,
                queuedAt,
              ],
            );
            break;
          }

          case 'DirectJoined': {
            const { matchId, creatorTicketId, joinerTicketId, joiner, joinerCommit } = log.args;
            if (
              matchId === undefined ||
              creatorTicketId === undefined ||
              joinerTicketId === undefined ||
              !joiner ||
              !joinerCommit
            ) {
              throw new Error(`Malformed DirectJoined log at ${txHash}:${logIndex}`);
            }
            const queuedAt = blockTimestamps.get(blockNumber);
            if (!queuedAt) {
              throw new Error(`Missing block timestamp for block ${blockNumber}`);
            }
            const creatorRes = await client.query<{ tier_units: number | string }>(
              `SELECT tier_units
               FROM tickets
               WHERE chain_id = $1 AND contract = $2 AND id = $3`,
              [chainId, contract, creatorTicketId.toString()],
            );
            if (creatorRes.rows.length === 0) {
              throw new Error(
                `Creator ticket ${creatorTicketId} not found for DirectJoined ${matchId}`,
              );
            }
            const tierUnits = BigInt(creatorRes.rows[0]!.tier_units).toString();
            await client.query(
              `INSERT INTO tickets (
                 chain_id, contract, id, wallet, mode, invited_wallet, tier_units,
                 commit_hash, queue_index, status, join_tx, match_id, queued_at
               ) VALUES ($1, $2, $3, $4, 'direct', NULL, $5, $6, 0, 'paired', $7, $8, $9)
               ON CONFLICT (chain_id, contract, id) DO NOTHING`,
              [
                chainId,
                contract,
                joinerTicketId.toString(),
                joiner.toLowerCase(),
                tierUnits,
                joinerCommit.toLowerCase(),
                txHash,
                matchId.toString(),
                queuedAt,
              ],
            );
            break;
          }

          case 'Cancelled': {
            const { ticketId } = log.args;
            if (ticketId === undefined) {
              throw new Error(`Malformed Cancelled log at ${txHash}:${logIndex}`);
            }
            await client.query(
              `UPDATE tickets
               SET status = 'closed'
               WHERE chain_id = $1 AND contract = $2 AND id = $3`,
              [chainId, contract, ticketId.toString()],
            );
            break;
          }

          case 'Paired': {
            const { matchId, ticketNewer, ticketOlder, tier, refundAfter } = log.args;
            if (
              matchId === undefined ||
              ticketNewer === undefined ||
              ticketOlder === undefined ||
              tier === undefined ||
              refundAfter === undefined
            ) {
              throw new Error(`Malformed Paired log at ${txHash}:${logIndex}`);
            }

            const ticketsRes = await client.query<{
              id: number | string;
              wallet: string;
              mode: 'queue' | 'direct';
            }>(
              `SELECT id, wallet, mode
               FROM tickets
               WHERE chain_id = $1 AND contract = $2 AND id IN ($3, $4)`,
              [chainId, contract, ticketNewer.toString(), ticketOlder.toString()],
            );
            const newerRow = ticketsRes.rows.find(
              (r) => BigInt(r.id) === ticketNewer,
            );
            const olderRow = ticketsRes.rows.find(
              (r) => BigInt(r.id) === ticketOlder,
            );
            if (!newerRow || !olderRow) {
              throw new Error(
                `Missing ticket(s) for Paired match ${matchId}: newer=${ticketNewer}, older=${ticketOlder}`,
              );
            }

            await client.query(
              `UPDATE tickets
               SET status = 'paired', match_id = $3
               WHERE chain_id = $1 AND contract = $2 AND id IN ($4, $5)`,
              [chainId, contract, matchId.toString(), ticketNewer.toString(), ticketOlder.toString()],
            );

            await client.query(
              `INSERT INTO matches (
                 chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older,
                 wallet_newer, wallet_older, status, seat_to_act, refund_after, state_json
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7, $8, $9, 'reveal', NULL,
                 to_timestamp($10::double precision), '{}'::jsonb
               )
               ON CONFLICT (chain_id, contract, id) DO NOTHING`,
              [
                chainId,
                contract,
                matchId.toString(),
                newerRow.mode,
                tier.toString(),
                ticketNewer.toString(),
                ticketOlder.toString(),
                newerRow.wallet.toLowerCase(),
                olderRow.wallet.toLowerCase(),
                Number(refundAfter),
              ],
            );
            break;
          }

          case 'Settled': {
            const { matchId, result, fee } = log.args;
            if (matchId === undefined || result === undefined || fee === undefined) {
              throw new Error(`Malformed Settled log at ${txHash}:${logIndex}`);
            }

            const matchRes = await client.query<{
              tier_units: number | string;
              ticket_newer: number | string;
              ticket_older: number | string;
              wallet_newer: string;
              wallet_older: string;
            }>(
              `SELECT tier_units, ticket_newer, ticket_older, wallet_newer, wallet_older
               FROM matches
               WHERE chain_id = $1 AND contract = $2 AND id = $3`,
              [chainId, contract, matchId.toString()],
            );
            if (matchRes.rows.length === 0) {
              throw new Error(`Match ${matchId} not found for Settled log`);
            }

            const matchRow = matchRes.rows[0]!;
            const tierUnits = BigInt(matchRow.tier_units);
            const pot = tierUnits * 2n;
            const feeUnits = BigInt(fee);
            const resultNum = Number(result);

            let resultStr: 'newer' | 'older' | 'push';
            let payoutNewer: bigint;
            let payoutOlder: bigint;
            if (resultNum === 0) {
              resultStr = 'newer';
              payoutNewer = pot - feeUnits;
              payoutOlder = 0n;
            } else if (resultNum === 1) {
              resultStr = 'older';
              payoutNewer = 0n;
              payoutOlder = pot - feeUnits;
            } else if (resultNum === 2) {
              resultStr = 'push';
              payoutNewer = tierUnits;
              payoutOlder = tierUnits;
            } else {
              throw new Error(`Invalid Settled result ${resultNum} for match ${matchId}`);
            }

            await client.query(
              `UPDATE matches
               SET status = 'settled',
                   seat_to_act = NULL,
                   result = $4,
                   fee_units = $5,
                   payout_newer = $6,
                   payout_older = $7,
                   settle_tx = $8
               WHERE chain_id = $1 AND contract = $2 AND id = $3`,
              [
                chainId,
                contract,
                matchId.toString(),
                resultStr,
                feeUnits.toString(),
                payoutNewer.toString(),
                payoutOlder.toString(),
                txHash,
              ],
            );

            await client.query(
              `UPDATE tickets
               SET status = 'closed'
               WHERE chain_id = $1 AND contract = $2 AND id IN ($3, $4)`,
              [
                chainId,
                contract,
                BigInt(matchRow.ticket_newer).toString(),
                BigInt(matchRow.ticket_older).toString(),
              ],
            );

            const existingSettledClaims = await client.query<{ exists: boolean }>(
              `SELECT EXISTS (
                 SELECT 1 FROM claims
                 WHERE chain_id = $1
                   AND contract = $2
                   AND match_id = $3
                   AND kind IN ('win', 'refund', 'fee')
               ) AS exists`,
              [chainId, contract, matchId.toString()],
            );

            if (!existingSettledClaims.rows[0]?.exists) {
              if (resultNum === 0) {
                await upsertClaim(
                  client,
                  chainId,
                  contract,
                  matchId.toString(),
                  matchRow.wallet_newer,
                  'win',
                  payoutNewer,
                );
              } else if (resultNum === 1) {
                await upsertClaim(
                  client,
                  chainId,
                  contract,
                  matchId.toString(),
                  matchRow.wallet_older,
                  'win',
                  payoutOlder,
                );
              } else {
                await upsertClaim(
                  client,
                  chainId,
                  contract,
                  matchId.toString(),
                  matchRow.wallet_newer,
                  'refund',
                  tierUnits,
                );
                await upsertClaim(
                  client,
                  chainId,
                  contract,
                  matchId.toString(),
                  matchRow.wallet_older,
                  'refund',
                  tierUnits,
                );
              }

              if (feeUnits > 0n) {
                const feeRecipient = feeRecipientCache.get(`${chainId}:${contract}`);
                if (!feeRecipient) {
                  throw new Error(`Missing cached feeRecipient for ${chainId}:${contract}`);
                }
                await upsertClaim(
                  client,
                  chainId,
                  contract,
                  matchId.toString(),
                  feeRecipient,
                  'fee',
                  feeUnits,
                );
              }
            }
            break;
          }

          case 'Refunded': {
            const { matchId, walletNewer, walletOlder, tier } = log.args;
            if (
              matchId === undefined ||
              !walletNewer ||
              !walletOlder ||
              tier === undefined
            ) {
              throw new Error(`Malformed Refunded log at ${txHash}:${logIndex}`);
            }

            const matchRes = await client.query<{
              ticket_newer: number | string;
              ticket_older: number | string;
            }>(
              `SELECT ticket_newer, ticket_older
               FROM matches
               WHERE chain_id = $1 AND contract = $2 AND id = $3`,
              [chainId, contract, matchId.toString()],
            );
            if (matchRes.rows.length === 0) {
              throw new Error(`Match ${matchId} not found for Refunded log`);
            }

            const matchRow = matchRes.rows[0]!;
            const tierStr = tier.toString();

            await client.query(
              `UPDATE matches
               SET status = 'refunded',
                   seat_to_act = NULL,
                   result = NULL,
                   fee_units = 0,
                   payout_newer = $4,
                   payout_older = $4
               WHERE chain_id = $1 AND contract = $2 AND id = $3`,
              [chainId, contract, matchId.toString(), tierStr],
            );

            await client.query(
              `UPDATE tickets
               SET status = 'closed'
               WHERE chain_id = $1 AND contract = $2 AND id IN ($3, $4)`,
              [
                chainId,
                contract,
                BigInt(matchRow.ticket_newer).toString(),
                BigInt(matchRow.ticket_older).toString(),
              ],
            );

            const existingRefundClaims = await client.query<{ exists: boolean }>(
              `SELECT EXISTS (
                 SELECT 1 FROM claims
                 WHERE chain_id = $1
                   AND contract = $2
                   AND match_id = $3
                   AND kind = 'refund'
               ) AS exists`,
              [chainId, contract, matchId.toString()],
            );

            if (!existingRefundClaims.rows[0]?.exists) {
              await upsertClaim(
                client,
                chainId,
                contract,
                matchId.toString(),
                walletNewer,
                'refund',
                tier,
              );
              await upsertClaim(
                client,
                chainId,
                contract,
                matchId.toString(),
                walletOlder,
                'refund',
                tier,
              );
            }
            break;
          }

          case 'Claimed': {
            const { wallet } = log.args;
            if (!wallet) {
              throw new Error(`Malformed Claimed log at ${txHash}:${logIndex}`);
            }
            await client.query(
              `UPDATE claims
               SET claim_tx = $4
               WHERE chain_id = $1
                 AND contract = $2
                 AND wallet = $3
                 AND claim_tx IS NULL`,
              [chainId, contract, wallet.toLowerCase(), txHash],
            );
            break;
          }
        }

        count += 1;
      }

      await client.query(
        `INSERT INTO chain_cursors (chain_id, last_finalized_block)
         VALUES ($1, $2)
         ON CONFLICT (chain_id)
         DO UPDATE SET last_finalized_block = GREATEST(
           chain_cursors.last_finalized_block,
           EXCLUDED.last_finalized_block
         )`,
        [chainId, chunkTo.toString()],
      );

      return count;
    });

    applied += chunkApplied;
  }

  return {
    fromBlock,
    toBlock: targetBlock,
    targetBlock,
    cursorAfter: lastFinalized !== null && lastFinalized > targetBlock ? lastFinalized : targetBlock,
    applied,
  };
}
