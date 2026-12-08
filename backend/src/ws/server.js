const { EventEmitter } = require('events');
const { WebSocketServer, WebSocket } = require('ws');
const { verifyToken, extractBearerToken } = require('../middleware/auth');
const { LIVE_CHANNEL } = require('../market/redisPubSub');

const SYMBOL_REGEX = /^[A-Z0-9]{3,20}$/;

function parseWsToken(req) {
  const bearer = extractBearerToken(req.headers && req.headers.authorization);
  if (bearer) return bearer;
  try {
    const url = new URL(req.url, 'http://localhost');
    return url.searchParams.get('token');
  } catch {
    return null;
  }
}

function normalizeSymbols(rawSymbols) {
  if (!Array.isArray(rawSymbols)) {
    throw new Error('symbols must be an array');
  }
  const clean = [];
  for (const s of rawSymbols) {
    if (typeof s !== 'string') {
      throw new Error('Each symbol must be a string');
    }
    const upper = s.trim().toUpperCase();
    if (!SYMBOL_REGEX.test(upper)) {
      throw new Error(`Invalid symbol format: ${s}`);
    }
    if (!clean.includes(upper)) {
      clean.push(upper);
    }
  }
  if (clean.length === 0) {
    throw new Error('At least one valid symbol is required');
  }
  return clean;
}

function rejectUpgrade(socket, statusCode, message) {
  socket.write(
    `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}`
  );
  socket.destroy();
}

function attachWebSocketServer({
  httpServer,
  jwtSecret,
  redisSubscriber,
  heartbeatIntervalMs = 15000,
  path = '/ws',
  logger = null
}) {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Map(); // ws -> { user, subscriptions: Set<string>, isAlive: boolean }
  const subscribersBySymbol = new Map(); // symbol -> Set<ws>

  function cleanupClient(ws) {
    const meta = clients.get(ws);
    if (!meta) return;
    for (const symbol of meta.subscriptions) {
      const set = subscribersBySymbol.get(symbol);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          subscribersBySymbol.delete(symbol);
        }
      }
    }
    clients.delete(ws);
  }

  function sendJson(ws, obj) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function broadcastTick(rawMessage) {
    let parsed;
    try {
      parsed = typeof rawMessage === 'string' ? JSON.parse(rawMessage) : rawMessage;
    } catch {
      return;
    }
    if (!parsed || !parsed.symbol) return;

    const symbol = String(parsed.symbol).toUpperCase();
    const subs = subscribersBySymbol.get(symbol);
    if (!subs || subs.size === 0) return;

    const payloadStr = typeof rawMessage === 'string' ? rawMessage : JSON.stringify(parsed);
    for (const ws of subs) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payloadStr);
      }
    }
  }

  const onRedisMessage = (channel, message) => {
    if (channel === LIVE_CHANNEL) {
      broadcastTick(message);
    }
  };

  if (redisSubscriber) {
    redisSubscriber.on('message', onRedisMessage);
    if (typeof redisSubscriber.subscribe === 'function') {
      Promise.resolve(redisSubscriber.subscribe(LIVE_CHANNEL)).catch((err) => {
        if (logger) {
          logger.error('failed to subscribe redis ws channel', { error: err });
        }
      });
    }
  }

  wss.on('connection', (ws, _req, user) => {
    const meta = {
      user,
      subscriptions: new Set(),
      isAlive: true
    };
    clients.set(ws, meta);

    sendJson(ws, { type: 'connected', userId: user.id });

    ws.on('pong', () => {
      meta.isAlive = true;
    });

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        sendJson(ws, { type: 'error', message: 'Invalid JSON payload' });
        return;
      }

      if (!msg || typeof msg !== 'object') {
        sendJson(ws, { type: 'error', message: 'Message must be a JSON object' });
        return;
      }

      if (msg.type === 'ping') {
        sendJson(ws, { type: 'pong', ts: Date.now() });
        return;
      }

      if (msg.type === 'subscribe') {
        try {
          const symbols = normalizeSymbols(msg.symbols);
          for (const sym of symbols) {
            meta.subscriptions.add(sym);
            if (!subscribersBySymbol.has(sym)) {
              subscribersBySymbol.set(sym, new Set());
            }
            subscribersBySymbol.get(sym).add(ws);
          }
          sendJson(ws, {
            type: 'subscribed',
            symbols: Array.from(meta.subscriptions)
          });
        } catch (err) {
          sendJson(ws, { type: 'error', message: err.message });
        }
        return;
      }

      if (msg.type === 'unsubscribe') {
        try {
          const symbols = normalizeSymbols(msg.symbols);
          for (const sym of symbols) {
            meta.subscriptions.delete(sym);
            const set = subscribersBySymbol.get(sym);
            if (set) {
              set.delete(ws);
              if (set.size === 0) {
                subscribersBySymbol.delete(sym);
              }
            }
          }
          sendJson(ws, {
            type: 'unsubscribed',
            symbols: Array.from(meta.subscriptions)
          });
        } catch (err) {
          sendJson(ws, { type: 'error', message: err.message });
        }
        return;
      }

      sendJson(ws, { type: 'error', message: `Unsupported message type: ${msg.type}` });
    });

    ws.on('close', () => cleanupClient(ws));
    ws.on('error', () => cleanupClient(ws));
  });

  const onUpgrade = (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (pathname !== path) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const token = parseWsToken(req);
    if (!token) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    let user;
    try {
      const payload = verifyToken(token, jwtSecret);
      user = { id: payload.sub, email: payload.email };
    } catch {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, user);
    });
  };

  httpServer.on('upgrade', onUpgrade);

  const heartbeatTimer = setInterval(() => {
    for (const [ws, meta] of clients.entries()) {
      if (!meta.isAlive) {
        cleanupClient(ws);
        ws.terminate();
        continue;
      }
      meta.isAlive = false;
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }
  }, heartbeatIntervalMs);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  async function close() {
    clearInterval(heartbeatTimer);
    httpServer.removeListener('upgrade', onUpgrade);
    if (redisSubscriber) {
      if (redisSubscriber instanceof EventEmitter) {
        redisSubscriber.removeListener('message', onRedisMessage);
      }
      if (typeof redisSubscriber.unsubscribe === 'function') {
        await redisSubscriber.unsubscribe(LIVE_CHANNEL).catch(() => {});
      }
    }
    for (const ws of clients.keys()) {
      ws.close(1001, 'Server shutting down');
    }
    clients.clear();
    subscribersBySymbol.clear();
    await new Promise((resolve) => wss.close(() => resolve()));
  }

  return {
    wss,
    clients,
    subscribersBySymbol,
    broadcastTick,
    close
  };
}

module.exports = {
  attachWebSocketServer,
  normalizeSymbols,
  parseWsToken
};
