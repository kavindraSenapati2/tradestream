const MAX_CLOSED_TRACKED = 5000;

class CandleBuilder {
  constructor({
    pool,
    batchSize = 50,
    flushIntervalMs = 500,
    onLiveUpdate = null,
    onCandleClosed = null,
    logger = null
  }) {
    this.pool = pool;
    this.batchSize = Math.max(1, batchSize);
    this.flushIntervalMs = Math.max(25, flushIntervalMs);
    this.onLiveUpdate = onLiveUpdate;
    this.onCandleClosed = onCandleClosed;
    this.logger = logger;

    // Active candle state per symbol for raw tick aggregation & minute rollover detection
    this.activeBySymbol = new Map();
    // Deduplicated pending candles awaiting batch PostgreSQL upsert, keyed by `${symbol}:${openTimeMs}`
    this.pendingBatch = new Map();
    // Dedup set of already-emitted closed candle keys
    this.emittedClosedKeys = new Set();

    this.flushTimer = null;
    this.flushInFlight = null;
  }

  start() {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      this.flush().catch((err) => {
        if (this.logger) {
          this.logger.error('scheduled candle flush failed', { error: err });
        }
      });
    }, this.flushIntervalMs);
    if (typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  async stop() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
  }

  async ingest(tick) {
    const key = `${tick.symbol}:${tick.openTimeMs}`;
    const prevActive = this.activeBySymbol.get(tick.symbol);
    let closedFromRollover = null;

    // If raw tick stream moved to a newer minute without explicit isClosed=true, finalize previous active candle
    if (prevActive && prevActive.openTimeMs < tick.openTimeMs && !prevActive.isClosed) {
      closedFromRollover = { ...prevActive, isClosed: true };
      this.activeBySymbol.set(tick.symbol, closedFromRollover);
      this.pendingBatch.set(`${closedFromRollover.symbol}:${closedFromRollover.openTimeMs}`, closedFromRollover);
    }

    const existingPending = this.pendingBatch.get(key);
    const base = existingPending || (prevActive && prevActive.openTimeMs === tick.openTimeMs ? prevActive : null);

    let merged;
    if (!base) {
      merged = { ...tick };
    } else if (tick.sourceKind === 'tick') {
      // Aggregate individual trade ticks within the same 1m bucket
      merged = {
        ...tick,
        open: base.open,
        high: Math.max(base.high, tick.high),
        low: Math.min(base.low, tick.low),
        close: tick.close,
        volume: base.volume + tick.volume,
        quoteVolume: base.quoteVolume + tick.quoteVolume,
        tradeCount: base.tradeCount + tick.tradeCount,
        isClosed: base.isClosed || tick.isClosed
      };
    } else {
      // Binance kline_1m messages carry cumulative candle stats for the minute
      merged = {
        ...tick,
        open: base.open,
        high: Math.max(base.high, tick.high),
        low: Math.min(base.low, tick.low),
        close: tick.close,
        volume: Math.max(base.volume, tick.volume),
        quoteVolume: Math.max(base.quoteVolume, tick.quoteVolume),
        tradeCount: Math.max(base.tradeCount, tick.tradeCount),
        isClosed: base.isClosed || tick.isClosed
      };
    }

    this.activeBySymbol.set(tick.symbol, merged);
    this.pendingBatch.set(key, merged);

    if (this.onLiveUpdate) {
      await this.onLiveUpdate(merged);
    }

    if (closedFromRollover) {
      await this.emitClosedOnce(closedFromRollover);
    }
    if (merged.isClosed) {
      await this.emitClosedOnce(merged);
    }

    if (this.pendingBatch.size >= this.batchSize) {
      await this.flush();
    }

    return merged;
  }

  async emitClosedOnce(candle) {
    const key = `${candle.symbol}:${candle.openTimeMs}`;
    if (this.emittedClosedKeys.has(key)) {
      return;
    }
    this.emittedClosedKeys.add(key);
    if (this.emittedClosedKeys.size > MAX_CLOSED_TRACKED) {
      const oldest = this.emittedClosedKeys.values().next().value;
      this.emittedClosedKeys.delete(oldest);
    }
    if (this.onCandleClosed) {
      await this.onCandleClosed(candle);
    }
  }

  async flush() {
    if (this.flushInFlight) {
      return this.flushInFlight;
    }
    if (this.pendingBatch.size === 0) {
      return 0;
    }

    const batch = Array.from(this.pendingBatch.values());
    this.pendingBatch.clear();

    this.flushInFlight = this.upsertBatch(batch)
      .catch((err) => {
        // Restore unsaved items without overwriting newer ticks that arrived while flushing
        for (const candle of batch) {
          const k = `${candle.symbol}:${candle.openTimeMs}`;
          if (!this.pendingBatch.has(k)) {
            this.pendingBatch.set(k, candle);
          }
        }
        throw err;
      })
      .finally(() => {
        this.flushInFlight = null;
      });

    return this.flushInFlight;
  }

  async upsertBatch(candles) {
    if (!this.pool || candles.length === 0) {
      return 0;
    }

    const values = [];
    const placeholders = [];
    let idx = 1;

    for (const c of candles) {
      placeholders.push(
        `($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`
      );
      values.push(
        c.symbol,
        c.interval,
        c.openTime,
        c.closeTime,
        c.open,
        c.high,
        c.low,
        c.close,
        c.volume,
        c.quoteVolume,
        c.tradeCount,
        c.isClosed
      );
    }

    const sql = `
      INSERT INTO candles (
        symbol, interval, open_time, close_time,
        open, high, low, close,
        volume, quote_volume, trade_count, is_closed
      )
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (symbol, open_time) DO UPDATE SET
        close_time = EXCLUDED.close_time,
        high = GREATEST(candles.high, EXCLUDED.high),
        low = LEAST(candles.low, EXCLUDED.low),
        close = EXCLUDED.close,
        volume = GREATEST(candles.volume, EXCLUDED.volume),
        quote_volume = GREATEST(candles.quote_volume, EXCLUDED.quote_volume),
        trade_count = GREATEST(candles.trade_count, EXCLUDED.trade_count),
        is_closed = candles.is_closed OR EXCLUDED.is_closed,
        updated_at = NOW()
    `;

    await this.pool.query(sql, values);
    return candles.length;
  }
}

module.exports = {
  CandleBuilder
};
