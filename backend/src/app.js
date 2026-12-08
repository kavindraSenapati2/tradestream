const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { createAuthMiddleware } = require('./middleware/auth');
const { createRateLimiter } = require('./middleware/rateLimiter');
const { createAuthRouter } = require('./routes/auth');
const { createCandlesRouter } = require('./routes/candles');
const { createKeysRouter } = require('./routes/keys');
const { createOrdersRouter } = require('./routes/orders');
const { createPositionsRouter } = require('./routes/positions');
const { createBacktestRouter } = require('./routes/backtest');
const { createStrategyRouter } = require('./routes/strategy');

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

  // Core REST endpoints
  app.use('/candles', authMiddleware, userRateLimiter, (extraRouters.candles || createCandlesRouter)({ pool, config, logger }));
  app.use('/keys', authMiddleware, userRateLimiter, (extraRouters.keys || createKeysRouter)({ pool, config, logger }));
  app.use('/orders', authMiddleware, userRateLimiter, (extraRouters.orders || createOrdersRouter)({ pool, config, logger, binanceClient }));
  app.use('/positions', authMiddleware, userRateLimiter, (extraRouters.positions || createPositionsRouter)({ pool, config, logger }));
  app.use('/backtest', authMiddleware, userRateLimiter, (extraRouters.backtest || createBacktestRouter)({ pool, config, logger }));
  app.use('/strategy', authMiddleware, userRateLimiter, (extraRouters.strategy || createStrategyRouter)({ pool, config, logger }));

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
