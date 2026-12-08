const path = require('path');
const dotenv = require('dotenv');

const rootEnvPath = path.resolve(__dirname, '../../../.env');
dotenv.config({ path: rootEnvPath });

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function floatEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function boolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw.toLowerCase() === 'true' || raw === '1';
}

function loadConfig() {
  return {
    nodeEnv: process.env.NODE_ENV || 'development',
    port: intEnv('PORT', 3000),
    logLevel: process.env.LOG_LEVEL || 'info',
    databaseUrl:
      process.env.DATABASE_URL ||
      'postgres://tradestream:tradestream_local_dev_pw@localhost:5432/tradestream',
    redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
    rabbitmqUrl:
      process.env.RABBITMQ_URL ||
      'amqp://tradestream:tradestream_local_rabbit_pw@localhost:5672',
    rabbitmqExchange: process.env.RABBITMQ_EXCHANGE || 'market.ticks',
    rabbitmqQueue: process.env.RABBITMQ_QUEUE || 'kline.1m.ticks',
    rabbitmqRoutingKey: process.env.RABBITMQ_ROUTING_KEY || 'kline.1m',
    jwtSecret: process.env.JWT_SECRET || '',
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
    encryptionKey: process.env.ENCRYPTION_KEY || '',
    rateLimitWindowSec: intEnv('RATE_LIMIT_WINDOW_SEC', 60),
    rateLimitMaxRequests: intEnv('RATE_LIMIT_MAX_REQUESTS', 60),
    binanceTestnetRestUrl:
      process.env.BINANCE_TESTNET_REST_URL || 'https://testnet.binance.vision',
    candleBatchSize: intEnv('CANDLE_BATCH_SIZE', 50),
    candleFlushIntervalMs: intEnv('CANDLE_FLUSH_INTERVAL_MS', 500),
    wsHeartbeatIntervalMs: intEnv('WS_HEARTBEAT_INTERVAL_MS', 15000),
    wsClientTimeoutMs: intEnv('WS_CLIENT_TIMEOUT_MS', 35000),
    strategy: {
      enabled: boolEnv('STRATEGY_ENABLED', true),
      symbol: (process.env.STRATEGY_SYMBOL || 'BTCUSDT').toUpperCase(),
      shortPeriod: intEnv('STRATEGY_SHORT_PERIOD', 5),
      longPeriod: intEnv('STRATEGY_LONG_PERIOD', 20),
      stopLossPct: floatEnv('STRATEGY_STOP_LOSS_PCT', 0.02),
      maxPositionSize: floatEnv('STRATEGY_MAX_POSITION_SIZE', 0.05),
      orderSize: floatEnv('STRATEGY_ORDER_SIZE', 0.01)
    }
  };
}

module.exports = {
  loadConfig,
  intEnv,
  floatEnv,
  boolEnv
};
