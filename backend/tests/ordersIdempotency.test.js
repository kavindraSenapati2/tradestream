const crypto = require('crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { signToken } = require('../src/middleware/auth');

function createInMemoryTradingPool() {
  const keysByUser = new Map();
  const orders = [];
  const positions = new Map(); // `${userId}:${symbol}:${mode}` -> row
  const candles = [
    {
      symbol: 'BTCUSDT',
      interval: '1m',
      open_time: '2026-01-01T00:00:00.000Z',
      close_time: '2026-01-01T00:00:59.999Z',
      open: 40000,
      high: 40100,
      low: 39950,
      close: 40000,
      volume: 10,
      quote_volume: 400000,
      trade_count: 20,
      is_closed: true
    }
  ];

  let txSnapshot = null;

  async function runQuery(sql, params = []) {
    if (sql === 'BEGIN') {
      txSnapshot = {
        orders: orders.map((o) => ({ ...o })),
        positions: Array.from(positions.entries()).map(([k, v]) => [k, { ...v }])
      };
      return { rowCount: 0, rows: [] };
    }
    if (sql === 'COMMIT') {
      txSnapshot = null;
      return { rowCount: 0, rows: [] };
    }
    if (sql === 'ROLLBACK') {
      if (txSnapshot) {
        orders.splice(0, orders.length, ...txSnapshot.orders);
        positions.clear();
        for (const [k, v] of txSnapshot.positions) {
          positions.set(k, v);
        }
        txSnapshot = null;
      }
      return { rowCount: 0, rows: [] };
    }

    if (sql.includes('INSERT INTO exchange_keys')) {
      const [userId, apiKeyEnc, apiSecretEnc, last4] = params;
      const row = {
        user_id: userId,
        exchange: 'binance_spot_testnet',
        api_key_enc: apiKeyEnc,
        api_secret_enc: apiSecretEnc,
        api_key_last4: last4,
        updated_at: new Date().toISOString()
      };
      keysByUser.set(userId, row);
      return { rowCount: 1, rows: [row] };
    }

    if (sql.includes('FROM exchange_keys')) {
      const [userId] = params;
      const row = keysByUser.get(userId);
      return row ? { rowCount: 1, rows: [row] } : { rowCount: 0, rows: [] };
    }

    if (sql.includes('SELECT close FROM candles')) {
      const [symbol] = params;
      const matching = candles.filter((c) => c.symbol === symbol);
      if (matching.length === 0) return { rowCount: 0, rows: [] };
      const latest = matching[matching.length - 1];
      return { rowCount: 1, rows: [{ close: latest.close }] };
    }

    if (sql.includes('FROM candles')) {
      const [symbol] = params;
      const rows = candles.filter((c) => c.symbol === symbol);
      return { rowCount: rows.length, rows: [...rows].reverse() };
    }

    if (sql.includes('SELECT * FROM orders WHERE user_id = $1 AND client_order_id = $2')) {
      const [userId, clientOrderId] = params;
      const found = orders.find((o) => o.user_id === userId && o.client_order_id === clientOrderId);
      return found ? { rowCount: 1, rows: [found] } : { rowCount: 0, rows: [] };
    }

    if (sql.includes('INSERT INTO orders') && sql.includes("'paper'")) {
      const [userId, clientOrderId, symbol, side, type, quantity, price, executedQty, executedPrice, source] = params;
      const dup = orders.find((o) => o.user_id === userId && o.client_order_id === clientOrderId);
      if (dup) return { rowCount: 0, rows: [] };
      const row = {
        id: crypto.randomUUID(),
        user_id: userId,
        client_order_id: clientOrderId,
        exchange_order_id: null,
        symbol,
        side,
        type,
        mode: 'paper',
        quantity,
        price,
        executed_qty: executedQty,
        executed_price: executedPrice,
        status: 'FILLED',
        source,
        created_at: new Date().toISOString()
      };
      orders.push(row);
      return { rowCount: 1, rows: [row] };
    }

    if (sql.includes('INSERT INTO orders') && sql.includes("'testnet'")) {
      const [userId, clientOrderId, symbol, side, type, quantity, price, source] = params;
      const dup = orders.find((o) => o.user_id === userId && o.client_order_id === clientOrderId);
      if (dup) return { rowCount: 0, rows: [] };
      const row = {
        id: crypto.randomUUID(),
        user_id: userId,
        client_order_id: clientOrderId,
        exchange_order_id: null,
        symbol,
        side,
        type,
        mode: 'testnet',
        quantity,
        price,
        executed_qty: 0,
        executed_price: null,
        status: 'PENDING',
        source,
        created_at: new Date().toISOString()
      };
      orders.push(row);
      return { rowCount: 1, rows: [row] };
    }

    if (sql.includes('SELECT * FROM orders WHERE id = $1 AND user_id = $2')) {
      const [id, userId] = params;
      const found = orders.find((o) => o.id === id && o.user_id === userId);
      return found ? { rowCount: 1, rows: [found] } : { rowCount: 0, rows: [] };
    }

    if (sql.includes('UPDATE orders') && sql.includes('COALESCE(exchange_order_id')) {
      const [exId, status, execQty, execPrice, rawResp, id] = params;
      const row = orders.find((o) => o.id === id);
      if (!row) return { rowCount: 0, rows: [] };
      row.exchange_order_id = row.exchange_order_id || exId;
      row.status = status;
      row.executed_qty = execQty;
      row.executed_price = execPrice;
      row.raw_response = rawResp;
      return { rowCount: 1, rows: [row] };
    }

    if (sql.includes('UPDATE orders')) {
      const id = params[params.length - 1];
      const row = orders.find((o) => o.id === id);
      if (!row) return { rowCount: 0, rows: [] };
      if (sql.includes('exchange_order_id = $1')) {
        row.exchange_order_id = params[0];
        row.status = params[1];
        row.executed_qty = params[2];
        row.executed_price = params[3];
        row.raw_response = params[4];
      } else {
        row.status = params[0];
        row.raw_response = params[1];
      }
      return { rowCount: 1, rows: [row] };
    }

    if (sql.includes('FROM positions') && sql.includes('FOR UPDATE')) {
      const [userId, symbol, mode] = params;
      const pos = positions.get(`${userId}:${symbol}:${mode}`);
      return pos ? { rowCount: 1, rows: [pos] } : { rowCount: 0, rows: [] };
    }

    if (sql.includes('INSERT INTO positions')) {
      const [userId, symbol, mode, quantity, avgEntryPrice, realizedPnl] = params;
      const pos = {
        user_id: userId,
        symbol,
        mode,
        quantity,
        avg_entry_price: avgEntryPrice,
        realized_pnl: realizedPnl,
        updated_at: new Date().toISOString()
      };
      positions.set(`${userId}:${symbol}:${mode}`, pos);
      return { rowCount: 1, rows: [pos] };
    }

    if (sql.includes('FROM positions')) {
      const [userId, mode] = params;
      const rows = Array.from(positions.values()).filter(
        (p) => p.user_id === userId && (!mode || p.mode === mode)
      );
      return { rowCount: rows.length, rows };
    }

    if (sql.includes('FROM orders') && sql.includes('ORDER BY created_at DESC')) {
      const userId = params[0];
      const rows = orders.filter((o) => o.user_id === userId);
      return { rowCount: rows.length, rows };
    }

    throw new Error(`Unexpected SQL: ${sql}`);
  }

  return {
    keysByUser,
    orders,
    positions,
    query: runQuery,
    async connect() {
      return {
        query: runQuery,
        release() {}
      };
    }
  };
}

describe('Encrypted Keys, REST Orders, Positions & Idempotency', () => {
  const config = {
    jwtSecret: 'orders-test-jwt-secret-that-is-sufficiently-long',
    jwtExpiresIn: '1h',
    encryptionKey: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    rateLimitWindowSec: 60,
    rateLimitMaxRequests: 100
  };

  test('encrypts user Binance Spot Testnet keys with AES-256-GCM and guarantees testnet order idempotency', async () => {
    const pool = createInMemoryTradingPool();
    let binancePlaceCalls = 0;
    const mockBinanceClient = {
      async placeOrder({ symbol, side, quantity, clientOrderId }) {
        binancePlaceCalls += 1;
        return {
          orderId: 555000 + binancePlaceCalls,
          clientOrderId,
          symbol,
          side,
          status: 'FILLED',
          executedQty: String(quantity),
          cummulativeQuoteQty: String(quantity * 40000)
        };
      }
    };

    const app = createApp({ config, pool, redis: null, binanceClient: mockBinanceClient });
    const tokenUser1 = signToken({ id: 'user-1', email: 'u1@test.com' }, config.jwtSecret, '1h');
    const tokenUser2 = signToken({ id: 'user-2', email: 'u2@test.com' }, config.jwtSecret, '1h');

    // Store keys for user-1
    const putKeysRes = await request(app)
      .put('/keys')
      .set('Authorization', `Bearer ${tokenUser1}`)
      .send({
        apiKey: 'testnetKeyABCDEF1234',
        apiSecret: 'testnetSecretXYZ987654'
      });
    expect(putKeysRes.status).toBe(200);
    expect(putKeysRes.body.configured).toBe(true);
    expect(putKeysRes.body.apiKeyLast4).toBe('1234');
    expect(JSON.stringify(putKeysRes.body)).not.toContain('testnetSecret');

    // Verify stored ciphertext in DB does not contain plaintext key/secret
    const storedRow = pool.keysByUser.get('user-1');
    expect(storedRow.api_key_enc.startsWith('v1:')).toBe(true);
    expect(storedRow.api_secret_enc).not.toContain('testnetSecret');

    // Place testnet order with clientOrderId
    const orderPayload = {
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      mode: 'testnet',
      quantity: 0.02,
      clientOrderId: 'idem-key-101'
    };

    const first = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${tokenUser1}`)
      .send(orderPayload);
    expect(first.status).toBe(201);
    expect(first.body.idempotent).toBe(false);
    expect(first.body.order.exchange_order_id).toBe('555001');
    expect(binancePlaceCalls).toBe(1);

    // Retry with exact same clientOrderId -> 200 idempotent, Binance NOT called again
    const retry = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${tokenUser1}`)
      .send(orderPayload);
    expect(retry.status).toBe(200);
    expect(retry.body.idempotent).toBe(true);
    expect(retry.body.order.id).toBe(first.body.order.id);
    expect(binancePlaceCalls).toBe(1);

    // Same clientOrderId by a different user on paper mode is allowed independently
    const user2Res = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${tokenUser2}`)
      .set('Idempotency-Key', 'idem-key-101')
      .send({
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'MARKET',
        mode: 'paper',
        quantity: 0.01
      });
    expect(user2Res.status).toBe(201);
    expect(user2Res.body.idempotent).toBe(false);
  });

  test('tracks paper positions, realized PnL, oversell rejection, and GET /candles', async () => {
    const pool = createInMemoryTradingPool();
    const app = createApp({ config, pool, redis: null });
    const token = signToken({ id: 'paper-user', email: 'p@test.com' }, config.jwtSecret, '1h');

    // Buy 0.5 BTC at market (latest candle = 40000)
    const buy = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: 0.5, clientOrderId: 'p-1' });
    expect(buy.status).toBe(201);

    // Sell 0.25 BTC at LIMIT 42000 -> realized PnL = (42000 - 40000) * 0.25 = 500
    const sell = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', price: 42000, quantity: 0.25, clientOrderId: 'p-2' });
    expect(sell.status).toBe(201);

    // Oversell 1.0 BTC -> 400 InsufficientPositionError
    const oversell = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: 1.0, clientOrderId: 'p-3' });
    expect(oversell.status).toBe(400);

    const posRes = await request(app)
      .get('/positions')
      .set('Authorization', `Bearer ${token}`);
    expect(posRes.status).toBe(200);
    expect(posRes.body.positions).toHaveLength(1);
    expect(posRes.body.positions[0]).toMatchObject({
      symbol: 'BTCUSDT',
      mode: 'paper',
      quantity: 0.25,
      avgEntryPrice: 40000,
      realizedPnl: 500
    });

    const candlesRes = await request(app)
      .get('/candles?symbol=BTCUSDT')
      .set('Authorization', `Bearer ${token}`);
    expect(candlesRes.status).toBe(200);
    expect(candlesRes.body.count).toBe(1);

    const listOrdersRes = await request(app)
      .get('/orders?symbol=BTCUSDT&mode=paper')
      .set('Authorization', `Bearer ${token}`);
    expect(listOrdersRes.status).toBe(200);
    expect(listOrdersRes.body.orders).toHaveLength(2);

    const badIdRes = await request(app)
      .get('/orders/not-a-uuid')
      .set('Authorization', `Bearer ${token}`);
    expect(badIdRes.status).toBe(400);

    const missingIdRes = await request(app)
      .get(`/orders/${crypto.randomUUID()}`)
      .set('Authorization', `Bearer ${token}`);
    expect(missingIdRes.status).toBe(404);

    const keysStatus = await request(app)
      .get('/keys')
      .set('Authorization', `Bearer ${token}`);
    expect(keysStatus.status).toBe(200);
    expect(keysStatus.body.configured).toBe(false);
  });

  test('GET /orders/:id?sync=true reconciles testnet order status from Binance', async () => {
    const pool = createInMemoryTradingPool();
    const mockBinanceClient = {
      async placeOrder({ clientOrderId }) {
        return { orderId: 7771, clientOrderId, status: 'NEW', executedQty: '0', cummulativeQuoteQty: '0' };
      },
      async queryOrder({ clientOrderId }) {
        return {
          orderId: 7771,
          clientOrderId,
          status: 'FILLED',
          executedQty: '0.02',
          cummulativeQuoteQty: '820.0'
        };
      }
    };
    const app = createApp({ config, pool, redis: null, binanceClient: mockBinanceClient });
    const token = signToken({ id: 'sync-user', email: 'sync@test.com' }, config.jwtSecret, '1h');

    await request(app)
      .put('/keys')
      .set('Authorization', `Bearer ${token}`)
      .send({ apiKey: 'testkey123456', apiSecret: 'testsecret123456' });

    const created = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'LIMIT',
        price: 41000,
        mode: 'testnet',
        quantity: 0.02,
        clientOrderId: 'sync-order-1'
      });
    expect(created.status).toBe(201);
    expect(created.body.order.status).toBe('NEW');

    const synced = await request(app)
      .get(`/orders/${created.body.order.id}?sync=true`)
      .set('Authorization', `Bearer ${token}`);
    expect(synced.status).toBe(200);
    expect(synced.body.order.status).toBe('FILLED');
    expect(synced.body.order.executed_qty).toBe(0.02);
    expect(synced.body.order.executed_price).toBeCloseTo(41000, 6);
  });
});
