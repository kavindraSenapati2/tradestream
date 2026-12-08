const { performance } = require('perf_hooks');
const { normalizeTick } = require('../src/market/normalizer');
const { CandleBuilder } = require('../src/market/candleBuilder');
const { runBacktest } = require('../src/backtest/engine');

async function main() {
  const N_TICKS = 10_000;
  const startEpoch = Date.UTC(2026, 0, 1, 0, 0, 0);

  // Prepare 10,000 raw Binance combined-stream kline JSON frames across 500 1m candles
  const rawFrames = [];
  for (let i = 0; i < N_TICKS; i++) {
    const minuteIdx = Math.floor(i / 20);
    const openMs = startEpoch + minuteIdx * 60_000;
    const price = 40000 + Math.sin(i / 50) * 500;
    rawFrames.push(
      JSON.stringify({
        stream: 'btcusdt@kline_1m',
        data: {
          e: 'kline',
          E: openMs + (i % 20) * 2000,
          s: 'BTCUSDT',
          k: {
            t: openMs,
            T: openMs + 59_999,
            s: 'BTCUSDT',
            i: '1m',
            o: price.toFixed(2),
            h: (price + 20).toFixed(2),
            l: (price - 20).toFixed(2),
            c: (price + 5).toFixed(2),
            v: ((i % 20) + 1).toFixed(4),
            n: (i % 20) + 1,
            x: i % 20 === 19
          }
        }
      })
    );
  }

  let dbBatches = 0;
  let dbRows = 0;
  const mockPool = {
    async query(_sql, values) {
      dbBatches += 1;
      dbRows += values.length / 12;
      return { rowCount: values.length / 12 };
    }
  };

  const builder = new CandleBuilder({
    pool: mockPool,
    batchSize: 50,
    flushIntervalMs: 60_000
  });

  const t0 = performance.now();
  for (const frame of rawFrames) {
    const tick = normalizeTick(frame);
    await builder.ingest(tick);
  }
  await builder.flush();
  const t1 = performance.now();

  const ingestMs = t1 - t0;
  const ticksPerSec = (N_TICKS / ingestMs) * 1000;

  // Benchmark backtester on 10,000 historical 1m candles
  const histCandles = [];
  for (let i = 0; i < N_TICKS; i++) {
    const openMs = startEpoch + i * 60_000;
    const close = 40000 + Math.sin(i / 25) * 1200;
    histCandles.push({
      symbol: 'BTCUSDT',
      openTime: new Date(openMs).toISOString(),
      closeTime: new Date(openMs + 59_999).toISOString(),
      open: close,
      high: close + 10,
      low: close - 10,
      close,
      volume: 10
    });
  }

  const bt0 = performance.now();
  const btResult = runBacktest({
    candles: histCandles,
    strategyConfig: {
      shortPeriod: 5,
      longPeriod: 20,
      stopLossPct: 0.02,
      maxPositionSize: 0.05
    },
    initialCapital: 10_000
  });
  const bt1 = performance.now();
  const btMs = bt1 - bt0;

  console.log(
    JSON.stringify(
      {
        ingestionBenchmark: {
          rawTicksProcessed: N_TICKS,
          deduplicatedUpsertRows: dbRows,
          batchQueriesExecuted: dbBatches,
          elapsedMs: Number(ingestMs.toFixed(2)),
          ticksPerSec: Math.round(ticksPerSec)
        },
        backtestBenchmark: {
          candlesReplayed: btResult.totalCandles,
          totalTrades: btResult.totalTrades,
          elapsedMs: Number(btMs.toFixed(2)),
          candlesPerSec: Math.round((btResult.totalCandles / btMs) * 1000)
        }
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
