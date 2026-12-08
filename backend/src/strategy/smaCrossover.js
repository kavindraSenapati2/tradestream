const STRATEGY_NAME = 'sma_crossover';

function validateStrategyConfig(rawConfig = {}) {
  const shortPeriod = Number.isInteger(rawConfig.shortPeriod)
    ? rawConfig.shortPeriod
    : Number(rawConfig.shortPeriod ?? 5);
  const longPeriod = Number.isInteger(rawConfig.longPeriod)
    ? rawConfig.longPeriod
    : Number(rawConfig.longPeriod ?? 20);
  const stopLossPct = Number(rawConfig.stopLossPct ?? 0.02);
  const maxPositionSize = Number(rawConfig.maxPositionSize ?? 0.05);
  const orderSize = Number(rawConfig.orderSize ?? maxPositionSize);

  if (!Number.isInteger(shortPeriod) || shortPeriod < 2) {
    throw new Error('shortPeriod must be an integer >= 2');
  }
  if (!Number.isInteger(longPeriod) || longPeriod <= shortPeriod) {
    throw new Error('longPeriod must be an integer greater than shortPeriod');
  }
  if (!Number.isFinite(stopLossPct) || stopLossPct <= 0 || stopLossPct >= 1) {
    throw new Error('stopLossPct must be between 0 and 1 (exclusive)');
  }
  if (!Number.isFinite(maxPositionSize) || maxPositionSize <= 0) {
    throw new Error('maxPositionSize must be positive');
  }
  if (!Number.isFinite(orderSize) || orderSize <= 0) {
    throw new Error('orderSize must be positive');
  }

  return {
    shortPeriod,
    longPeriod,
    stopLossPct,
    maxPositionSize,
    orderSize
  };
}

function createStrategyState() {
  return {
    closes: [],
    prevShortSma: null,
    prevLongSma: null,
    positionQty: 0,
    entryPrice: null
  };
}

function computeSma(values, period) {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) {
    sum += values[i];
  }
  return sum / period;
}

/**
 * Pure deterministic strategy step shared by live paper trading and historical backtesting.
 */
function stepStrategy(state, candle, rawConfig) {
  const cfg = validateStrategyConfig(rawConfig);
  const close = Number(candle.close);
  if (!Number.isFinite(close) || close <= 0) {
    throw new Error('Candle close must be a positive finite number');
  }

  const closes = [...state.closes, close].slice(-cfg.longPeriod);
  const shortSma = computeSma(closes, cfg.shortPeriod);
  const longSma = computeSma(closes, cfg.longPeriod);

  let nextPositionQty = state.positionQty;
  let nextEntryPrice = state.entryPrice;
  let decision;

  // 1. Risk control: stop-loss always takes priority over crossover rules
  if (state.positionQty > 1e-12 && state.entryPrice && state.entryPrice > 0) {
    const lossFraction = (state.entryPrice - close) / state.entryPrice;
    if (lossFraction >= cfg.stopLossPct) {
      decision = {
        action: 'SELL',
        signal: 'STOP_LOSS',
        quantity: state.positionQty,
        price: close,
        shortSma,
        longSma,
        reason: `Stop-loss triggered: drawdown ${(lossFraction * 100).toFixed(2)}% >= ${(cfg.stopLossPct * 100).toFixed(2)}%`
      };
      nextPositionQty = 0;
      nextEntryPrice = null;
    }
  }

  // 2. SMA warmup or crossover evaluation
  if (!decision) {
    if (
      shortSma === null ||
      longSma === null ||
      state.prevShortSma === null ||
      state.prevLongSma === null
    ) {
      decision = {
        action: 'HOLD',
        signal: 'HOLD',
        quantity: 0,
        price: close,
        shortSma,
        longSma,
        reason: `Warming up SMA windows (${closes.length}/${cfg.longPeriod})`
      };
    } else if (state.prevShortSma <= state.prevLongSma && shortSma > longSma) {
      const availableRoom = Math.max(0, cfg.maxPositionSize - state.positionQty);
      const buyQty = Math.min(cfg.orderSize, availableRoom);
      if (buyQty <= 1e-12) {
        decision = {
          action: 'HOLD',
          signal: 'HOLD',
          quantity: 0,
          price: close,
          shortSma,
          longSma,
          reason: `Bullish crossover skipped: max position size (${cfg.maxPositionSize}) reached`
        };
      } else {
        const totalCost =
          state.positionQty * (state.entryPrice || 0) + buyQty * close;
        nextPositionQty = state.positionQty + buyQty;
        nextEntryPrice = totalCost / nextPositionQty;
        decision = {
          action: 'BUY',
          signal: 'BUY',
          quantity: buyQty,
          price: close,
          shortSma,
          longSma,
          reason: `Bullish SMA(${cfg.shortPeriod}) crossed above SMA(${cfg.longPeriod})`
        };
      }
    } else if (state.prevShortSma >= state.prevLongSma && shortSma < longSma) {
      if (state.positionQty > 1e-12) {
        decision = {
          action: 'SELL',
          signal: 'SELL',
          quantity: state.positionQty,
          price: close,
          shortSma,
          longSma,
          reason: `Bearish SMA(${cfg.shortPeriod}) crossed below SMA(${cfg.longPeriod})`
        };
        nextPositionQty = 0;
        nextEntryPrice = null;
      } else {
        decision = {
          action: 'HOLD',
          signal: 'HOLD',
          quantity: 0,
          price: close,
          shortSma,
          longSma,
          reason: 'Bearish crossover skipped: no open position'
        };
      }
    } else {
      decision = {
        action: 'HOLD',
        signal: 'HOLD',
        quantity: 0,
        price: close,
        shortSma,
        longSma,
        reason: 'No SMA crossover or stop-loss trigger'
      };
    }
  }

  return {
    nextState: {
      closes,
      prevShortSma: shortSma,
      prevLongSma: longSma,
      positionQty: nextPositionQty,
      entryPrice: nextEntryPrice
    },
    decision: {
      ...decision,
      positionQtyAfter: nextPositionQty,
      entryPriceAfter: nextEntryPrice
    }
  };
}

class SmaCrossoverStrategy {
  constructor(config = {}, initialState = null) {
    this.config = validateStrategyConfig(config);
    this.state = initialState ? { ...initialState } : createStrategyState();
  }

  onCandle(candle) {
    const { nextState, decision } = stepStrategy(this.state, candle, this.config);
    this.state = nextState;
    return decision;
  }

  syncPosition(quantity, entryPrice) {
    this.state = {
      ...this.state,
      positionQty: Number(quantity) || 0,
      entryPrice: Number(quantity) > 0 && Number(entryPrice) > 0 ? Number(entryPrice) : null
    };
  }
}

module.exports = {
  STRATEGY_NAME,
  SmaCrossoverStrategy,
  stepStrategy,
  computeSma,
  createStrategyState,
  validateStrategyConfig
};
