export const PVP_SQL = `
CREATE TABLE IF NOT EXISTS chain_cursors (
  chain_id BIGINT PRIMARY KEY,
  last_finalized_block BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS chain_logs (
  chain_id BIGINT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number BIGINT NOT NULL,
  event_name TEXT NOT NULL,
  PRIMARY KEY (chain_id, tx_hash, log_index)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chain_logs'
      AND column_name = 'chain_id'
  ) THEN
    ALTER TABLE chain_logs ADD COLUMN chain_id BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE chain_logs DROP CONSTRAINT IF EXISTS chain_logs_pkey;
    ALTER TABLE chain_logs ADD PRIMARY KEY (chain_id, tx_hash, log_index);
    ALTER TABLE chain_logs ALTER COLUMN chain_id DROP DEFAULT;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS tickets (
  chain_id BIGINT NOT NULL,
  contract TEXT NOT NULL,
  id BIGINT NOT NULL,
  wallet TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'queue' CHECK (mode IN ('queue', 'direct')),
  invited_wallet TEXT,
  tier_units BIGINT NOT NULL,
  commit_hash TEXT NOT NULL,
  queue_index BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('queued', 'paired', 'closed')),
  join_tx TEXT NOT NULL,
  match_id BIGINT,
  queued_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, contract, id)
);

CREATE INDEX IF NOT EXISTS tickets_line_idx
  ON tickets (chain_id, contract, tier_units, status, mode, queue_index);

CREATE INDEX IF NOT EXISTS tickets_direct_idx
  ON tickets (chain_id, contract, invited_wallet, status)
  WHERE mode = 'direct';

CREATE TABLE IF NOT EXISTS matches (
  chain_id BIGINT NOT NULL,
  contract TEXT NOT NULL,
  id BIGINT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'queue' CHECK (mode IN ('queue', 'direct')),
  tier_units BIGINT NOT NULL,
  ticket_newer BIGINT NOT NULL,
  ticket_older BIGINT NOT NULL,
  wallet_newer TEXT NOT NULL,
  wallet_older TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reveal', 'acting', 'ready', 'settled', 'refunded')),
  seat_to_act SMALLINT,
  refund_after TIMESTAMPTZ NOT NULL,
  state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  result TEXT CHECK (result IN ('newer', 'older', 'push')),
  fee_units BIGINT,
  payout_newer BIGINT,
  payout_older BIGINT,
  settle_tx TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, contract, id)
);

CREATE TABLE IF NOT EXISTS reveals (
  chain_id BIGINT NOT NULL,
  contract TEXT NOT NULL,
  ticket_id BIGINT NOT NULL,
  signature TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, contract, ticket_id)
);

CREATE TABLE IF NOT EXISTS actions (
  chain_id BIGINT NOT NULL,
  contract TEXT NOT NULL,
  match_id BIGINT NOT NULL,
  nonce INTEGER NOT NULL,
  wallet TEXT NOT NULL,
  seat SMALLINT NOT NULL CHECK (seat IN (0, 1)),
  kind TEXT NOT NULL CHECK (kind IN ('hit', 'stand')),
  visible_commit TEXT NOT NULL,
  signature TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, contract, match_id, nonce)
);

CREATE TABLE IF NOT EXISTS claims (
  chain_id BIGINT NOT NULL,
  contract TEXT NOT NULL,
  match_id BIGINT NOT NULL,
  wallet TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('win', 'refund', 'fee')),
  amount_units BIGINT NOT NULL,
  claim_tx TEXT,
  PRIMARY KEY (chain_id, contract, match_id, wallet, kind)
);

CREATE TABLE IF NOT EXISTS pvp_sessions (
  token_hash TEXT PRIMARY KEY,
  wallet TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
`;
