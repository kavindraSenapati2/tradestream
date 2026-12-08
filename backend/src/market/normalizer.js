const ONE_MINUTE_MS = 60_000;

function toFiniteNumber(val, fieldName, { allowZero = false } = {}) {
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric field: ${fieldName}`);
  }
  if (!allowZero && num <= 0) {
    throw new Error(`Field must be positive: ${fieldName}`);
  }
  if (allowZero && num < 0) {
    throw new Error(`Field must be non-negative: ${fieldName}`);
  }
  return num;
}

/**
 * Normalize a raw Binance WebSocket kline message (combined or raw stream)
 * or a generic market tick into a canonical 1-minute candle update.
 */
function normalizeTick(rawPayload) {
  let msg = rawPayload;
  if (Buffer.isBuffer(msg)) {
    msg = JSON.parse(msg.toString('utf8'));
  } else if (typeof msg === 'string') {
    msg = JSON.parse(msg);
  }

  if (!msg || typeof msg !== 'object') {
    throw new Error('Tick payload must be an object');
  }

  // Unwrap Binance combined stream envelope: { stream, data }
  const payload = msg.data && typeof msg.data === 'object' ? msg.data : msg;

  // Binance kline event format
  if (payload.e === 'kline' && payload.k && typeof payload.k === 'object') {
    const k = payload.k;
    const symbol = String(k.s || payload.s || '').trim().toUpperCase();
    if (!symbol) {
      throw new Error('Missing symbol on kline event');
    }

    const openTimeMs = Math.trunc(toFiniteNumber(k.t, 'k.t', { allowZero: true }));
    const closeTimeMs = k.T !== undefined
      ? Math.trunc(toFiniteNumber(k.T, 'k.T', { allowZero: true }))
      : openTimeMs + ONE_MINUTE_MS - 1;
    const eventTimeMs = payload.E !== undefined
      ? Math.trunc(toFiniteNumber(payload.E, 'E', { allowZero: true }))
      : closeTimeMs;

    return {
      symbol,
      interval: String(k.i || '1m'),
      openTimeMs,
      closeTimeMs,
      openTime: new Date(openTimeMs).toISOString(),
      closeTime: new Date(closeTimeMs).toISOString(),
      open: toFiniteNumber(k.o, 'k.o'),
      high: toFiniteNumber(k.h, 'k.h'),
      low: toFiniteNumber(k.l, 'k.l'),
      close: toFiniteNumber(k.c, 'k.c'),
      volume: toFiniteNumber(k.v, 'k.v', { allowZero: true }),
      quoteVolume: k.q !== undefined ? toFiniteNumber(k.q, 'k.q', { allowZero: true }) : 0,
      tradeCount: k.n !== undefined ? Math.trunc(toFiniteNumber(k.n, 'k.n', { allowZero: true })) : 0,
      isClosed: Boolean(k.x),
      eventTimeMs,
      sourceKind: 'kline'
    };
  }

  // Generic tick fallback: { symbol, price, volume, timestamp }
  if (payload.symbol && payload.price !== undefined) {
    const symbol = String(payload.symbol).trim().toUpperCase();
    const eventTimeMs = payload.timestamp !== undefined
      ? Math.trunc(toFiniteNumber(payload.timestamp, 'timestamp', { allowZero: true }))
      : Date.now();
    const openTimeMs = Math.floor(eventTimeMs / ONE_MINUTE_MS) * ONE_MINUTE_MS;
    const closeTimeMs = openTimeMs + ONE_MINUTE_MS - 1;
    const price = toFiniteNumber(payload.price, 'price');
    const volume = payload.volume !== undefined
      ? toFiniteNumber(payload.volume, 'volume', { allowZero: true })
      : 0;

    return {
      symbol,
      interval: '1m',
      openTimeMs,
      closeTimeMs,
      openTime: new Date(openTimeMs).toISOString(),
      closeTime: new Date(closeTimeMs).toISOString(),
      open: price,
      high: price,
      low: price,
      close: price,
      volume,
      quoteVolume: price * volume,
      tradeCount: 1,
      isClosed: Boolean(payload.isClosed),
      eventTimeMs,
      sourceKind: 'tick'
    };
  }

  throw new Error('Unsupported market tick payload format');
}

module.exports = {
  normalizeTick,
  ONE_MINUTE_MS
};
