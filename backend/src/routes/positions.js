const express = require('express');
const { z } = require('zod');
const { validateQuery } = require('../utils/validation');

const positionsQuerySchema = z.object({
  mode: z.enum(['paper', 'testnet']).optional()
});

function createPositionsRouter({ pool }) {
  const router = express.Router();

  router.get('/', validateQuery(positionsQuerySchema), async (req, res, next) => {
    const { mode } = req.validatedQuery;
    try {
      const conditions = ['user_id = $1'];
      const params = [req.user.id];
      if (mode) {
        conditions.push('mode = $2');
        params.push(mode);
      }

      const result = await pool.query(
        `SELECT symbol, mode, quantity, avg_entry_price, realized_pnl, updated_at
         FROM positions
         WHERE ${conditions.join(' AND ')}
         ORDER BY symbol ASC, mode ASC`,
        params
      );

      const positions = result.rows.map((row) => ({
        symbol: row.symbol,
        mode: row.mode,
        quantity: Number(row.quantity),
        avgEntryPrice: Number(row.avg_entry_price),
        realizedPnl: Number(row.realized_pnl),
        updatedAt: row.updated_at
      }));

      return res.status(200).json({ positions });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createPositionsRouter
};
