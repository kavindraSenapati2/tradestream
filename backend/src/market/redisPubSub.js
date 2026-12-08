const LIVE_CHANNEL = 'market:live';
const CLOSED_CHANNEL = 'candles:closed';

async function publishLiveUpdate(redis, candle) {
  if (!redis) return;
  const payload = JSON.stringify({
    type: 'candle',
    symbol: candle.symbol,
    interval: candle.interval,
    openTime: candle.openTime,
    closeTime: candle.closeTime,
    open: candle.open,
    high: candle.high,
    low: candle.low,
    close: candle.close,
    volume: candle.volume,
    quoteVolume: candle.quoteVolume,
    tradeCount: candle.tradeCount,
    isClosed: candle.isClosed,
    eventTimeMs: candle.eventTimeMs
  });
  await redis.publish(LIVE_CHANNEL, payload);
}

async function publishClosedCandle(redis, candle) {
  if (!redis) return;
  await redis.publish(CLOSED_CHANNEL, JSON.stringify(candle));
}

module.exports = {
  LIVE_CHANNEL,
  CLOSED_CHANNEL,
  publishLiveUpdate,
  publishClosedCandle
};
