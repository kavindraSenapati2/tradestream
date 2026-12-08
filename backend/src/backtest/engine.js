const { SmaCrossoverStrategy, STRATEGY_NAME } = require('../strategy/smaCrossover');

const MINUTES_PER_YEAR = 525_600;

function computeMaxDrawdown(equityCurve) {
  if (!equityCurve || equityCurve.length === 0) return 0;
  let peak = equityCurve[0];
  let maxDd = 0;

  for (const eq of equityCurve) {
    if (eq > peak) {
      peak = eq;
    }
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}

function computeSharpeRatio(equityCurve, annualizationPeriods = MINUTES_PER_YEAR) {
  if (!equityCurve || equityCurve.length < 3) return 0;

  const returns = [];
  for (let i = 1; i < equityCurve.length; i++) {
    const prev = equityCurve[i - 1];
    if (prev > 0) {
      returns.push((equityCurve[i] - prev) / prev);
    }
  }

  if (returns.length < 2) return 0;

  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const variance =
    returns.reduce((sum, r) => sum + Math.pow(r - mean, 2), 0) / (returns.length - 1);
  const stdDev = Math.sqrt(variance);

  if (stdDev === 0 || !Number.isFinite(stdDev)) {
    return 0;
  }

  return (mean / stdDev) * Math.sqrt(annualizationPeriods);
}

/**
 * Replay historical klines through the EXACT SAME SmaCrossoverStrategy implementation
 * used in live paper trading, returning return, drawdown, win rate, and Sharpe ratio.
 */
function runBacktest({
  candles,
  strategyConfig = {},
  initialCapital = 10_000,
  feeRate = 0,
  annualizationPeriods = MINUTES_PER_YEAR,
  includeDecisions = false
}) {
  if (!Array.isArray(candles)) {
    throw new Error('candles must be an array');
  }
  if (!Number.isFinite(initialCapital) || initialCapital <= 0) {
    throw new Error('initialCapital must be a positive number');
  }
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 0.5) {
    throw new Error('feeRate must be between 0 and 0.5');
  }

  const strategy = new SmaCrossoverStrategy(strategyConfig);

  let cash = initialCapital;
  let positionQty = 0;
  let entryPrice = 0;
  let entryTime = null;
  let entryCostWithFees = 0;

  const equityCurve = [initialCapital];
  const trades = [];
  const decisions = [];

  for (const candle of candles) {
    const close = Number(candle.close);
    const decision = strategy.onCandle(candle);

    if (decision.action === 'BUY' && decision.quantity > 0) {
      const unitCost = close * (1 + feeRate);
      const maxAffordableQty = cash / unitCost;
      const fillQty = Math.min(decision.quantity, maxAffordableQty);

      if (fillQty > 1e-12) {
        const grossCost = fillQty * close;
        const fee = grossCost * feeRate;
        cash -= grossCost + fee;

        const prevQty = positionQty;
        positionQty += fillQty;
        entryPrice =
          prevQty > 0
            ? (prevQty * entryPrice + fillQty * close) / positionQty
            : close;
        entryCostWithFees += grossCost + fee;
        if (!entryTime) {
          entryTime = candle.openTime;
        }
        // Keep strategy state synchronized if cash capped the fill size
        if (Math.abs(fillQty - decision.quantity) > 1e-12) {
          strategy.syncPosition(positionQty, entryPrice);
        }
      } else {
        strategy.syncPosition(positionQty, positionQty > 0 ? entryPrice : null);
      }
    } else if (decision.action === 'SELL' && positionQty > 1e-12) {
      const sellQty = Math.min(decision.quantity, positionQty);
      const grossProceeds = sellQty * close;
      const fee = grossProceeds * feeRate;
      const netProceeds = grossProceeds - fee;
      cash += netProceeds;

      const costBasis = entryCostWithFees * (sellQty / positionQty);
      const pnl = netProceeds - costBasis;
      const returnPct = costBasis > 0 ? pnl / costBasis : 0;

      trades.push({
        symbol: candle.symbol || 'UNKNOWN',
        entryTime,
        exitTime: candle.openTime,
        entryPrice,
        exitPrice: close,
        quantity: sellQty,
        pnl,
        returnPct,
        exitSignal: decision.signal
      });

      positionQty -= sellQty;
      entryCostWithFees -= costBasis;
      if (positionQty <= 1e-12) {
        positionQty = 0;
        entryPrice = 0;
        entryTime = null;
        entryCostWithFees = 0;
      }
    }

    const markToMarketEquity = cash + positionQty * close;
    equityCurve.push(markToMarketEquity);

    if (includeDecisions) {
      decisions.push({
        openTime: candle.openTime,
        close,
        signal: decision.signal,
        quantity: decision.quantity,
        shortSma: decision.shortSma,
        longSma: decision.longSma,
        reason: decision.reason,
        equity: markToMarketEquity
      });
    }
  }

  const finalEquity = equityCurve[equityCurve.length - 1];
  const totalReturn = (finalEquity - initialCapital) / initialCapital;
  const maxDrawdown = computeMaxDrawdown(equityCurve);
  const winningTrades = trades.filter((t) => t.pnl > 0).length;
  const winRate = trades.length > 0 ? winningTrades / trades.length : 0;
  const sharpeRatio = computeSharpeRatio(equityCurve, annualizationPeriods);

  return {
    strategy: STRATEGY_NAME,
    config: strategy.config,
    initialCapital,
    finalEquity,
    totalReturn,
    totalReturnPct: totalReturn * 100,
    maxDrawdown,
    maxDrawdownPct: maxDrawdown * 100,
    winRate,
    winRatePct: winRate * 100,
    sharpeRatio,
    totalCandles: candles.length,
    totalTrades: trades.length,
    winningTrades,
    openPositionQty: positionQty,
    trades,
    ...(includeDecisions ? { decisions } : {})
  };
}

async function runHistoricalBacktestFromDb({
  pool,
  symbol,
  interval = '1m',
  from,
  to,
  limit = 5000,
  strategyConfig = {},
  initialCapital = 10_000,
  feeRate = 0,
  includeDecisions = false
}) {
  const conditions = ['symbol = $1', 'interval = $2'];
  const params = [symbol.toUpperCase(), interval];
  let idx = 3;

  if (from) {
    conditions.push(`open_time >= $${idx++}`);
    params.push(from);
  }
  if (to) {
    conditions.push(`open_time <= $${idx++}`);
    params.push(to);
  }
  params.push(limit);

  const res = await pool.query(
    `SELECT symbol, open_time, close_time, open, high, low, close, volume
     FROM candles
     WHERE ${conditions.join(' AND ')}
     ORDER BY open_time ASC
     LIMIT $${idx}`,
    params
  );

  if (res.rowCount === 0) {
    const err = new Error(`No historical candles found for ${symbol}`);
    err.name = 'NotFoundError';
    err.statusCode = 404;
    throw err;
  }

  const candles = res.rows.map((row) => ({
    symbol: row.symbol,
    openTime: row.open_time,
    closeTime: row.close_time,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume)
  }));

  return runBacktest({
    candles,
    strategyConfig,
    initialCapital,
    feeRate,
    includeDecisions
  });
}

module.exports = {
  runBacktest,
  runHistoricalBacktestFromDb,
  computeMaxDrawdown,
  computeSharpeRatio,
  MINUTES_PER_YEAR
};
