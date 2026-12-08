const express = require('express');
const { z } = require('zod');
const { validateBody, validateQuery, symbolSchema } = require('../utils/validation');
const { placeOrder } = require('../orders/service');
const { CLIENT_ORDER_ID_REGEX } = require('../exchange/binanceTestnet');
const { decryptSecret } = require('../utils/crypto');

const createOrderSchema = z
  .object({
    symbol: symbolSchema,
    side: z.enum(['BUY', 'SELL']),
    type: z.enum(['MARKET', 'LIMIT']),
    mode: z.enum(['paper', 'testnet']).default('paper'),
    quantity: z.coerce.number().positive(),
    price: z.coerce.number().positive().optional(),
    clientOrderId: z
      .string()
      .trim()
      .regex(CLIENT_ORDER_ID_REGEX, 'Invalid clientOrderId format (max 36 chars)')
      .optional()
  })
  .refine((data) => data.type !== 'LIMIT' || data.price !== undefined, {
    message: 'price is required for LIMIT orders',
    path: ['price']
  });

const listOrdersQuerySchema = z.object({
  symbol: symbolSchema.optional(),
  mode: z.enum(['paper', 'testnet']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50)
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createOrdersRouter({ pool, config, binanceClient }) {
  const router = express.Router();

  router.post('/', validateBody(createOrderSchema), async (req, res, next) => {
    try {
      const headerIdempotencyKey = req.headers['idempotency-key'];
      const clientOrderId =
        req.validatedBody.clientOrderId ||
        (typeof headerIdempotencyKey === 'string' && CLIENT_ORDER_ID_REGEX.test(headerIdempotencyKey.trim())
          ? headerIdempotencyKey.trim()
          : undefined);

      const result = await placeOrder({
        pool,
        config,
        binanceClient,
        userId: req.user.id,
        payload: {
          ...req.validatedBody,
          clientOrderId
        },
        source: 'manual'
      });

      const statusCode = result.idempotent ? 200 : 201;
      return res.status(statusCode).json(result);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/', validateQuery(listOrdersQuerySchema), async (req, res, next) => {
    const { symbol, mode, limit } = req.validatedQuery;
    try {
      const conditions = ['user_id = $1'];
      const params = [req.user.id];
      let idx = 2;

      if (symbol) {
        conditions.push(`symbol = $${idx++}`);
        params.push(symbol);
      }
      if (mode) {
        conditions.push(`mode = $${idx++}`);
        params.push(mode);
      }
      params.push(limit);

      const result = await pool.query(
        `SELECT id, client_order_id, exchange_order_id, symbol, side, type, mode,
                quantity, price, executed_qty, executed_price, status, source, created_at, updated_at
         FROM orders
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT $${idx}`,
        params
      );

      return res.status(200).json({ orders: result.rows });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      if (!UUID_REGEX.test(req.params.id)) {
        return res.status(400).json({ error: 'ValidationError', message: 'Invalid order UUID' });
      }
      const orderRes = await pool.query(
        `SELECT * FROM orders WHERE id = $1 AND user_id = $2`,
        [req.params.id, req.user.id]
      );
      if (orderRes.rowCount === 0) {
        return res.status(404).json({ error: 'NotFound', message: 'Order not found' });
      }
      let order = orderRes.rows[0];

      if (req.query.sync === 'true' && order.mode === 'testnet' && binanceClient) {
        const keyRes = await pool.query(
          `SELECT api_key_enc, api_secret_enc FROM exchange_keys WHERE user_id = $1`,
          [req.user.id]
        );
        if (keyRes.rowCount > 0) {
          const apiKey = decryptSecret(keyRes.rows[0].api_key_enc, config.encryptionKey);
          const apiSecret = decryptSecret(keyRes.rows[0].api_secret_enc, config.encryptionKey);
          const remote = await binanceClient.queryOrder({
            apiKey,
            apiSecret,
            symbol: order.symbol,
            orderId: order.exchange_order_id,
            clientOrderId: order.client_order_id
          });
          const remoteExecQty = Number(remote.executedQty ?? order.executed_qty);
          const remoteCummQuote = Number(remote.cummulativeQuoteQty || 0);
          const remoteExecPrice =
            remoteExecQty > 0 && remoteCummQuote > 0
              ? remoteCummQuote / remoteExecQty
              : Number(remote.price || 0) || order.executed_price;

          const updated = await pool.query(
            `UPDATE orders
             SET exchange_order_id = COALESCE(exchange_order_id, $1),
                 status = $2,
                 executed_qty = $3,
                 executed_price = $4,
                 raw_response = $5,
                 updated_at = NOW()
             WHERE id = $6
             RETURNING *`,
            [
              remote.orderId !== undefined ? String(remote.orderId) : null,
              String(remote.status || order.status).toUpperCase(),
              remoteExecQty,
              remoteExecPrice,
              JSON.stringify(remote),
              order.id
            ]
          );
          order = updated.rows[0];
        }
      }

      return res.status(200).json({ order });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createOrdersRouter
};
