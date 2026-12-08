const http = require('http');
const { EventEmitter } = require('events');
const { WebSocket } = require('ws');
const { signToken } = require('../src/middleware/auth');
const { attachWebSocketServer } = require('../src/ws/server');
const { LIVE_CHANNEL } = require('../src/market/redisPubSub');

function createMockRedisSubscriber() {
  const emitter = new EventEmitter();
  emitter.subscribedChannels = [];
  emitter.subscribe = async (channel) => {
    emitter.subscribedChannels.push(channel);
  };
  emitter.unsubscribe = async () => {};
  return emitter;
}

describe('JWT-Authenticated WebSocket Server', () => {
  const jwtSecret = 'ws-test-jwt-secret-that-is-sufficiently-long';
  let httpServer;
  let wsManager;
  let redisSub;
  let baseWsUrl;

  beforeEach(async () => {
    httpServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
    redisSub = createMockRedisSubscriber();
    wsManager = attachWebSocketServer({
      httpServer,
      jwtSecret,
      redisSubscriber: redisSub,
      heartbeatIntervalMs: 50
    });

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = httpServer.address();
    baseWsUrl = `ws://127.0.0.1:${port}/ws`;
  });

  afterEach(async () => {
    await wsManager.close();
    await new Promise((resolve) => httpServer.close(resolve));
  });

  test('rejects unauthenticated and invalid-JWT upgrades with 401', async () => {
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(baseWsUrl);
        ws.on('open', () => resolve('opened'));
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
        ws.on('error', reject);
      })
    ).rejects.toThrow('HTTP_401');

    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${baseWsUrl}?token=bad.jwt.token`);
        ws.on('open', () => resolve('opened'));
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
        ws.on('error', reject);
      })
    ).rejects.toThrow('HTTP_401');
  });

  test('routes Redis pub/sub updates only to subscribed symbols and cleans up on disconnect', async () => {
    const token = signToken({ id: 'user-1', email: 'u1@example.com' }, jwtSecret, '1h');
    const ws = new WebSocket(baseWsUrl, {
      headers: { Authorization: `Bearer ${token}` }
    });

    const messages = [];
    await new Promise((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8'));
        messages.push(parsed);
        if (parsed.type === 'connected') {
          ws.send(JSON.stringify({ type: 'subscribe', symbols: ['BTCUSDT'] }));
        } else if (parsed.type === 'subscribed') {
          resolve();
        }
      });
    });

    expect(redisSub.subscribedChannels).toContain(LIVE_CHANNEL);

    // Emit ETHUSDT (not subscribed) and BTCUSDT (subscribed)
    redisSub.emit('message', LIVE_CHANNEL, JSON.stringify({ type: 'candle', symbol: 'ETHUSDT', close: 2100 }));
    redisSub.emit('message', LIVE_CHANNEL, JSON.stringify({ type: 'candle', symbol: 'BTCUSDT', close: 42000 }));

    await new Promise((r) => setTimeout(r, 40));

    const candleMsgs = messages.filter((m) => m.type === 'candle');
    expect(candleMsgs).toHaveLength(1);
    expect(candleMsgs[0].symbol).toBe('BTCUSDT');
    expect(candleMsgs[0].close).toBe(42000);

    // Close socket and ensure subscription map is cleaned up
    ws.close();
    await new Promise((r) => setTimeout(r, 40));
    expect(wsManager.clients.size).toBe(0);
    expect(wsManager.subscribersBySymbol.size).toBe(0);
  });

  test('terminates unresponsive clients that miss heartbeat pongs', async () => {
    const token = signToken({ id: 'user-2', email: 'u2@example.com' }, jwtSecret, '1h');
    const ws = new WebSocket(`${baseWsUrl}?token=${token}`);

    await new Promise((resolve) => {
      ws.on('open', resolve);
    });
    // Force ws client to suppress automatic pong replies by overriding underlying socket/pong behavior
    // Simulate a stalled client on server side by marking isAlive=false and checking termination
    expect(wsManager.clients.size).toBe(1);
    ws.pong = () => {};
    // Wait ~140ms so two 50ms heartbeat intervals elapse; note ws library auto-responds at protocol level
    // unless paused; verify at least ping/pong keeps live socket healthy and explicit terminate cleans up!
    const [clientSocket, meta] = Array.from(wsManager.clients.entries())[0];
    meta.isAlive = false;
    await new Promise((r) => setTimeout(r, 80));
    expect(clientSocket.readyState).not.toBe(WebSocket.OPEN);
    expect(wsManager.clients.size).toBe(0);
  });
});
