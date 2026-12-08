const { SmaCrossoverStrategy, STRATEGY_NAME } = require('./smaCrossover');
const { placeOrder } = require('../orders/service');

const SYSTEM_STRATEGY_USER_ID = '00000000-0000-0000-0000-000000000001';

function buildStrategyClientOrderId(symbol, openTimeMs, signal) {
  const tag = signal.toLowerCase().replace(/[^a-z0-9]/g, '');
  const sym = symbol.toLowerCase().slice(0, 10);
  const raw = `st-${sym}-${openTimeMs}-${tag}`;
  return raw.slice(0, 36);
}

function createLiveStrategyRunner({
  pool,
  config,
  logger,
  orderExecutor = placeOrder,
  userId = SYSTEM_STRATEGY_USER_ID
}) {
  if (config.executionMode && config.executionMode !== 'paper') {
    throw new Error('Strategy runner enforces paper orders only');
  }

  const targetSymbol = (config.symbol || 'BTCUSDT').toUpperCase();
  const strategy = new SmaCrossoverStrategy(config);
  let hydrated = false;

  async function ensureHydrated() {
    if (hydrated || !pool) return;
    hydrated = true;

    const [candlesRes, posRes] = await Promise.all([
      pool.query(
        `SELECT close FROM candles
         WHERE symbol = $1 AND interval = '1m' AND is_closed = TRUE
         ORDER BY open_time DESC
         LIMIT $2`,
        [targetSymbol, strategy.config.longPeriod]
      ),
      pool.query(
        `SELECT quantity, avg_entry_price
         FROM positions
         WHERE user_id = $1 AND symbol = $2 AND mode = 'paper'`,
        [userId, targetSymbol]
      )
    ]);

    if (candlesRes.rowCount > 0) {
      const closes = candlesRes.rows.map((r) => Number(r.close)).reverse();
      strategy.state.closes = closes;
      if (closes.length >= strategy.config.shortPeriod) {
        const sSlice = closes.slice(-strategy.config.shortPeriod);
        strategy.state.prevShortSma = sSlice.reduce((a, b) => a + b, 0) / sSlice.length;
      }
      if (closes.length >= strategy.config.longPeriod) {
        const lSlice = closes.slice(-strategy.config.longPeriod);
        strategy.state.prevLongSma = lSlice.reduce((a, b) => a + b, 0) / lSlice.length;
      }
    }

    if (posRes.rowCount > 0) {
      strategy.syncPosition(
        posRes.rows[0].quantity,
        posRes.rows[0].avg_entry_price
      );
    }
  }

  async function onClosedCandle(candle) {
    if (!candle || String(candle.symbol).toUpperCase() !== targetSymbol) {
      return null;
    }

    await ensureHydrated();

    const prevQty = strategy.state.positionQty;
    const prevEntry = strategy.state.entryPrice;
    const decision = strategy.onCandle(candle);
    let orderId = null;

    if (decision.action === 'BUY' || decision.action === 'SELL') {
      const openTimeMs = candle.openTimeMs ?? new Date(candle.openTime).getTime();
      const clientOrderId = buildStrategyClientOrderId(targetSymbol, openTimeMs, decision.signal);

      try {
        const res = await orderExecutor({
          pool,
          config: {},
          binanceClient: null,
          userId,
          source: 'strategy',
          payload: {
            symbol: targetSymbol,
            side: decision.action,
            type: 'MARKET',
            mode: 'paper', // Hard invariant: strategy runner NEVER executes live/testnet orders
            quantity: decision.quantity,
            referencePrice: decision.price,
            clientOrderId
          }
        });
        orderId = res && res.order ? res.order.id : null;
      } catch (err) {
        // Revert optimistic position state if paper order failed (e.g. DB error)
        strategy.syncPosition(prevQty, prevEntry);
        if (logger) {
          logger.error('strategy paper order failed', {
            symbol: targetSymbol,
            signal: decision.signal,
            error: err
          });
        }
        throw err;
      }
    }

    if (logger) {
      logger.info('strategy decision', {
        strategy: STRATEGY_NAME,
        symbol: targetSymbol,
        openTime: candle.openTime,
        close: decision.price,
        shortSma: decision.shortSma,
        longSma: decision.longSma,
        signal: decision.signal,
        quantity: decision.quantity,
        positionQty: decision.positionQtyAfter,
        orderId,
        reason: decision.reason
      });
    }

    if (pool) {
      await pool.query(
        `INSERT INTO strategy_decisions (
          strategy_name, symbol, candle_open_time, close_price,
          short_sma, long_sma, signal, reason, position_qty, order_id
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          STRATEGY_NAME,
          targetSymbol,
          candle.openTime,
          decision.price,
          decision.shortSma,
          decision.longSma,
          decision.signal,
          decision.reason,
          decision.positionQtyAfter,
          orderId
        ]
      );
    }

    return {
      ...decision,
      orderId
    };
  }

  return {
    strategy,
    onClosedCandle
  };
}

module.exports = {
  createLiveStrategyRunner,
  SYSTEM_STRATEGY_USER_ID,
  buildStrategyClientOrderId
};
