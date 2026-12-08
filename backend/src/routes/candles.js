const express = require('express');
const { z } = require('zod');
const { validateQuery, symbolSchema } = require('../utils/validation');

const candlesQuerySchema = z.object({
  symbol: symbolSchema,
  interval: z.enum(['1m']).default('1m'),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200)
});

function createCandlesRouter({ pool }) {
  const router = express.Router();

  router.get('/', validateQuery(candlesQuerySchema), async (req, res, next) => {
    const { symbol, interval, from, to, limit } = req.validatedQuery;
    try {
      const conditions = ['symbol = $1', 'interval = $2'];
      const params = [symbol, interval];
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
      const result = await pool.query(
        `SELECT symbol, interval, open_time, close_time, open, high, low, close, volume, quote_volume, trade_count, is_closed
         FROM candles
         WHERE ${conditions.join(' AND ')}
         ORDER BY open_time DESC
         LIMIT $${idx}`,
        params
      );

      // Return chronological ascending order for charts/consumers
      const candles = result.rows.reverse().map((row) => ({
        symbol: row.symbol,
        interval: row.interval,
        openTime: row.open_time,
        closeTime: row.close_time,
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volume: Number(row.volume),
        quoteVolume: Number(row.quote_volume),
        tradeCount: Number(row.trade_count),
        isClosed: Boolean(row.is_closed)
      }));

      return res.status(200).json({ symbol, interval, count: candles.length, candles });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createCandlesRouter
};
