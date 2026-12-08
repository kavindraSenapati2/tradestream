const request = require('supertest');
const { createApp } = require('../src/app');
const { signToken } = require('../src/middleware/auth');
const { SmaCrossoverStrategy } = require('../src/strategy/smaCrossover');
const { createLiveStrategyRunner, SYSTEM_STRATEGY_USER_ID } = require('../src/strategy/runner');

function makeCandles(closes, symbol = 'BTCUSDT') {
  const start = Date.UTC(2026, 0, 1, 0, 0, 0);
  return closes.map((close, idx) => ({
    symbol,
    openTimeMs: start + idx * 60_000,
    openTime: new Date(start + idx * 60_000).toISOString(),
    open: close,
    high: close,
    low: close,
    close,
    volume: 1
  }));
}

describe('SMA Crossover Strategy & Live Paper Runner', () => {
  test('generates BUY on bullish crossover, respects maxPositionSize, triggers STOP_LOSS, and SELL on bearish crossover', () => {
    const strategy = new SmaCrossoverStrategy({
      shortPeriod: 2,
      longPeriod: 4,
      stopLossPct: 0.05,
      maxPositionSize: 0.03,
      orderSize: 0.02
    });

    // Warmup & downtrend so shortSMA < longSMA, then surge for bullish crossover
    const prices = [100, 100, 100, 90, 90, 110];
    const decisions = makeCandles(prices).map((c) => strategy.onCandle(c));

    // Candle 0..3: warmup HOLD (idx 3 has short=95, long=97.5, prev was null -> warmup HOLD)
    expect(decisions[3].signal).toBe('HOLD');
    // Candle 4: short=(90+90)/2=90, long=(100+100+90+90)/4=95 -> still short < long (HOLD)
    expect(decisions[4].signal).toBe('HOLD');
    // Candle 5: short=(90+110)/2=100, long=(100+90+90+110)/4=97.5 -> bullish crossover BUY!
    expect(decisions[5]).toMatchObject({
      action: 'BUY',
      signal: 'BUY',
      quantity: 0.02,
      positionQtyAfter: 0.02
    });

    // Price drops by 6% from entry (110 -> 103.4) -> stop-loss triggers (> 5%)
    const slDecision = strategy.onCandle(makeCandles([103.4])[0]);
    expect(slDecision).toMatchObject({
      action: 'SELL',
      signal: 'STOP_LOSS',
      quantity: 0.02,
      positionQtyAfter: 0
    });

    // Bearish crossover test: price rallies then crosses below long SMA (without hitting 5% stop-loss)
    const bearishStrat = new SmaCrossoverStrategy({
      shortPeriod: 2,
      longPeriod: 4,
      stopLossPct: 0.25,
      maxPositionSize: 0.03,
      orderSize: 0.02
    });
    // [100, 100, 90, 90, 110] -> BUY @ 110, then [110, 102, 101] -> short=(102+101)/2=101.5 < long=(110+110+102+101)/4=105.75
    const bearSeries = makeCandles([100, 100, 90, 90, 110, 110, 102, 101]).map((c) => bearishStrat.onCandle(c));
    expect(bearSeries[4].signal).toBe('BUY');
    expect(bearSeries[7]).toMatchObject({
      action: 'SELL',
      signal: 'SELL',
      quantity: 0.02,
      positionQtyAfter: 0.00
    });

    // Verify maxPositionSize cap if another BUY occurs with partial position
    const capped = new SmaCrossoverStrategy({
      shortPeriod: 2,
      longPeriod: 4,
      stopLossPct: 0.2,
      maxPositionSize: 0.03,
      orderSize: 0.02
    });
    capped.syncPosition(0.025, 100);
    const cappedDecisions = makeCandles([100, 100, 90, 90, 110]).map((c) => capped.onCandle(c));
    const buyDecision = cappedDecisions[4];
    expect(buyDecision.action).toBe('BUY');
    expect(buyDecision.quantity).toBeCloseTo(0.005, 8);
    expect(buyDecision.positionQtyAfter).toBeCloseTo(0.03, 8);
  });

  test('live runner enforces paper-only mode and logs every decision to logger & PostgreSQL', async () => {
    expect(() =>
      createLiveStrategyRunner({
        pool: null,
        config: { executionMode: 'testnet', symbol: 'BTCUSDT' }
      })
    ).toThrow(/paper orders only/i);

    const logged = [];
    const logger = {
      info: (msg, meta) => logged.push({ level: 'info', msg, meta }),
      error: (msg, meta) => logged.push({ level: 'error', msg, meta })
    };

    const insertedDecisions = [];
    const mockPool = {
      async query(sql, params) {
        if (sql.includes('FROM candles')) return { rowCount: 0, rows: [] };
        if (sql.includes('FROM positions')) return { rowCount: 0, rows: [] };
        if (sql.includes('INSERT INTO strategy_decisions')) {
          insertedDecisions.push(params);
          return { rowCount: 1 };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      }
    };

    const executedOrders = [];
    const runner = createLiveStrategyRunner({
      pool: mockPool,
      logger,
      config: {
        symbol: 'BTCUSDT',
        shortPeriod: 2,
        longPeriod: 3,
        stopLossPct: 0.05,
        maxPositionSize: 0.02,
        orderSize: 0.02
      },
      orderExecutor: async (arg) => {
        executedOrders.push(arg);
        return { idempotent: false, order: { id: 'order-uuid-1' } };
      }
    });

    // Candle prices: 100, 90 (short<long), 88 (short=89,long=92.66), 110 (short=99,long=96 -> BUY)
    const candles = makeCandles([100, 90, 88, 110]);
    for (const c of candles) {
      await runner.onClosedCandle(c);
    }

    // Other symbol ignored
    const ignored = await runner.onClosedCandle(makeCandles([2000], 'ETHUSDT')[0]);
    expect(ignored).toBeNull();

    // Every BTCUSDT candle logged (4 decisions: 3 HOLD + 1 BUY)
    expect(insertedDecisions).toHaveLength(4);
    expect(logged.filter((l) => l.msg === 'strategy decision')).toHaveLength(4);

    // Order strictly paper for system strategy user
    expect(executedOrders).toHaveLength(1);
    expect(executedOrders[0].userId).toBe(SYSTEM_STRATEGY_USER_ID);
    expect(executedOrders[0].payload.mode).toBe('paper');
    expect(executedOrders[0].payload.side).toBe('BUY');
  });

  test('GET /strategy/decisions returns logged strategy decisions', async () => {
    const config = {
      jwtSecret: 'strategy-decisions-jwt-secret-long-enough',
      jwtExpiresIn: '1h',
      encryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      rateLimitWindowSec: 60,
      rateLimitMaxRequests: 100
    };
    const mockPool = {
      async query(sql) {
        if (sql.includes('FROM strategy_decisions')) {
          return {
            rowCount: 1,
            rows: [
              {
                id: 1,
                strategy_name: 'sma_crossover',
                symbol: 'BTCUSDT',
                candle_open_time: '2026-01-01T00:05:00.000Z',
                close_price: '41000',
                short_sma: '40800',
                long_sma: '40500',
                signal: 'BUY',
                reason: 'Bullish SMA(5) crossed above SMA(20)',
                position_qty: '0.01',
                order_id: null
              }
            ]
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      }
    };
    const app = createApp({ config, pool: mockPool, redis: null });
    const token = signToken({ id: 'u1', email: 'u1@test.com' }, config.jwtSecret, '1h');

    const res = await request(app)
      .get('/strategy/decisions?symbol=BTCUSDT&limit=10')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.decisions).toHaveLength(1);
    expect(res.body.decisions[0].signal).toBe('BUY');
  });
});
