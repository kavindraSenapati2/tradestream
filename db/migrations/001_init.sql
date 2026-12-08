CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Dedicated non-loginable system account for automated paper strategy orders
INSERT INTO users (id, email, password_hash, is_system)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  'strategy-runner@tradestream.local',
  '!disabled!',
  TRUE
)
ON CONFLICT (email) DO NOTHING;

CREATE TABLE IF NOT EXISTS exchange_keys (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  exchange TEXT NOT NULL DEFAULT 'binance_spot_testnet',
  api_key_enc TEXT NOT NULL,
  api_secret_enc TEXT NOT NULL,
  api_key_last4 VARCHAR(4) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS candles (
  id BIGSERIAL PRIMARY KEY,
  symbol VARCHAR(20) NOT NULL,
  interval VARCHAR(10) NOT NULL DEFAULT '1m',
  open_time TIMESTAMPTZ NOT NULL,
  close_time TIMESTAMPTZ NOT NULL,
  open NUMERIC(20, 8) NOT NULL,
  high NUMERIC(20, 8) NOT NULL,
  low NUMERIC(20, 8) NOT NULL,
  close NUMERIC(20, 8) NOT NULL,
  volume NUMERIC(24, 8) NOT NULL,
  quote_volume NUMERIC(24, 8) NOT NULL DEFAULT 0,
  trade_count INTEGER NOT NULL DEFAULT 0,
  is_closed BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_candles_symbol_open_time UNIQUE (symbol, open_time)
);

CREATE INDEX IF NOT EXISTS idx_candles_symbol_time
  ON candles (symbol, open_time DESC);

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_order_id VARCHAR(36) NOT NULL,
  exchange_order_id TEXT,
  symbol VARCHAR(20) NOT NULL,
  side VARCHAR(10) NOT NULL CHECK (side IN ('BUY', 'SELL')),
  type VARCHAR(20) NOT NULL CHECK (type IN ('MARKET', 'LIMIT')),
  mode VARCHAR(20) NOT NULL CHECK (mode IN ('paper', 'testnet')),
  quantity NUMERIC(20, 8) NOT NULL CHECK (quantity > 0),
  price NUMERIC(20, 8),
  executed_qty NUMERIC(20, 8) NOT NULL DEFAULT 0,
  executed_price NUMERIC(20, 8),
  status VARCHAR(30) NOT NULL,
  source VARCHAR(20) NOT NULL DEFAULT 'manual',
  raw_response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_orders_user_client_order_id UNIQUE (user_id, client_order_id)
);

CREATE INDEX IF NOT EXISTS idx_orders_user_created
  ON orders (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS positions (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol VARCHAR(20) NOT NULL,
  mode VARCHAR(20) NOT NULL CHECK (mode IN ('paper', 'testnet')),
  quantity NUMERIC(20, 8) NOT NULL DEFAULT 0,
  avg_entry_price NUMERIC(20, 8) NOT NULL DEFAULT 0,
  realized_pnl NUMERIC(20, 8) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, symbol, mode)
);

CREATE TABLE IF NOT EXISTS strategy_decisions (
  id BIGSERIAL PRIMARY KEY,
  strategy_name VARCHAR(50) NOT NULL,
  symbol VARCHAR(20) NOT NULL,
  candle_open_time TIMESTAMPTZ NOT NULL,
  close_price NUMERIC(20, 8) NOT NULL,
  short_sma NUMERIC(20, 8),
  long_sma NUMERIC(20, 8),
  signal VARCHAR(20) NOT NULL CHECK (signal IN ('HOLD', 'BUY', 'SELL', 'STOP_LOSS')),
  reason TEXT NOT NULL,
  position_qty NUMERIC(20, 8) NOT NULL DEFAULT 0,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_strategy_decisions_symbol_time
  ON strategy_decisions (symbol, candle_open_time DESC);
