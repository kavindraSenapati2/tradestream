const crypto = require('crypto');
const { decryptSecret } = require('../utils/crypto');

function generateClientOrderId(prefix = 'ts') {
  const token = crypto.randomUUID().replace(/-/g, '').slice(0, 28);
  return `${prefix}-${token}`;
}

function makeHttpError(statusCode, name, message) {
  const err = new Error(message);
  err.name = name;
  err.statusCode = statusCode;
  return err;
}

function computeAvgFillPrice(binanceResp, fallbackPrice) {
  if (binanceResp && Array.isArray(binanceResp.fills) && binanceResp.fills.length > 0) {
    let totalQty = 0;
    let totalQuote = 0;
    for (const fill of binanceResp.fills) {
      const q = Number(fill.qty || 0);
      const p = Number(fill.price || 0);
      if (q > 0 && p > 0) {
        totalQty += q;
        totalQuote += q * p;
      }
    }
    if (totalQty > 0) return totalQuote / totalQty;
  }
  const cummQuote = Number(binanceResp && binanceResp.cummulativeQuoteQty);
  const execQty = Number(binanceResp && binanceResp.executedQty);
  if (execQty > 0 && cummQuote > 0) {
    return cummQuote / execQty;
  }
  const orderPrice = Number(binanceResp && binanceResp.price);
  if (orderPrice > 0) return orderPrice;
  return fallbackPrice || null;
}

async function applyPositionDelta(client, { userId, symbol, mode, side, qty, price }) {
  if (!qty || qty <= 0 || !price || price <= 0) return null;

  const existingRes = await client.query(
    `SELECT quantity, avg_entry_price, realized_pnl
     FROM positions
     WHERE user_id = $1 AND symbol = $2 AND mode = $3
     FOR UPDATE`,
    [userId, symbol, mode]
  );

  let currentQty = 0;
  let avgEntry = 0;
  let realizedPnl = 0;
  if (existingRes.rowCount > 0) {
    currentQty = Number(existingRes.rows[0].quantity);
    avgEntry = Number(existingRes.rows[0].avg_entry_price);
    realizedPnl = Number(existingRes.rows[0].realized_pnl);
  }

  let nextQty = currentQty;
  let nextAvgEntry = avgEntry;
  let nextRealizedPnl = realizedPnl;

  if (side === 'BUY') {
    const totalCost = currentQty * avgEntry + qty * price;
    nextQty = currentQty + qty;
    nextAvgEntry = nextQty > 0 ? totalCost / nextQty : 0;
  } else if (side === 'SELL') {
    if (mode === 'paper' && currentQty + 1e-12 < qty) {
      throw makeHttpError(
        400,
        'InsufficientPositionError',
        `Cannot sell ${qty} ${symbol}: available paper position is ${currentQty}`
      );
    }
    const closedQty = Math.min(currentQty, qty);
    nextRealizedPnl = realizedPnl + (price - avgEntry) * closedQty;
    nextQty = Math.max(0, currentQty - qty);
    nextAvgEntry = nextQty > 0 ? avgEntry : 0;
  }

  const upsertRes = await client.query(
    `INSERT INTO positions (user_id, symbol, mode, quantity, avg_entry_price, realized_pnl, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (user_id, symbol, mode) DO UPDATE SET
       quantity = EXCLUDED.quantity,
       avg_entry_price = EXCLUDED.avg_entry_price,
       realized_pnl = EXCLUDED.realized_pnl,
       updated_at = NOW()
     RETURNING *`,
    [userId, symbol, mode, nextQty, nextAvgEntry, nextRealizedPnl]
  );

  return upsertRes.rows[0];
}

async function resolvePaperPrice(client, { symbol, type, price, referencePrice }) {
  if (type === 'LIMIT') {
    if (!price || price <= 0) {
      throw makeHttpError(400, 'ValidationError', 'LIMIT order requires a positive price');
    }
    return price;
  }
  if (referencePrice && referencePrice > 0) {
    return referencePrice;
  }
  if (price && price > 0) {
    return price;
  }
  const latest = await client.query(
    `SELECT close FROM candles WHERE symbol = $1 ORDER BY open_time DESC LIMIT 1`,
    [symbol]
  );
  if (latest.rowCount === 0) {
    throw makeHttpError(
      400,
      'MarketDataUnavailableError',
      `No market candle available for ${symbol}; provide price or ingest klines first`
    );
  }
  return Number(latest.rows[0].close);
}

async function placeOrder({
  pool,
  config,
  binanceClient,
  userId,
  payload,
  source = 'manual'
}) {
  const symbol = payload.symbol.toUpperCase();
  const side = payload.side.toUpperCase();
  const type = payload.type.toUpperCase();
  const mode = (payload.mode || 'paper').toLowerCase();
  const quantity = Number(payload.quantity);
  const price = payload.price !== undefined && payload.price !== null ? Number(payload.price) : null;
  const clientOrderId = payload.clientOrderId || generateClientOrderId();

  // Fast idempotency check before allocating a transaction
  const existingCheck = await pool.query(
    `SELECT * FROM orders WHERE user_id = $1 AND client_order_id = $2`,
    [userId, clientOrderId]
  );
  if (existingCheck.rowCount > 0) {
    return { idempotent: true, order: existingCheck.rows[0] };
  }

  if (mode === 'paper') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const fillPrice = await resolvePaperPrice(client, {
        symbol,
        type,
        price,
        referencePrice: payload.referencePrice
      });

      const insertRes = await client.query(
        `INSERT INTO orders (
          user_id, client_order_id, symbol, side, type, mode,
          quantity, price, executed_qty, executed_price, status, source
        )
        VALUES ($1, $2, $3, $4, $5, 'paper', $6, $7, $8, $9, 'FILLED', $10)
        ON CONFLICT (user_id, client_order_id) DO NOTHING
        RETURNING *`,
        [
          userId,
          clientOrderId,
          symbol,
          side,
          type,
          quantity,
          price || fillPrice,
          quantity,
          fillPrice,
          source
        ]
      );

      if (insertRes.rowCount === 0) {
        await client.query('ROLLBACK');
        const existing = await pool.query(
          `SELECT * FROM orders WHERE user_id = $1 AND client_order_id = $2`,
          [userId, clientOrderId]
        );
        return { idempotent: true, order: existing.rows[0] };
      }

      await applyPositionDelta(client, {
        userId,
        symbol,
        mode: 'paper',
        side,
        qty: quantity,
        price: fillPrice
      });

      await client.query('COMMIT');
      return { idempotent: false, order: insertRes.rows[0] };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Testnet execution mode
  if (!binanceClient) {
    throw makeHttpError(500, 'ConfigurationError', 'Binance Testnet client not configured');
  }

  const keyRes = await pool.query(
    `SELECT api_key_enc, api_secret_enc FROM exchange_keys WHERE user_id = $1`,
    [userId]
  );
  if (keyRes.rowCount === 0) {
    throw makeHttpError(
      400,
      'MissingExchangeKeysError',
      'Configure Binance Spot Testnet API keys via PUT /keys before placing testnet orders'
    );
  }

  const apiKey = decryptSecret(keyRes.rows[0].api_key_enc, config.encryptionKey);
  const apiSecret = decryptSecret(keyRes.rows[0].api_secret_enc, config.encryptionKey);

  // Atomically claim client_order_id BEFORE calling Binance to prevent concurrent double-submits
  const reserveRes = await pool.query(
    `INSERT INTO orders (
      user_id, client_order_id, symbol, side, type, mode,
      quantity, price, executed_qty, status, source
    )
    VALUES ($1, $2, $3, $4, $5, 'testnet', $6, $7, 0, 'PENDING', $8)
    ON CONFLICT (user_id, client_order_id) DO NOTHING
    RETURNING *`,
    [userId, clientOrderId, symbol, side, type, quantity, price, source]
  );

  if (reserveRes.rowCount === 0) {
    const existing = await pool.query(
      `SELECT * FROM orders WHERE user_id = $1 AND client_order_id = $2`,
      [userId, clientOrderId]
    );
    return { idempotent: true, order: existing.rows[0] };
  }

  const reservedOrder = reserveRes.rows[0];

  try {
    const binanceResp = await binanceClient.placeOrder({
      apiKey,
      apiSecret,
      symbol,
      side,
      type,
      quantity,
      price,
      clientOrderId
    });

    const executedQty = Number(binanceResp.executedQty || 0);
    const executedPrice = computeAvgFillPrice(binanceResp, price);
    const status = String(binanceResp.status || 'NEW').toUpperCase();
    const exchangeOrderId = binanceResp.orderId !== undefined ? String(binanceResp.orderId) : null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updatedRes = await client.query(
        `UPDATE orders
         SET exchange_order_id = $1,
             status = $2,
             executed_qty = $3,
             executed_price = $4,
             raw_response = $5,
             updated_at = NOW()
         WHERE id = $6
         RETURNING *`,
        [
          exchangeOrderId,
          status,
          executedQty,
          executedPrice,
          JSON.stringify(binanceResp),
          reservedOrder.id
        ]
      );

      if (executedQty > 0 && executedPrice > 0) {
        await applyPositionDelta(client, {
          userId,
          symbol,
          mode: 'testnet',
          side,
          qty: executedQty,
          price: executedPrice
        });
      }

      await client.query('COMMIT');
      return { idempotent: false, order: updatedRes.rows[0] };
    } catch (dbErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw dbErr;
    } finally {
      client.release();
    }
  } catch (exchangeErr) {
    await pool.query(
      `UPDATE orders
       SET status = $1,
           raw_response = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [
        exchangeErr.status === 400 ? 'REJECTED' : 'FAILED',
        JSON.stringify({
          error: exchangeErr.message,
          code: exchangeErr.code || null,
          body: exchangeErr.body || null
        }),
        reservedOrder.id
      ]
    ).catch(() => {});
    throw exchangeErr;
  }
}

module.exports = {
  placeOrder,
  applyPositionDelta,
  generateClientOrderId
};
