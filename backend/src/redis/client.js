const Redis = require('ioredis');

function createRedisClient(redisUrl, logger) {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    retryStrategy(times) {
      return Math.min(times * 200, 3000);
    }
  });

  client.on('error', (err) => {
    if (logger) {
      logger.warn('redis client error', { error: err.message });
    }
  });

  return client;
}

module.exports = {
  createRedisClient
};
