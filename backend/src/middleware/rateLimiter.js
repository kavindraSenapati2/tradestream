// Atomic fixed-window counter: sets TTL only when the key is newly created.
const RATE_LIMIT_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

function createRateLimiter({
  redis,
  windowSec = 60,
  maxRequests = 60,
  keyPrefix = 'ratelimit',
  failOpen = true,
  logger
}) {
  const windowMs = Math.max(1, windowSec) * 1000;

  return async (req, res, next) => {
    if (!redis) {
      return next();
    }

    const identity = req.user && req.user.id ? `user:${req.user.id}` : `ip:${req.ip || 'unknown'}`;
    const key = `${keyPrefix}:${identity}`;

    try {
      const result = await redis.eval(RATE_LIMIT_LUA, 1, key, String(windowMs));
      const count = Number(result[0]);
      const ttlMs = Math.max(0, Number(result[1]));
      const remaining = Math.max(0, maxRequests - count);
      const resetEpochSec = Math.ceil((Date.now() + ttlMs) / 1000);

      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(resetEpochSec));

      if (count > maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil(ttlMs / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          error: 'TooManyRequests',
          message: 'Rate limit exceeded. Please retry later.',
          retryAfterSec
        });
      }

      return next();
    } catch (err) {
      if (logger) {
        logger.warn('rate limiter redis error', { error: err.message });
      }
      if (failOpen) {
        return next();
      }
      return res.status(503).json({
        error: 'ServiceUnavailable',
        message: 'Rate limiter unavailable'
      });
    }
  };
}

module.exports = {
  createRateLimiter,
  RATE_LIMIT_LUA
};
