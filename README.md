# TradeStream

TradeStream is a real-time market data ingestion, paper/testnet trading, automated strategy execution, and historical backtesting engine built with **Go**, **Node.js (Express)**, **WebSockets**, **RabbitMQ**, **Redis**, **PostgreSQL**, and **Binance Spot Testnet**.

---

## Architecture

```mermaid
flowchart LR
  BWS["Binance Public WebSocket<br/>(btcusdt@kline_1m, ethusdt@kline_1m)"] -->|"Raw JSON frames"| GW["Go Worker<br/>(Exponential Backoff + Confirms)"]
  GW -->|"AMQP topic: market.ticks"| RMQ[("RabbitMQ<br/>kline.1m.ticks")]
  RMQ -->|"Prefetch 100"| ING["Node Ingestor<br/>(Normalizer + CandleBuilder)"]
  ING -->|"Batch Upsert<br/>UNIQUE(symbol, open_time)"| PG[("PostgreSQL")]
  ING -->|"Closed 1m Candles"| STRAT["Live Strategy Runner<br/>(SMA Crossover, Paper Only)"]
  STRAT -->|"Paper Orders + Decisions"| PG
  ING -->|"Publish market:live"| RED[("Redis<br/>Pub/Sub + Rate Limits")]
  RED -->|"Fanout by Symbol"| WS["Node WebSocket Server<br/>(/ws, JWT Auth + Heartbeat)"]
  API["Node Express REST API<br/>(JWT + Redis Rate Limiter)"] <--> PG
  API <--> RED
  API -->|"Signed HMAC-SHA256<br/>Idempotent clientOrderId"| BEX["Binance Spot Testnet<br/>(testnet.binance.vision)"]
  BT["Backtest Engine<br/>(Shared SmaCrossoverStrategy)"] -->|"Replay Historical Klines"| PG
  API --> BT
```

---

## Key Features

1. **Go Market Worker (`worker/`)**: Connects to Binance public `kline_1m` combined streams (`BTCUSDT`, `ETHUSDT`), responds to WebSocket ping/pong heartbeats, reconnects with bounded exponential backoff + jitter, and publishes persistent raw ticks to RabbitMQ with publisher confirms.
2. **Node Ingestor & Candle Builder (`backend/src/ingestor.js`, `backend/src/market/`)**: Consumes RabbitMQ messages, normalizes Binance kline or tick payloads, deduplicates intra-minute updates in memory, batch-upserts 1-minute candles into PostgreSQL (`UNIQUE (symbol, open_time)`, indexed on `(symbol, open_time DESC)`), and broadcasts live updates over Redis Pub/Sub (`market:live`).
3. **JWT WebSocket Server (`backend/src/ws/server.js`)**: Authenticates WebSocket upgrades with JWT (`Authorization: Bearer <token>` or `?token=`), supports dynamic `subscribe` / `unsubscribe` symbol lists, routes live Redis ticks to matching subscribers, and terminates dead clients via `ping`/`pong` heartbeats.
4. **REST API (`backend/src/routes/`)**: Salted `scrypt` password hashing, JWT auth, per-user atomic Redis Lua rate limiting, strict `zod` input validation, candles queries, paper/testnet order placement & sync, and position tracking.
5. **Binance Spot Testnet Integration (`backend/src/exchange/binanceTestnet.js`)**: Per-user API keys encrypted at rest with **AES-256-GCM** (`ENCRYPTION_KEY`), HMAC-SHA256 signed requests, atomic pre-claimed `clientOrderId` idempotency (`UNIQUE (user_id, client_order_id)`), exponential backoff retries on `5xx`/`429` respecting `Retry-After`, and cooldown protection on `418` IP bans.
6. **Live Strategy Runner (`backend/src/strategy/`)**: Runs `SmaCrossoverStrategy` (SMA crossover + stop-loss + max position size) on live closed 1-minute candles, strictly enforces `paper` orders only, and persists every decision (`BUY`, `SELL`, `STOP_LOSS`, `HOLD`) to PostgreSQL `strategy_decisions`.
7. **Historical Backtester (`backend/src/backtest/engine.js`)**: Replays stored historical PostgreSQL klines through the **exact same `SmaCrossoverStrategy` class** and returns `totalReturn`, `maxDrawdown`, `winRate`, `sharpeRatio`, and closed trades via `POST /backtest` or `GET /backtest`.

---

## Project Structure

- [docker-compose.yml](file:///c:/Users/Kavindra/Desktop/Apt/Tradestream/docker-compose.yml) — Full multi-container stack (`postgres`, `redis`, `rabbitmq`, `go-worker`, `ingestor`, `api`)
- [db/migrations/001_init.sql](file:///c:/Users/Kavindra/Desktop/Apt/Tradestream/db/migrations/001_init.sql) — PostgreSQL schema (`users`, `exchange_keys`, `candles`, `orders`, `positions`, `strategy_decisions`)
- [docs/DECISIONS.md](file:///c:/Users/Kavindra/Desktop/Apt/Tradestream/docs/DECISIONS.md) — Concise 2–3 sentence architecture trade-offs for interviews
- [docs/TradeStream_Project_Guide.docx](file:///c:/Users/Kavindra/Desktop/Apt/Tradestream/docs/TradeStream_Project_Guide.docx) & [docs/TradeStream_Project_Guide.pdf](file:///c:/Users/Kavindra/Desktop/Apt/Tradestream/docs/TradeStream_Project_Guide.pdf) — Full beginner-friendly technical & interview explanation guide
- [worker/](file:///c:/Users/Kavindra/Desktop/Apt/Tradestream/worker) — Go Binance WebSocket -> RabbitMQ producer
- [backend/](file:///c:/Users/Kavindra/Desktop/Apt/Tradestream/backend) — Node.js Express API, WebSocket server, ingestor, strategy runner, backtester, and Jest test suite

---

## Setup & Running

### 1. Environment Variables

Copy `.env.example` to `.env` and fill in strong secrets (`JWT_SECRET`, `ENCRYPTION_KEY` as a 64-character hex string, database and RabbitMQ credentials):

```bash
cp .env.example .env
```

Generate a 32-byte hex `ENCRYPTION_KEY`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Never commit `.env` (already ignored by `.gitignore`).

### 2. Run Everything with Docker Compose

```bash
docker compose up --build -d
```

Check running services and logs:

```bash
docker compose ps
docker compose logs -f api ingestor go-worker
```

Service endpoints once running:
- **REST API**: `http://localhost:3000` (health check: `GET http://localhost:3000/health`)
- **WebSocket Stream**: `ws://localhost:3000/ws?token=<JWT>` (or `Authorization: Bearer <JWT>`)
- **RabbitMQ Management UI**: `http://localhost:15672`
- **PostgreSQL**: `localhost:5432`
- **Redis**: `localhost:6379`

### 3. Local Development (Without Docker for Node)

```bash
cd backend
npm install
npm run migrate
npm start          # starts HTTP + WebSocket server on PORT
npm run ingestor   # starts RabbitMQ consumer + candle builder + live strategy runner
```

---

## API Reference

All endpoints except `/health`, `/auth/register`, and `/auth/login` require `Authorization: Bearer <JWT>`.

| Method & Path | Description | Auth |
| --- | --- | --- |
| `GET /health` | Service liveness check | Public |
| `POST /auth/register` | Register account (`email`, `password` >= 8 chars), returns JWT | Public |
| `POST /auth/login` | Authenticate user, returns JWT | Public |
| `GET /auth/me` | Return authenticated user profile | JWT |
| `PUT /keys` | Store Binance Spot Testnet `apiKey` & `apiSecret` (AES-256-GCM encrypted) | JWT |
| `GET /keys` | Check whether Spot Testnet keys are configured (masked `apiKeyLast4` only) | JWT |
| `GET /candles` | Query stored 1m candles (`?symbol=BTCUSDT&from=...&to=...&limit=200`) | JWT |
| `POST /orders` | Place `paper` or `testnet` order (`symbol`, `side`, `type`, `quantity`, `price?`, `clientOrderId?` / `Idempotency-Key`) | JWT |
| `GET /orders` | List user's orders (`?symbol=&mode=&limit=50`) | JWT |
| `GET /orders/:id` | Get single order (`?sync=true` queries Binance Spot Testnet to reconcile status) | JWT |
| `GET /positions` | Get user's open positions and realized PnL (`?mode=paper\|testnet`) | JWT |
| `POST /backtest` | Replay stored DB klines through `SmaCrossoverStrategy` and return metrics | JWT |
| `GET /backtest` | Same backtest runner via query parameters | JWT |
| `GET /strategy/decisions` | Inspect logged automated paper strategy decisions (`?symbol=&limit=100`) | JWT |
| `WS /ws` | Authenticated live candle stream (`subscribe` / `unsubscribe` / `ping` JSON messages) | JWT |

---

## How to Run Tests

### Node.js Jest Tests & Coverage

```bash
cd backend
npm test
npm run test:coverage
```

### Benchmark Script (In-Memory Mocked DB Pool)

```bash
cd backend
npm run bench
```

### Go Worker Tests

```bash
cd worker
go test -v ./...
```

---

## Measured Test & Benchmark Output

> Every number below comes verbatim from commands executed in this environment (`backend/`).

### 1. Docker Compose Validation

Command:
```powershell
docker compose config --quiet
```
Result: Exit code `0` (`compose config OK`). *(Note: `docker compose up --build` and `go test ./...` could not be executed in this environment because Docker Desktop was stopped and the `go` toolchain is not installed locally.)*

### 2. Jest Suite & Coverage (`npm.cmd run test:coverage` in `backend/`)

Command:
```powershell
Push-Location backend; npm.cmd run test:coverage; Pop-Location
```

Output:
```text
> tradestream-backend@1.0.0 test:coverage
> jest --coverage

PASS tests/candleBuilder.test.js
PASS tests/exchangeClient.test.js
PASS tests/strategy.test.js
PASS tests/wsAuth.test.js
PASS tests/rateLimiter.test.js
PASS tests/backtest.test.js
PASS tests/ordersIdempotency.test.js
PASS tests/auth.test.js
--------------------|---------|----------|---------|---------|---------------------------------------------------------------------------------------
File                | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s                                                                     
--------------------|---------|----------|---------|---------|---------------------------------------------------------------------------------------
All files           |   79.22 |    61.63 |   73.79 |   80.44 |                                                                                       
 src                |   94.44 |    78.26 |   66.66 |   94.44 |                                                                                       
  app.js            |   94.44 |    78.26 |   66.66 |   94.44 | 46,70                                                                                 
 src/backtest       |    86.2 |    62.96 |     100 |   87.85 |                                                                                       
  engine.js         |    86.2 |    62.96 |     100 |   87.85 | 60,63,66,107-110,207-208,211-212,226-229                                              
 src/config         |       0 |        0 |       0 |       0 |                                                                                       
  env.js            |       0 |        0 |       0 |       0 | 1-65                                                                                  
 src/db             |       0 |      100 |       0 |       0 |                                                                                       
  pool.js           |       0 |      100 |       0 |       0 | 1-12                                                                                  
 src/exchange       |   84.42 |     66.1 |   81.81 |   85.47 |                                                                                       
  binanceTestnet.js |   84.42 |     66.1 |   81.81 |   85.47 | 27,105,108,120,150,178,190,206-214,229,244-245,256,260                                
 src/market         |   76.92 |     72.8 |      60 |   78.74 |                                                                                       
  candleBuilder.js  |    73.8 |    64.28 |   54.54 |   74.69 | 31-49,126-127,136,139,148-154,165                                                     
  normalizer.js     |   88.88 |    85.18 |     100 |   88.88 | 6,12,30,41                                                                            
  redisPubSub.js    |      60 |       25 |      50 |      75 | 26-27                                                                                 
 src/middleware     |   91.66 |    68.96 |     100 |   91.48 |                                                                                       
  auth.js           |   90.47 |    63.63 |     100 |      90 | 5,22                                                                                  
  rateLimiter.js    |   92.59 |    72.22 |     100 |   92.59 | 57,62                                                                                 
 src/orders         |   76.42 |    60.95 |   55.55 |   78.33 |                                                                                       
  service.js        |   76.42 |    60.95 |   55.55 |   78.33 | 5-6,18-28,100,105,108,115,184-189,213,221,244-248,307-308,313-329                     
 src/redis          |       0 |        0 |       0 |       0 |                                                                                       
  client.js         |       0 |        0 |       0 |       0 | 1-21                                                                                  
 src/routes         |   88.67 |    62.66 |   89.65 |   89.37 |                                                                                       
  auth.js           |      85 |    64.28 |   71.42 |   89.47 | 42,56,63,85                                                                           
  backtest.js       |   86.36 |     62.5 |   83.33 |   85.71 | 36,65,71                                                                              
  candles.js        |      80 |       50 |     100 |   79.16 | 24-25,28-29,60                                                                        
  keys.js           |   84.61 |       50 |     100 |   84.61 | 41,59-67                                                                              
  orders.js         |    96.55 |    65.85 |     100 |   96.55 | 95,160                                                                                
  positions.js      |      85 |       50 |     100 |   84.21 | 18-19,41                                                                              
  strategy.js       |   95.23 |       50 |     100 |   95.23 | 39                                                                                    
 src/strategy       |   80.16 |    71.07 |   78.57 |   81.73 |                                                                                       
  runner.js         |   70.37 |     67.5 |   57.14 |      74 | 49-57,62,105-113                                                                      
  smaCrossover.js   |   88.05 |    72.83 |     100 |   87.69 | 15,18,21,24,27,65,115,153                                                             
 src/utils          |   68.18 |    55.84 |      65 |   69.81 |                                                                                       
  crypto.js         |   77.19 |       70 |     100 |   77.19 | 13,25,33,38,48,54-58,66,81,85,94                                                      
  logger.js         |      40 |    35.48 |    12.5 |   43.75 | 29,36,53-79                                                                           
  validation.js     |   94.44 |    66.66 |     100 |   94.11 | 28                                                                                    
 src/ws             |   76.72 |    56.96 |   80.95 |   76.82 |                                                                                       
  server.js         |   76.72 |    56.96 |   80.95 |   76.82 | 15,21,26,30,37,87,113-114,131,139-140,144-145,149-150,168,173-196,208-209,213-214,268 
--------------------|---------|----------|---------|---------|---------------------------------------------------------------------------------------

Test Suites: 8 passed, 8 total
Tests:       26 passed, 26 total
Snapshots:   0 total
Time:        2.32 s
Ran all test suites.
```

### 3. In-Process Pipeline & Backtest Benchmark (`npm.cmd run bench` in `backend/`)

Command:
```powershell
Push-Location backend; npm.cmd run bench; Pop-Location
```

Output *(measured with an in-memory mocked DB pool — reflects Node.js CPU/serialization throughput excluding PostgreSQL network & disk I/O)*:
```json
{
  "ingestionBenchmark": {
    "rawTicksProcessed": 10000,
    "deduplicatedUpsertRows": 510,
    "batchQueriesExecuted": 11,
    "elapsedMs": 44.01,
    "ticksPerSec": 227205
  },
  "backtestBenchmark": {
    "candlesReplayed": 10000,
    "totalTrades": 63,
    "elapsedMs": 7.65,
    "candlesPerSec": 1307155
  }
}
```

---

## Known Limitations

1. **Test Scope vs. Live Infra Integration**: All 26 Jest tests use in-memory PostgreSQL, Redis, and HTTP `fetch` mocks so they run deterministically offline without external services; live multi-container integration (`docker compose up`), live Binance WebSocket streaming, and Go worker unit tests (`go test ./...`) were not executed in this local environment because Go is not installed and Docker Desktop was stopped.
2. **Spot Long-Only Accounting**: Both `positions` paper accounting and `SmaCrossoverStrategy` model spot long-only holdings (no short-selling, margin, or futures funding fees).
3. **Market Filter Quantization**: The Binance Spot Testnet client submits user-provided quantities/prices directly; pre-trade `exchangeInfo` filter quantization (`LOT_SIZE` stepSize, `PRICE_FILTER` tickSize, `MIN_NOTIONAL`) is not automatically rounded before submission.
4. **Testnet Key Type**: Exchange signing currently uses **HMAC-SHA256** (`apiKey` + `apiSecret`); **Ed25519** / **RSA** asymmetric Binance API keys are not yet supported.
5. **Backtester Fill Assumptions**: Historical backtesting simulates instant fills at candle `close` without order-book slippage or partial fills, and assumes `candles` in PostgreSQL are gap-free (no automated historical backfill from `GET /api/v3/klines` on gaps).
6. **Single-Symbol Live Strategy Config**: The live strategy runner targets one configured `STRATEGY_SYMBOL` (default `BTCUSDT`) per process rather than dynamically managing per-user multi-symbol live strategy instances.
