import type { Pool, PoolClient } from 'pg';
import type { PvpActionKind, PvpPublicState, PvpResult, PvpSeat } from '../game/pvp.ts';
import { HttpError } from '../http/errors.ts';

export type PvpTicketMode = 'queue' | 'direct';
export type PvpTicketStatus = 'queued' | 'paired' | 'closed';
export type PvpMatchStatus = 'reveal' | 'acting' | 'ready' | 'settled' | 'refunded';

export interface PvpScopeFilter {
  chainId?: number;
  contract?: string;
}

export interface PvpTicketRecord {
  chainId: number;
  contract: string;
  id: number;
  wallet: string;
  mode: PvpTicketMode;
  invitedWallet: string | null;
  tierUnits: number;
  commitHash: string;
  queueIndex: number;
  status: PvpTicketStatus;
  joinTx: string;
  matchId: number | null;
  queuedAt: Date;
}

export interface PvpMatchRecord {
  chainId: number;
  contract: string;
  id: number;
  mode: PvpTicketMode;
  tierUnits: number;
  ticketNewer: number;
  ticketOlder: number;
  walletNewer: string;
  walletOlder: string;
  status: PvpMatchStatus;
  seatToAct: PvpSeat | null;
  refundAfter: Date;
  withinRefundWindow: boolean;
  stateJson: PvpPublicState | null;
  result: PvpResult | null;
  feeUnits: number | null;
  payoutNewer: number | null;
  payoutOlder: number | null;
  settleTx: string | null;
  createdAt: Date;
}

export interface PvpActionRecord {
  nonce: number;
  wallet: string;
  seat: PvpSeat;
  kind: PvpActionKind;
  visibleCommit: string;
  signature: string;
}

export interface InsertPvpActionInput {
  chainId: number;
  contract: string;
  matchId: number;
  nonce: number;
  wallet: string;
  seat: PvpSeat;
  kind: PvpActionKind;
  visibleCommit: string;
  signature: string;
}

export interface UpdatePvpMatchProgressInput {
  chainId: number;
  contract: string;
  matchId: number;
  status: PvpMatchStatus;
  seatToAct: PvpSeat | null;
  stateJson: PvpPublicState;
  result: PvpResult | null;
}

interface TicketRow {
  chain_id: number;
  contract: string;
  id: number;
  wallet: string;
  mode: PvpTicketMode;
  invited_wallet: string | null;
  tier_units: number;
  commit_hash: string;
  queue_index: number;
  status: PvpTicketStatus;
  join_tx: string;
  match_id: number | null;
  queued_at: Date;
}

interface MatchRow {
  chain_id: number;
  contract: string;
  id: number;
  mode: PvpTicketMode;
  tier_units: number;
  ticket_newer: number;
  ticket_older: number;
  wallet_newer: string;
  wallet_older: string;
  status: PvpMatchStatus;
  seat_to_act: number | null;
  refund_after: Date;
  within_refund_window: boolean;
  state_json: unknown;
  result: PvpResult | null;
  fee_units: number | null;
  payout_newer: number | null;
  payout_older: number | null;
  settle_tx: string | null;
  created_at: Date;
}

interface ActionRow {
  nonce: number;
  wallet: string;
  seat: number;
  kind: PvpActionKind;
  visible_commit: string;
  signature: string;
}

const TICKET_COLUMNS = `
  chain_id, contract, id, wallet, mode, invited_wallet, tier_units,
  commit_hash, queue_index, status, join_tx, match_id, queued_at
`;

const MATCH_COLUMNS = `
  chain_id, contract, id, mode, tier_units, ticket_newer, ticket_older,
  wallet_newer, wallet_older, status, seat_to_act, refund_after,
  (clock_timestamp() <= refund_after) AS within_refund_window,
  state_json, result, fee_units, payout_newer, payout_older, settle_tx, created_at
`;

function scopeParams(scope?: PvpScopeFilter): [number | null, string | null] {
  return [scope?.chainId ?? null, scope?.contract ? scope.contract.toLowerCase() : null];
}

function parsePublicState(value: unknown): PvpPublicState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length === 0) return null;
  if (!('seat0' in record) || !('seat1' in record) || !('dealerUp' in record)) return null;
  return value as PvpPublicState;
}

function mapTicket(row: TicketRow): PvpTicketRecord {
  return {
    chainId: row.chain_id,
    contract: row.contract.toLowerCase(),
    id: row.id,
    wallet: row.wallet.toLowerCase(),
    mode: row.mode,
    invitedWallet: row.invited_wallet ? row.invited_wallet.toLowerCase() : null,
    tierUnits: row.tier_units,
    commitHash: row.commit_hash.toLowerCase(),
    queueIndex: row.queue_index,
    status: row.status,
    joinTx: row.join_tx,
    matchId: row.match_id,
    queuedAt: new Date(row.queued_at),
  };
}

function mapMatch(row: MatchRow): PvpMatchRecord {
  return {
    chainId: row.chain_id,
    contract: row.contract.toLowerCase(),
    id: row.id,
    mode: row.mode,
    tierUnits: row.tier_units,
    ticketNewer: row.ticket_newer,
    ticketOlder: row.ticket_older,
    walletNewer: row.wallet_newer.toLowerCase(),
    walletOlder: row.wallet_older.toLowerCase(),
    status: row.status,
    seatToAct: row.seat_to_act === 0 || row.seat_to_act === 1 ? row.seat_to_act : null,
    refundAfter: new Date(row.refund_after),
    withinRefundWindow: Boolean(row.within_refund_window),
    stateJson: parsePublicState(row.state_json),
    result: row.result,
    feeUnits: row.fee_units,
    payoutNewer: row.payout_newer,
    payoutOlder: row.payout_older,
    settleTx: row.settle_tx,
    createdAt: new Date(row.created_at),
  };
}

export async function getTierQueuedCounts(pool: Pool, scope?: PvpScopeFilter): Promise<Map<number, number>> {
  const [chainId, contract] = scopeParams(scope);
  const result = await pool.query<{ tier_units: number; queued_count: number }>(
    `SELECT tier_units, count(*)::int AS queued_count
     FROM tickets
     WHERE mode = 'queue'
       AND status = 'queued'
       AND ($1::bigint IS NULL OR chain_id = $1)
       AND ($2::text IS NULL OR contract = $2)
     GROUP BY tier_units`,
    [chainId, contract],
  );
  const counts = new Map<number, number>();
  for (const row of result.rows) {
    counts.set(row.tier_units, row.queued_count);
  }
  return counts;
}

export async function findOpenQueueTicket(
  pool: Pool,
  wallet: string,
  scope?: PvpScopeFilter,
): Promise<PvpTicketRecord | null> {
  const [chainId, contract] = scopeParams(scope);
  const result = await pool.query<TicketRow>(
    `SELECT ${TICKET_COLUMNS}
     FROM tickets
     WHERE wallet = $1
       AND mode = 'queue'
       AND status = 'queued'
       AND ($2::bigint IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)
     ORDER BY queued_at ASC, id ASC
     LIMIT 1`,
    [wallet.toLowerCase(), chainId, contract],
  );
  const row = result.rows[0];
  return row ? mapTicket(row) : null;
}

export async function countQueuedAhead(
  pool: Pool,
  ticket: { chainId: number; contract: string; tierUnits: number; queueIndex: number },
): Promise<number> {
  const result = await pool.query<{ ahead: number }>(
    `SELECT count(*)::int AS ahead
     FROM tickets
     WHERE chain_id = $1
       AND contract = $2
       AND tier_units = $3
       AND mode = 'queue'
       AND status = 'queued'
       AND queue_index < $4`,
    [ticket.chainId, ticket.contract.toLowerCase(), ticket.tierUnits, ticket.queueIndex],
  );
  return result.rows[0]?.ahead ?? 0;
}

export async function findActiveQueueMatch(
  pool: Pool,
  wallet: string,
  scope?: PvpScopeFilter,
): Promise<PvpMatchRecord | null> {
  const [chainId, contract] = scopeParams(scope);
  const normalized = wallet.toLowerCase();
  const result = await pool.query<MatchRow>(
    `SELECT ${MATCH_COLUMNS}
     FROM matches
     WHERE mode = 'queue'
       AND status IN ('reveal', 'acting', 'ready')
       AND (wallet_newer = $1 OR wallet_older = $1)
       AND ($2::bigint IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [normalized, chainId, contract],
  );
  const row = result.rows[0];
  return row ? mapMatch(row) : null;
}

export async function listIncomingDirectTickets(
  pool: Pool,
  wallet: string,
  scope?: PvpScopeFilter,
): Promise<PvpTicketRecord[]> {
  const [chainId, contract] = scopeParams(scope);
  const result = await pool.query<TicketRow>(
    `SELECT ${TICKET_COLUMNS}
     FROM tickets
     WHERE mode = 'direct'
       AND status = 'queued'
       AND invited_wallet = $1
       AND ($2::bigint IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)
     ORDER BY queued_at DESC, id DESC`,
    [wallet.toLowerCase(), chainId, contract],
  );
  return result.rows.map(mapTicket);
}

export async function listOutgoingDirectTickets(
  pool: Pool,
  wallet: string,
  scope?: PvpScopeFilter,
): Promise<PvpTicketRecord[]> {
  const [chainId, contract] = scopeParams(scope);
  const result = await pool.query<TicketRow>(
    `SELECT ${TICKET_COLUMNS}
     FROM tickets
     WHERE mode = 'direct'
       AND status = 'queued'
       AND wallet = $1
       AND ($2::bigint IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)
     ORDER BY queued_at DESC, id DESC`,
    [wallet.toLowerCase(), chainId, contract],
  );
  return result.rows.map(mapTicket);
}

export async function listActiveDirectMatches(
  pool: Pool,
  wallet: string,
  scope?: PvpScopeFilter,
): Promise<PvpMatchRecord[]> {
  const [chainId, contract] = scopeParams(scope);
  const result = await pool.query<MatchRow>(
    `SELECT ${MATCH_COLUMNS}
     FROM matches
     WHERE mode = 'direct'
       AND status IN ('reveal', 'acting', 'ready')
       AND (wallet_newer = $1 OR wallet_older = $1)
       AND ($2::bigint IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)
     ORDER BY created_at DESC, id DESC`,
    [wallet.toLowerCase(), chainId, contract],
  );
  return result.rows.map(mapMatch);
}

export async function findDirectTicketById(
  pool: Pool,
  ticketId: number,
  scope?: PvpScopeFilter,
): Promise<PvpTicketRecord | null> {
  const [chainId, contract] = scopeParams(scope);
  const result = await pool.query<TicketRow>(
    `SELECT ${TICKET_COLUMNS}
     FROM tickets
     WHERE id = $1
       AND mode = 'direct'
       AND ($2::bigint IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)`,
    [ticketId, chainId, contract],
  );
  if (result.rows.length === 0) return null;
  if (result.rows.length > 1) {
    throw new HttpError(409, 'Multiple direct tickets match this id; specify chainId and contract');
  }
  return mapTicket(result.rows[0]!);
}

export async function findMatch(
  pool: Pool,
  matchId: number,
  scope?: PvpScopeFilter,
): Promise<PvpMatchRecord | null> {
  const [chainId, contract] = scopeParams(scope);
  const result = await pool.query<MatchRow>(
    `SELECT ${MATCH_COLUMNS}
     FROM matches
     WHERE id = $1
       AND ($2::bigint IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)`,
    [matchId, chainId, contract],
  );
  if (result.rows.length === 0) return null;
  if (result.rows.length > 1) {
    throw new HttpError(409, 'Multiple matches match this id; specify chainId and contract');
  }
  return mapMatch(result.rows[0]!);
}

export async function lockMatch(
  client: PoolClient,
  matchId: number,
  scope?: PvpScopeFilter,
): Promise<PvpMatchRecord | null> {
  const [chainId, contract] = scopeParams(scope);
  const result = await client.query<MatchRow>(
    `SELECT ${MATCH_COLUMNS}
     FROM matches
     WHERE id = $1
       AND ($2::bigint IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)
     FOR UPDATE`,
    [matchId, chainId, contract],
  );
  if (result.rows.length === 0) return null;
  if (result.rows.length > 1) {
    throw new HttpError(409, 'Multiple matches match this id; specify chainId and contract');
  }
  return mapMatch(result.rows[0]!);
}

export async function findTicket(
  client: PoolClient,
  chainId: number,
  contract: string,
  ticketId: number,
): Promise<PvpTicketRecord | null> {
  const result = await client.query<TicketRow>(
    `SELECT ${TICKET_COLUMNS}
     FROM tickets
     WHERE chain_id = $1 AND contract = $2 AND id = $3`,
    [chainId, contract.toLowerCase(), ticketId],
  );
  const row = result.rows[0];
  return row ? mapTicket(row) : null;
}

export async function getRevealPresence(
  db: Pool | PoolClient,
  chainId: number,
  contract: string,
  ticketNewer: number,
  ticketOlder: number,
): Promise<Set<number>> {
  const result = await db.query<{ ticket_id: number }>(
    `SELECT ticket_id
     FROM reveals
     WHERE chain_id = $1 AND contract = $2 AND ticket_id IN ($3, $4)`,
    [chainId, contract.toLowerCase(), ticketNewer, ticketOlder],
  );
  return new Set(result.rows.map((row) => row.ticket_id));
}

export async function listMatchReveals(
  db: Pool | PoolClient,
  chainId: number,
  contract: string,
  ticketNewer: number,
  ticketOlder: number,
): Promise<Map<number, string>> {
  const result = await db.query<{ ticket_id: number; signature: string }>(
    `SELECT ticket_id, signature
     FROM reveals
     WHERE chain_id = $1 AND contract = $2 AND ticket_id IN ($3, $4)`,
    [chainId, contract.toLowerCase(), ticketNewer, ticketOlder],
  );
  const reveals = new Map<number, string>();
  for (const row of result.rows) {
    reveals.set(row.ticket_id, row.signature);
  }
  return reveals;
}

export async function insertReveal(
  client: PoolClient,
  chainId: number,
  contract: string,
  ticketId: number,
  signature: string,
): Promise<void> {
  await client.query(
    `INSERT INTO reveals (chain_id, contract, ticket_id, signature)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (chain_id, contract, ticket_id) DO NOTHING`,
    [chainId, contract.toLowerCase(), ticketId, signature],
  );
}

export async function listMatchActions(
  db: Pool | PoolClient,
  chainId: number,
  contract: string,
  matchId: number,
): Promise<PvpActionRecord[]> {
  const result = await db.query<ActionRow>(
    `SELECT nonce, wallet, seat, kind, visible_commit, signature
     FROM actions
     WHERE chain_id = $1 AND contract = $2 AND match_id = $3
     ORDER BY nonce ASC`,
    [chainId, contract.toLowerCase(), matchId],
  );
  return result.rows.map((row) => ({
    nonce: row.nonce,
    wallet: row.wallet.toLowerCase(),
    seat: row.seat === 0 ? 0 : 1,
    kind: row.kind,
    visibleCommit: row.visible_commit.toLowerCase(),
    signature: row.signature,
  }));
}

export async function insertAction(client: PoolClient, input: InsertPvpActionInput): Promise<void> {
  await client.query(
    `INSERT INTO actions (chain_id, contract, match_id, nonce, wallet, seat, kind, visible_commit, signature)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      input.chainId,
      input.contract.toLowerCase(),
      input.matchId,
      input.nonce,
      input.wallet.toLowerCase(),
      input.seat,
      input.kind,
      input.visibleCommit.toLowerCase(),
      input.signature,
    ],
  );
}

export async function updateMatchProgress(client: PoolClient, input: UpdatePvpMatchProgressInput): Promise<void> {
  await client.query(
    `UPDATE matches
     SET status = $4,
         seat_to_act = $5,
         state_json = $6::jsonb,
         result = $7
     WHERE chain_id = $1 AND contract = $2 AND id = $3`,
    [
      input.chainId,
      input.contract.toLowerCase(),
      input.matchId,
      input.status,
      input.seatToAct,
      JSON.stringify(input.stateJson),
      input.result,
    ],
  );
}

export async function listWalletFinishedMatches(
  pool: Pool,
  wallet: string,
  scope?: PvpScopeFilter,
  limit = 20,
): Promise<PvpMatchRecord[]> {
  const [chainId, contract] = scopeParams(scope);
  const clampedLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
  const result = await pool.query<MatchRow>(
    `SELECT ${MATCH_COLUMNS}
     FROM matches
     WHERE (wallet_newer = $1 OR wallet_older = $1)
       AND status IN ('settled', 'refunded')
       AND ($2::int IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)
     ORDER BY created_at DESC, id DESC
     LIMIT $4`,
    [wallet.toLowerCase(), chainId, contract, clampedLimit],
  );
  return result.rows.map(mapMatch);
}

export interface WalletHistoryStats {
  matchesPlayed: number;
  wins: number;
  losses: number;
  pushes: number;
  refunds: number;
  netUnits: number;
}

export async function getWalletMatchStats(
  pool: Pool,
  wallet: string,
  scope?: PvpScopeFilter,
): Promise<WalletHistoryStats> {
  const [chainId, contract] = scopeParams(scope);
  const w = wallet.toLowerCase();
  const result = await pool.query<{
    matches_played: string;
    wins: string;
    losses: string;
    pushes: string;
    refunds: string;
    net_units: string;
  }>(
    `SELECT
       count(*) AS matches_played,
       count(*) FILTER (
         WHERE status = 'settled' AND wallet_newer <> wallet_older AND (
           (wallet_newer = $1 AND result = 'newer') OR
           (wallet_older = $1 AND result = 'older')
         )
       ) AS wins,
       count(*) FILTER (
         WHERE status = 'settled' AND wallet_newer <> wallet_older AND (
           (wallet_newer = $1 AND result = 'older') OR
           (wallet_older = $1 AND result = 'newer')
         )
       ) AS losses,
       count(*) FILTER (
         WHERE status = 'settled' AND result = 'push'
       ) AS pushes,
       count(*) FILTER (
         WHERE status = 'refunded'
       ) AS refunds,
       coalesce(sum(
         CASE
           WHEN status = 'refunded' THEN 0::bigint
           WHEN wallet_newer = $1 AND wallet_older = $1 THEN
             (coalesce(payout_newer, 0)::bigint + coalesce(payout_older, 0)::bigint) - (tier_units::bigint * 2)
           WHEN wallet_newer = $1 THEN
             coalesce(payout_newer, 0)::bigint - tier_units::bigint
           ELSE
             coalesce(payout_older, 0)::bigint - tier_units::bigint
         END
       ), 0) AS net_units
     FROM matches
     WHERE (wallet_newer = $1 OR wallet_older = $1)
       AND status IN ('settled', 'refunded')
       AND ($2::int IS NULL OR chain_id = $2)
       AND ($3::text IS NULL OR contract = $3)`,
    [w, chainId, contract],
  );
  const row = result.rows[0];
  return {
    matchesPlayed: Number(row?.matches_played ?? 0),
    wins: Number(row?.wins ?? 0),
    losses: Number(row?.losses ?? 0),
    pushes: Number(row?.pushes ?? 0),
    refunds: Number(row?.refunds ?? 0),
    netUnits: Number(row?.net_units ?? 0),
  };
}
