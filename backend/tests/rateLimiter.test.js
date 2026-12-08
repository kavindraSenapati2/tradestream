const express = require('express');
const request = require('supertest');
const { createRateLimiter } = require('../src/middleware/rateLimiter');

function createFakeRedis() {
  const store = new Map();
  let nowMs = 1_700_000_000_000;

  return {
    advanceTime(ms) {
      nowMs += ms;
    },
    async eval(_script, _numKeys, key, windowMsStr) {
      const windowMs = Number(windowMsStr);
      let entry = store.get(key);
      if (!entry || nowMs >= entry.expiresAt) {
        entry = { count: 0, expiresAt: nowMs + windowMs };
      }
      entry.count += 1;
      store.set(key, entry);
      return [entry.count, entry.expiresAt - nowMs];
    }
  };
}

describe('Redis Per-User Rate Limiter', () => {
  test('enforces per-user request limit, emits headers, isolates users, and resets after window', async () => {
    const fakeRedis = createFakeRedis();
    const app = express();

    app.use((req, _res, next) => {
      const userId = req.headers['x-test-user'];
      if (userId) req.user = { id: userId };
      next();
    });

    app.use(
      createRateLimiter({
        redis: fakeRedis,
        windowSec: 60,
        maxRequests: 3
      })
    );

    app.get('/ping', (_req, res) => res.json({ ok: true }));

    // User A makes 3 allowed requests
    for (let i = 1; i <= 3; i++) {
      const res = await request(app).get('/ping').set('x-test-user', 'user-a');
      expect(res.status).toBe(200);
      expect(res.headers['x-ratelimit-limit']).toBe('3');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(3 - i));
    }

    // User A's 4th request is blocked with 429
    const blocked = await request(app).get('/ping').set('x-test-user', 'user-a');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.body.error).toBe('TooManyRequests');

    // User B still has full independent quota
    const userB = await request(app).get('/ping').set('x-test-user', 'user-b');
    expect(userB.status).toBe(200);
    expect(userB.headers['x-ratelimit-remaining']).toBe('2');

    // After window expires, User A can send requests again
    fakeRedis.advanceTime(61_000);
    const resetRes = await request(app).get('/ping').set('x-test-user', 'user-a');
    expect(resetRes.status).toBe(200);
    expect(resetRes.headers['x-ratelimit-remaining']).toBe('2');
  });

  test('fails open when Redis is temporarily unavailable and failOpen=true', async () => {
    const brokenRedis = {
      async eval() {
        throw new Error('ECONNREFUSED');
      }
    };
    const app = express();
    app.use(createRateLimiter({ redis: brokenRedis, windowSec: 60, maxRequests: 2, failOpen: true }));
    app.get('/ping', (_req, res) => res.json({ ok: true }));

    const res = await request(app).get('/ping');
    expect(res.status).toBe(200);
  });
});
