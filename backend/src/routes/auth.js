const express = require('express');
const { z } = require('zod');
const { hashPassword, verifyPassword } = require('../utils/crypto');
const { validateBody } = require('../utils/validation');
const { signToken } = require('../middleware/auth');

const authBodySchema = z.object({
  email: z.string().trim().email().max(254).transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(128)
});

function createAuthRouter({ pool, jwtSecret, jwtExpiresIn, authMiddleware, rateLimiter }) {
  const router = express.Router();

  router.post('/register', rateLimiter || ((_r, _s, n) => n()), validateBody(authBodySchema), async (req, res, next) => {
    const { email, password } = req.validatedBody;
    try {
      const passwordHash = await hashPassword(password);
      const result = await pool.query(
        `INSERT INTO users (email, password_hash)
         VALUES ($1, $2)
         RETURNING id, email, created_at`,
        [email, passwordHash]
      );
      const user = result.rows[0];
      const token = signToken(user, jwtSecret, jwtExpiresIn);
      return res.status(201).json({
        user: {
          id: user.id,
          email: user.email,
          createdAt: user.created_at
        },
        token
      });
    } catch (err) {
      if (err && err.code === '23505') {
        return res.status(409).json({
          error: 'Conflict',
          message: 'Email is already registered'
        });
      }
      return next(err);
    }
  });

  router.post('/login', rateLimiter || ((_r, _s, n) => n()), validateBody(authBodySchema), async (req, res, next) => {
    const { email, password } = req.validatedBody;
    try {
      const result = await pool.query(
        `SELECT id, email, password_hash, is_system, created_at
         FROM users
         WHERE email = $1`,
        [email]
      );
      if (result.rowCount === 0) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Invalid email or password'
        });
      }
      const user = result.rows[0];
      if (user.is_system) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Invalid email or password'
        });
      }
      const valid = await verifyPassword(password, user.password_hash);
      if (!valid) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Invalid email or password'
        });
      }
      const token = signToken(user, jwtSecret, jwtExpiresIn);
      return res.status(200).json({
        user: {
          id: user.id,
          email: user.email,
          createdAt: user.created_at
        },
        token
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/me', authMiddleware, (req, res) => {
    return res.status(200).json({ user: req.user });
  });

  return router;
}

module.exports = {
  createAuthRouter,
  authBodySchema
};
