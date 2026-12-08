const express = require('express');
const { z } = require('zod');
const { validateQuery, symbolSchema } = require('../utils/validation');

const decisionsQuerySchema = z.object({
  symbol: symbolSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100)
});

function createStrategyRouter({ pool }) {
  const router = express.Router();

  router.get('/decisions', validateQuery(decisionsQuerySchema), async (req, res, next) => {
    const { symbol, limit } = req.validatedQuery;
    try {
      const conditions = [];
      const params = [];
      let idx = 1;

      if (symbol) {
        conditions.push(`symbol = $${idx++}`);
        params.push(symbol);
      }
      params.push(limit);

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const result = await pool.query(
        `SELECT id, strategy_name, symbol, candle_open_time, close_price,
                short_sma, long_sma, signal, reason, position_qty, order_id, created_at
         FROM strategy_decisions
         ${whereClause}
         ORDER BY candle_open_time DESC, id DESC
         LIMIT $${idx}`,
        params
      );

      return res.status(200).json({ decisions: result.rows });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createStrategyRouter
};
