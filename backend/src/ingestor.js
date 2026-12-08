const amqp = require('amqplib');
const { loadConfig } = require('./config/env');
const { createLogger } = require('./utils/logger');
const { createPool } = require('./db/pool');
const { runMigrations } = require('./db/migrate');
const { createRedisClient } = require('./redis/client');
const { normalizeTick } = require('./market/normalizer');
const { CandleBuilder } = require('./market/candleBuilder');
const { publishLiveUpdate, publishClosedCandle } = require('./market/redisPubSub');

async function startIngestor(options = {}) {
  const config = options.config || loadConfig();
  const logger = options.logger || createLogger(config.logLevel);
  const pool = options.pool || createPool(config.databaseUrl);
  const redis = options.redis || createRedisClient(config.redisUrl, logger);
  const strategyRunner = options.strategyRunner || null;

  await runMigrations(pool);

  const builder = new CandleBuilder({
    pool,
    batchSize: config.candleBatchSize,
    flushIntervalMs: config.candleFlushIntervalMs,
    logger,
    onLiveUpdate: async (candle) => {
      try {
        await publishLiveUpdate(redis, candle);
      } catch (err) {
        logger.warn('failed to publish live update to redis', { error: err.message });
      }
    },
    onCandleClosed: async (candle) => {
      try {
        await publishClosedCandle(redis, candle);
      } catch (err) {
        logger.warn('failed to publish closed candle to redis', { error: err.message });
      }
      if (strategyRunner) {
        await strategyRunner.onClosedCandle(candle);
      }
    }
  });
  builder.start();

  let stopping = false;
  let conn = null;
  let channel = null;

  async function connectAndConsume() {
    while (!stopping) {
      try {
        conn = await amqp.connect(config.rabbitmqUrl);
        channel = await conn.createChannel();
        await channel.assertExchange(config.rabbitmqExchange, 'topic', { durable: true });
        await channel.assertQueue(config.rabbitmqQueue, { durable: true });
        await channel.bindQueue(
          config.rabbitmqQueue,
          config.rabbitmqExchange,
          config.rabbitmqRoutingKey
        );
        await channel.prefetch(100);

        logger.info('ingestor consuming rabbitmq queue', {
          queue: config.rabbitmqQueue,
          exchange: config.rabbitmqExchange
        });

        await channel.consume(config.rabbitmqQueue, async (msg) => {
          if (!msg) return;
          try {
            const normalized = normalizeTick(msg.content);
            await builder.ingest(normalized);
            channel.ack(msg);
          } catch (err) {
            logger.warn('failed to process tick message, dead-lettering/dropping', {
              error: err.message
            });
            channel.nack(msg, false, false);
          }
        });

        await new Promise((resolve) => {
          conn.once('close', resolve);
          conn.once('error', (err) => {
            logger.warn('rabbitmq connection error', { error: err.message });
            resolve();
          });
        });
      } catch (err) {
        if (!stopping) {
          logger.warn('rabbitmq consumer disconnected, reconnecting in 2s', {
            error: err.message
          });
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    }
  }

  const loopPromise = connectAndConsume();

  async function shutdown() {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down ingestor');
    if (channel) await channel.close().catch(() => {});
    if (conn) await conn.close().catch(() => {});
    await builder.stop();
    await redis.quit().catch(() => {});
    await pool.end().catch(() => {});
    await loopPromise.catch(() => {});
  }

  return {
    builder,
    shutdown
  };
}

if (require.main === module) {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const pool = createPool(config.databaseUrl);
  let runner = null;

  // Optional live strategy runner wiring
  if (config.strategy.enabled) {
    try {
      const { createLiveStrategyRunner } = require('./strategy/runner');
      runner = createLiveStrategyRunner({
        pool,
        config: config.strategy,
        logger
      });
    } catch (err) {
      logger.warn('strategy runner unavailable at startup', { error: err.message });
    }
  }

  startIngestor({ config, logger, pool, strategyRunner: runner })
    .then(({ shutdown }) => {
      process.on('SIGINT', () => shutdown().then(() => process.exit(0)));
      process.on('SIGTERM', () => shutdown().then(() => process.exit(0)));
    })
    .catch((err) => {
      logger.error('ingestor failed to start', { error: err });
      process.exit(1);
    });
}

module.exports = {
  startIngestor
};
