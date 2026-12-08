const http = require('http');
const { loadConfig } = require('./config/env');
const { createLogger } = require('./utils/logger');
const { createPool } = require('./db/pool');
const { runMigrations } = require('./db/migrate');
const { createRedisClient } = require('./redis/client');
const { BinanceTestnetClient } = require('./exchange/binanceTestnet');
const { createApp } = require('./app');
const { attachWebSocketServer } = require('./ws/server');

async function startServer(options = {}) {
  const config = options.config || loadConfig();
  if (!config.jwtSecret) {
    throw new Error('JWT_SECRET environment variable must be set');
  }
  if (!config.encryptionKey) {
    throw new Error('ENCRYPTION_KEY environment variable must be set');
  }

  const logger = options.logger || createLogger(config.logLevel);
  const pool = options.pool || createPool(config.databaseUrl);
  const redis = options.redis || createRedisClient(config.redisUrl, logger);
  const redisSub = options.redisSub || redis.duplicate();
  const binanceClient =
    options.binanceClient ||
    new BinanceTestnetClient({
      baseUrl: config.binanceTestnetRestUrl,
      logger
    });

  await runMigrations(pool);

  const app = createApp({
    config,
    pool,
    redis,
    logger,
    binanceClient
  });

  const httpServer = http.createServer(app);
  const wsServer = attachWebSocketServer({
    httpServer,
    jwtSecret: config.jwtSecret,
    redisSubscriber: redisSub,
    heartbeatIntervalMs: config.wsHeartbeatIntervalMs,
    logger
  });

  await new Promise((resolve) => httpServer.listen(config.port, resolve));
  logger.info('tradestream API and WebSocket server listening', { port: config.port });

  async function shutdown() {
    logger.info('shutting down API and WebSocket server');
    await wsServer.close().catch(() => {});
    await new Promise((resolve) => httpServer.close(resolve));
    await redisSub.quit().catch(() => {});
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
  }

  return {
    app,
    httpServer,
    wsServer,
    shutdown
  };
}

if (require.main === module) {
  startServer()
    .then(({ shutdown }) => {
      process.on('SIGINT', () => shutdown().then(() => process.exit(0)));
      process.on('SIGTERM', () => shutdown().then(() => process.exit(0)));
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}

module.exports = {
  startServer
};
