const { normalizeTick } = require('../src/market/normalizer');
const { CandleBuilder } = require('../src/market/candleBuilder');
const { publishLiveUpdate, LIVE_CHANNEL } = require('../src/market/redisPubSub');

describe('Tick Normalizer and 1-Minute CandleBuilder', () => {
  test('normalizes Binance combined stream kline_1m and raw kline events', () => {
    const combinedRaw = JSON.stringify({
      stream: 'btcusdt@kline_1m',
      data: {
        e: 'kline',
        E: 1700000055000,
        s: 'BTCUSDT',
        k: {
          t: 1700000040000,
          T: 1700000099999,
          s: 'BTCUSDT',
          i: '1m',
          o: '37000.50',
          h: '37100.00',
          l: '36950.25',
          c: '37080.00',
          v: '12.345',
          q: '457000.10',
          n: 42,
          x: false
        }
      }
    });

    const normalized = normalizeTick(Buffer.from(combinedRaw));
    expect(normalized).toMatchObject({
      symbol: 'BTCUSDT',
      interval: '1m',
      openTimeMs: 1700000040000,
      closeTimeMs: 1700000099999,
      open: 37000.5,
      high: 37100,
      low: 36950.25,
      close: 37080,
      volume: 12.345,
      tradeCount: 42,
      isClosed: false
    });
  });

  test('rejects malformed or non-positive market payloads', () => {
    expect(() => normalizeTick('{"result":null,"id":1}')).toThrow();
    expect(() =>
      normalizeTick({
        e: 'kline',
        k: { t: 1700000040000, s: 'BTCUSDT', o: '-1', h: '10', l: '5', c: '8', v: '1' }
      })
    ).toThrow();
  });

  test('deduplicates intra-minute updates before batch PostgreSQL upsert and emits closed once', async () => {
    const queries = [];
    const mockPool = {
      async query(sql, values) {
        queries.push({ sql, values });
        return { rowCount: values.length / 12 };
      }
    };

    const liveUpdates = [];
    const closedCandles = [];

    const builder = new CandleBuilder({
      pool: mockPool,
      batchSize: 2,
      flushIntervalMs: 5000,
      onLiveUpdate: (c) => liveUpdates.push(c),
      onCandleClosed: (c) => closedCandles.push(c)
    });

    // Two updates for same BTCUSDT minute -> coalesced to 1 pending row
    await builder.ingest(
      normalizeTick({
        e: 'kline',
        E: 1700000050000,
        s: 'BTCUSDT',
        k: {
          t: 1700000040000,
          T: 1700000099999,
          s: 'BTCUSDT',
          i: '1m',
          o: '37000',
          h: '37020',
          l: '36990',
          c: '37010',
          v: '5',
          x: false
        }
      })
    );
    await builder.ingest(
      normalizeTick({
        e: 'kline',
        E: 1700000099999,
        s: 'BTCUSDT',
        k: {
          t: 1700000040000,
          T: 1700000099999,
          s: 'BTCUSDT',
          i: '1m',
          o: '37000',
          h: '37050',
          l: '36980',
          c: '37040',
          v: '9',
          x: true
        }
      })
    );

    // Duplicate closed event for same minute should NOT re-fire onCandleClosed
    await builder.ingest(
      normalizeTick({
        e: 'kline',
        E: 1700000099999,
        s: 'BTCUSDT',
        k: {
          t: 1700000040000,
          T: 1700000099999,
          s: 'BTCUSDT',
          i: '1m',
          o: '37000',
          h: '37050',
          l: '36980',
          c: '37040',
          v: '9',
          x: true
        }
      })
    );

    expect(closedCandles).toHaveLength(1);
    expect(liveUpdates).toHaveLength(3);
    // Still only 1 unique (symbol, openTime) in batch -> not flushed until batchSize=2
    expect(queries).toHaveLength(0);

    // Adding ETHUSDT brings unique batch count to 2 -> auto-flushes both in 1 SQL query
    await builder.ingest(
      normalizeTick({
        e: 'kline',
        E: 1700000050000,
        s: 'ETHUSDT',
        k: {
          t: 1700000040000,
          T: 1700000099999,
          s: 'ETHUSDT',
          i: '1m',
          o: '2000',
          h: '2010',
          l: '1995',
          c: '2005',
          v: '100',
          x: false
        }
      })
    );

    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('ON CONFLICT (symbol, open_time) DO UPDATE');
    expect(queries[0].values).toHaveLength(24); // 2 rows * 12 cols
  });

  test('aggregates raw trade ticks across minute rollovers and publishes to Redis', async () => {
    const published = [];
    const fakeRedis = {
      async publish(channel, payload) {
        published.push({ channel, payload: JSON.parse(payload) });
      }
    };
    const closed = [];
    const builder = new CandleBuilder({
      pool: null,
      batchSize: 50,
      onLiveUpdate: (c) => publishLiveUpdate(fakeRedis, c),
      onCandleClosed: (c) => closed.push(c)
    });

    await builder.ingest(normalizeTick({ symbol: 'btcusdt', price: 100, volume: 2, timestamp: 1700000040000 }));
    await builder.ingest(normalizeTick({ symbol: 'btcusdt', price: 105, volume: 3, timestamp: 1700000055000 }));
    // Next minute rollover closes previous candle automatically
    await builder.ingest(normalizeTick({ symbol: 'btcusdt', price: 103, volume: 1, timestamp: 1700000105000 }));

    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({
      symbol: 'BTCUSDT',
      open: 100,
      high: 105,
      low: 100,
      close: 105,
      volume: 5,
      isClosed: true
    });
    expect(published.every((p) => p.channel === LIVE_CHANNEL)).toBe(true);
    expect(published).toHaveLength(3);
  });
});
