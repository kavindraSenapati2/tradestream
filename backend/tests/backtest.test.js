const request = require('supertest');
const { createApp } = require('../src/app');
const { signToken } = require('../src/middleware/auth');
const {
  runBacktest,
  computeMaxDrawdown,
  computeSharpeRatio
} = require('../src/backtest/engine');

function buildSeries(closes, symbol = 'BTCUSDT') {
  const start = Date.UTC(2026, 0, 1, 0, 0, 0);
  return closes.map((close, idx) => ({
    symbol,
    openTime: new Date(start + idx * 60_000).toISOString(),
    closeTime: new Date(start + idx * 60_000 + 59_999).toISOString(),
    open: close,
    high: close,
    low: close,
    close,
    volume: 10
  }));
}

describe('Backtester Engine & Performance Metrics', () => {
  test('computes max drawdown and Sharpe ratio accurately on deterministic curves', () => {
    // Peak 120 -> trough 90 => drawdown = (120 - 90)/120 = 0.25 (25%)
    expect(computeMaxDrawdown([100, 120, 90, 110, 95])).toBeCloseTo(0.25, 8);
    expect(computeMaxDrawdown([100, 105, 110])).toBe(0);

    // Constant equity => zero variance => Sharpe = 0
    expect(computeSharpeRatio([1000, 1000, 1000, 1000])).toBe(0);

    // Deterministic positive Sharpe: returns [0.1, 0.2, 0.1]
    // Equity: 100 -> 110 (+10%) -> 132 (+20%) -> 145.2 (+10%)
    // mean = 0.4/3, sample variance = (( -0.03333)^2 + (0.06667)^2 + (-0.03333)^2)/2 = 0.00666667/2 = 0.00333333
    // std = sqrt(1/300), sharpe(annual=1) = (2/15) / sqrt(1/300) = 2 * sqrt(300) / 15
    const eq = [100, 110, 132, 145.2];
    const expectedSharpe = (0.4 / 3 / Math.sqrt(1 / 300)) * Math.sqrt(1);
    expect(computeSharpeRatio(eq, 1)).toBeCloseTo(expectedSharpe, 8);
  });

  test('replays stored klines through SmaCrossoverStrategy and returns return, maxDrawdown, winRate, sharpeRatio', () => {
    // Winning trade followed by losing stop-loss trade => winRate = 0.5
    // shortPeriod=2, longPeriod=4, stopLossPct=0.05, maxPositionSize=10
    const closes = [
      100, 100, 100, 90, 90, // warmup + downtrend
      110,                   // BUY 10 @ 110 (short=100, long=97.5)
      130,                   // rally (equity rises to 10000 + 10*20 = 10200)
      100,                   // sharp drop: (110-100)/110 = 9.09% >= 5% -> STOP_LOSS SELL 10 @ 100 (pnl = -100)
      100, 100, 90, 90,      // reset downtrend
      110,                   // BUY 10 @ 110
      130,                   // gain
      140,                   // gain
      105,                   // SELL @ 105 or stop loss; wait: drop to 106 (3.6% loss) -> short=(140+106)/2=123 > long=(130+140+106+110)/4=121.5
      106,                   // stays above
      115, 115, 115
    ];

    // Let's craft an explicit 1 win + 1 loss sequence with short=2, long=3:
    // Trade 1 (WIN): [100, 90, 88] -> [110] BUY@110 -> [130] -> [120] (short=125, long=120) -> [115] (short=117.5, long=121.67) BEARISH SELL@115 (+50 profit!)
    // Trade 2 (LOSS via STOP_LOSS): [115, 110, 108] -> [120] BUY@120 -> [110] (loss=8.33% >= 5%) STOP_LOSS SELL@110 (-100 loss!)
    const craftedCloses = [
      100, 90, 88,
      110, // BUY 10 @ 110
      130,
      120,
      115, // SELL 10 @ 115 => +50
      110, 108,
      120, // BUY 10 @ 120
      110  // STOP_LOSS 10 @ 110 => -100
    ];

    const res = runBacktest({
      candles: buildSeries(craftedCloses),
      strategyConfig: {
        shortPeriod: 2,
        longPeriod: 3,
        stopLossPct: 0.05,
        maxPositionSize: 10,
        orderSize: 10
      },
      initialCapital: 10_000,
      annualizationPeriods: 1,
      includeDecisions: true
    });

    expect(res.totalCandles).toBe(craftedCloses.length);
    expect(res.totalTrades).toBe(2);
    expect(res.winningTrades).toBe(1);
    expect(res.winRate).toBeCloseTo(0.5, 8);
    expect(res.finalEquity).toBeCloseTo(9950, 8);
    expect(res.totalReturn).toBeCloseTo(-0.005, 8);
    expect(res.maxDrawdown).toBeGreaterThan(0);
    expect(Number.isFinite(res.sharpeRatio)).toBe(true);
    expect(res.trades[0].exitSignal).toBe('SELL');
    expect(res.trades[1].exitSignal).toBe('STOP_LOSS');
    expect(res.decisions).toHaveLength(craftedCloses.length);
  });

  test('POST /backtest queries historical DB klines and returns metrics over REST', async () => {
    const rows = buildSeries([100, 90, 88, 110, 130, 120, 115, 110, 108, 120, 110]).map((c) => ({
      symbol: c.symbol,
      open_time: c.openTime,
      close_time: c.closeTime,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume
    }));

    const mockPool = {
      async query(sql) {
        if (sql.includes('FROM candles')) {
          return { rowCount: rows.length, rows };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      }
    };

    const config = {
      jwtSecret: 'backtest-jwt-secret-long-enough-123456',
      jwtExpiresIn: '1h',
      encryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      rateLimitWindowSec: 60,
      rateLimitMaxRequests: 100
    };
    const app = createApp({ config, pool: mockPool, redis: null });
    const token = signToken({ id: 'bt-user', email: 'bt@test.com' }, config.jwtSecret, '1h');

    const res = await request(app)
      .post('/backtest')
      .set('Authorization', `Bearer ${token}`)
      .send({
        symbol: 'BTCUSDT',
        shortPeriod: 2,
        longPeriod: 3,
        stopLossPct: 0.05,
        maxPositionSize: 10,
        initialCapital: 10000
      });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('totalReturn');
    expect(res.body).toHaveProperty('maxDrawdown');
    expect(res.body).toHaveProperty('winRate');
    expect(res.body).toHaveProperty('sharpeRatio');
    expect(res.body.totalTrades).toBe(2);
    expect(res.body.winRate).toBeCloseTo(0.5, 8);
  });
});
