const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { createAuthMiddleware } = require('./middleware/auth');
const { createRateLimiter } = require('./middleware/rateLimiter');
const { createAuthRouter } = require('./routes/auth');

function createApp(deps) {
  const {
    config,
    pool,
    redis,
    logger,
    binanceClient,
    extraRouters = {}
  } = deps;

  const app = express();
  app.use(helmet());
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  const authMiddleware = createAuthMiddleware({ jwtSecret: config.jwtSecret });
  const userRateLimiter = createRateLimiter({
    redis,
    windowSec: config.rateLimitWindowSec,
    maxRequests: config.rateLimitMaxRequests,
    keyPrefix: 'ratelimit',
    logger
  });
  const authRateLimiter = createRateLimiter({
    redis,
    windowSec: config.rateLimitWindowSec,
    maxRequests: config.rateLimitMaxRequests,
    keyPrefix: 'ratelimit:auth',
    logger
  });

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'tradestream-api' });
  });

  app.use(
    '/auth',
    createAuthRouter({
      pool,
      jwtSecret: config.jwtSecret,
      jwtExpiresIn: config.jwtExpiresIn,
      authMiddleware,
      rateLimiter: authRateLimiter
    })
  );

  // Mount feature routers when registered
  if (extraRouters.candles) {
    app.use('/candles', authMiddleware, userRateLimiter, extraRouters.candles({ pool, config, logger }));
  }
  if (extraRouters.keys) {
    app.use('/keys', authMiddleware, userRateLimiter, extraRouters.keys({ pool, config, logger }));
  }
  if (extraRouters.orders) {
    app.use('/orders', authMiddleware, userRateLimiter, extraRouters.orders({ pool, config, logger, binanceClient }));
  }
  if (extraRouters.positions) {
    app.use('/positions', authMiddleware, userRateLimiter, extraRouters.positions({ pool, config, logger }));
  }
  if (extraRouters.backtest) {
    app.use('/backtest', authMiddleware, userRateLimiter, extraRouters.backtest({ pool, config, logger }));
  }
  if (extraRouters.strategy) {
    app.use('/strategy', authMiddleware, userRateLimiter, extraRouters.strategy({ pool, config, logger }));
  }

  app.use((err, _req, res, _next) => {
    if (logger) {
      logger.error('unhandled request error', { error: err });
    }
    const status = err.statusCode || 500;
    res.status(status).json({
      error: status >= 500 ? 'InternalServerError' : err.name || 'RequestError',
      message: status >= 500 ? 'Internal server error' : err.message
    });
  });

  return app;
}

module.exports = {
  createApp
};
