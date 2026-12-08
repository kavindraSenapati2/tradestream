const express = require('express');
const { z } = require('zod');
const { encryptSecret } = require('../utils/crypto');
const { validateBody } = require('../utils/validation');

const putKeysSchema = z.object({
  apiKey: z.string().trim().min(10).max(256),
  apiSecret: z.string().trim().min(10).max(512)
});

function createKeysRouter({ pool, config }) {
  const router = express.Router();

  router.put('/', validateBody(putKeysSchema), async (req, res, next) => {
    const { apiKey, apiSecret } = req.validatedBody;
    try {
      const apiKeyEnc = encryptSecret(apiKey, config.encryptionKey);
      const apiSecretEnc = encryptSecret(apiSecret, config.encryptionKey);
      const last4 = apiKey.slice(-4);

      const result = await pool.query(
        `INSERT INTO exchange_keys (user_id, exchange, api_key_enc, api_secret_enc, api_key_last4, updated_at)
         VALUES ($1, 'binance_spot_testnet', $2, $3, $4, NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           api_key_enc = EXCLUDED.api_key_enc,
           api_secret_enc = EXCLUDED.api_secret_enc,
           api_key_last4 = EXCLUDED.api_key_last4,
           updated_at = NOW()
         RETURNING exchange, api_key_last4, updated_at`,
        [req.user.id, apiKeyEnc, apiSecretEnc, last4]
      );

      const row = result.rows[0];
      return res.status(200).json({
        configured: true,
        exchange: row.exchange,
        apiKeyLast4: row.api_key_last4,
        updatedAt: row.updated_at
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/', async (req, res, next) => {
    try {
      const result = await pool.query(
        `SELECT exchange, api_key_last4, updated_at
         FROM exchange_keys
         WHERE user_id = $1`,
        [req.user.id]
      );
      if (result.rowCount === 0) {
        return res.status(200).json({
          configured: false,
          exchange: 'binance_spot_testnet'
        });
      }
      const row = result.rows[0];
      return res.status(200).json({
        configured: true,
        exchange: row.exchange,
        apiKeyLast4: row.api_key_last4,
        updatedAt: row.updated_at
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = {
  createKeysRouter
};
