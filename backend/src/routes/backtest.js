const express = require('express');
const { z } = require('zod');
const { formatZodError, symbolSchema } = require('../utils/validation');
const { runHistoricalBacktestFromDb } = require('../backtest/engine');

const backtestParamsSchema = z
  .object({
    symbol: symbolSchema,
    interval: z.enum(['1m']).default('1m'),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.coerce.number().int().min(10).max(20000).default(5000),
    shortPeriod: z.coerce.number().int().min(2).max(200).default(5),
    longPeriod: z.coerce.number().int().min(3).max(500).default(20),
    stopLossPct: z.coerce.number().gt(0).lt(1).default(0.02),
    maxPositionSize: z.coerce.number().positive().default(0.05),
    orderSize: z.coerce.number().positive().optional(),
    initialCapital: z.coerce.number().positive().default(10000),
    feeRate: z.coerce.number().min(0).lt(0.5).default(0),
    includeDecisions: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .optional()
      .transform((v) => v === true || v === 'true')
  })
  .refine((d) => d.longPeriod > d.shortPeriod, {
    message: 'longPeriod must be greater than shortPeriod',
    path: ['longPeriod']
  });

function createBacktestRouter({ pool, config }) {
  const router = express.Router();

  async function handleBacktest(rawInput, res, next) {
    const parsed = backtestParamsSchema.safeParse(rawInput);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'ValidationError',
        details: formatZodError(parsed.error)
      });
    }

    const params = parsed.data;
    try {
      const result = await runHistoricalBacktestFromDb({
        pool,
        symbol: params.symbol,
        interval: params.interval,
        from: params.from,
        to: params.to,
        limit: params.limit,
        initialCapital: params.initialCapital,
        feeRate: params.feeRate,
        includeDecisions: params.includeDecisions,
        strategyConfig: {
          shortPeriod: params.shortPeriod,
          longPeriod: params.longPeriod,
          stopLossPct: params.stopLossPct,
          maxPositionSize: params.maxPositionSize,
          orderSize: params.orderSize ?? params.maxPositionSize
        }
      });

      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  }

  router.post('/', (req, res, next) => handleBacktest(req.body, res, next));
  router.get('/', (req, res, next) =>
    handleBacktest(
      {
        symbol: config?.strategy?.symbol || 'BTCUSDT',
        ...req.query
      },
      res,
      next
    )
  );

  return router;
}

module.exports = {
  createBacktestRouter
};
