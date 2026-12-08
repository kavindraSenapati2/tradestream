# Key Design Decisions

## 1. Go WebSocket Ingestor + RabbitMQ Decoupling
The Binance WebSocket reader runs in Go to keep persistent stream handling, JSON framing, and reconnection lightweight while decoupling ingestion from database writes via RabbitMQ. If Node or PostgreSQL restarts under bursty tick traffic, durable RabbitMQ queues buffer raw `kline_1m` events instead of dropping live market updates.

## 2. In-Memory Candle Deduplication Before PostgreSQL Batch Upserts
PostgreSQL throws a cardinality error when a single multi-row `INSERT ... ON CONFLICT DO UPDATE` statement targets the same `(symbol, open_time)` key twice. The Node `CandleBuilder` coalesces multiple intra-minute updates per `(symbol, open_time)` in memory before flushing a single parameterized `UNNEST`-style or multi-value upsert batch every `CANDLE_FLUSH_INTERVAL_MS` or `CANDLE_BATCH_SIZE`.

## 3. Redis Pub/Sub for WebSocket Fanout and Atomic Rate Limiting
Redis separates real-time fanout (`market:live`, `candles:closed`) from durable storage in PostgreSQL so API WebSocket nodes stay stateless and horizontally scalable. Per-user HTTP rate limiting uses an atomic Redis `INCR` + `EXPIRE` Lua script keyed by authenticated `userId` (with IP fallback on `/auth/*`) to avoid race conditions across concurrent requests.

## 4. Per-User AES-256-GCM Key Storage and Pre-Claimed Order Idempotency
User Binance Spot Testnet credentials are encrypted at rest with AES-256-GCM using a 32-byte `ENCRYPTION_KEY` and a fresh random 12-byte IV per write so plaintext keys never touch disk or logs. Order placement reserves `(user_id, client_order_id)` via a `UNIQUE` PostgreSQL constraint before calling Binance `POST /api/v3/order` (`newClientOrderId`), preventing duplicate exchange executions on client retries or concurrent double-submits.

## 5. Shared Pure Strategy Engine for Live Paper Trading and Backtesting
The SMA crossover, stop-loss, and max-position-size rules live in a single pure module (`SmaCrossoverStrategy`) that accepts a sequential stream of closed candles and emits deterministic trade signals. Replaying historical klines through this identical decision function eliminates live/backtest logic drift, while the live runner hard-enforces `mode === 'paper'` and records every decision to `strategy_decisions`.

## 6. Binance Retry Policy and Backoff Separation
The Spot Testnet client retries transient network failures, HTTP `5xx`, and `429` responses using exponential backoff with full jitter, honoring `Retry-After` headers and failing fast on non-retryable `4xx` rejections (such as invalid quantity or permissions). Repeated `418` IP-ban responses trigger a local cooldown guard instead of retrying aggressively.

## 7. Single-Channel Redis Fanout and Advisory-Locked Migrations
The ingestor publishes all live symbol updates to one Redis channel (`market:live`) and the WebSocket server filters in-memory via an inverted `symbol -> Set<WebSocket>` map, avoiding Redis `SUBSCRIBE`/`UNSUBSCRIBE` churn as clients connect or change tickers. Database schema migrations acquire a PostgreSQL session advisory lock (`pg_advisory_lock`) so concurrent `api` and `ingestor` container startups never race on `CREATE TABLE` or seed inserts.
