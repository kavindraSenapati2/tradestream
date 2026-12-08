const crypto = require('crypto');

const CLIENT_ORDER_ID_REGEX = /^[.A-Z:/a-z0-9_-]{1,36}$/;

class ExchangeApiError extends Error {
  constructor(message, { status = 500, code = null, body = null, retryable = false } = {}) {
    super(message);
    this.name = 'ExchangeApiError';
    this.status = status;
    this.statusCode = status >= 500 ? 502 : status;
    this.code = code;
    this.body = body;
    this.retryable = retryable;
  }
}

class ExchangeRateLimitError extends ExchangeApiError {
  constructor(message, { status = 429, retryAfterMs = null, body = null, retryable = false } = {}) {
    super(message, { status, code: status, body, retryable });
    this.name = 'ExchangeRateLimitError';
    this.statusCode = 429;
    this.retryAfterMs = retryAfterMs;
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signParams(params, apiSecret) {
  const search = new URLSearchParams();
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined && val !== null && val !== '') {
      search.append(key, String(val));
    }
  }
  const queryString = search.toString();
  const signature = crypto
    .createHmac('sha256', apiSecret)
    .update(queryString)
    .digest('hex');
  return `${queryString}&signature=${signature}`;
}

class BinanceTestnetClient {
  constructor({
    baseUrl = 'https://testnet.binance.vision',
    fetchImpl = global.fetch,
    maxRetries = 3,
    baseDelayMs = 200,
    maxDelayMs = 5000,
    recvWindow = 5000,
    sleepFn = defaultSleep,
    logger = null
  } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.maxRetries = maxRetries;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.recvWindow = recvWindow;
    this.sleepFn = sleepFn;
    this.logger = logger;

    this.rateLimitState = {
      usedWeight1m: 0,
      orderCount10s: 0,
      cooldownUntilMs: 0
    };
  }

  computeBackoffDelay(attempt, retryAfterMs = null) {
    if (retryAfterMs !== null && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return retryAfterMs;
    }
    const exp = Math.min(this.maxDelayMs, this.baseDelayMs * Math.pow(2, attempt));
    const jitter = 0.5 + Math.random() * 0.5;
    return Math.round(exp * jitter);
  }

  updateRateLimitHeaders(headers) {
    if (!headers || typeof headers.get !== 'function') return null;
    const weight = headers.get('x-mbx-used-weight-1m');
    if (weight !== null) {
      const parsed = Number.parseInt(weight, 10);
      if (Number.isFinite(parsed)) this.rateLimitState.usedWeight1m = parsed;
    }
    const orders = headers.get('x-mbx-order-count-10s');
    if (orders !== null) {
      const parsed = Number.parseInt(orders, 10);
      if (Number.isFinite(parsed)) this.rateLimitState.orderCount10s = parsed;
    }
    const retryAfter = headers.get('retry-after');
    if (retryAfter !== null) {
      const sec = Number.parseFloat(retryAfter);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.round(sec * 1000);
      }
    }
    return null;
  }

  async signedRequest(method, path, params, { apiKey, apiSecret }) {
    if (!this.fetchImpl) {
      throw new Error('fetch implementation is not available');
    }
    if (!apiKey || !apiSecret) {
      throw new ExchangeApiError('Binance API credentials are required', { status: 400 });
    }

    const now = Date.now();
    if (this.rateLimitState.cooldownUntilMs > now) {
      const waitMs = this.rateLimitState.cooldownUntilMs - now;
      if (waitMs > this.maxDelayMs) {
        throw new ExchangeRateLimitError(
          `Exchange rate-limit cooldown active for ${waitMs}ms`,
          { status: 429, retryAfterMs: waitMs }
        );
      }
      await this.sleepFn(waitMs);
    }

    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const signedQuery = signParams(
        {
          ...params,
          recvWindow: this.recvWindow,
          timestamp: Date.now()
        },
        apiSecret
      );

      const url = `${this.baseUrl}${path}?${signedQuery}`;

      try {
        const res = await this.fetchImpl(url, {
          method,
          headers: {
            'X-MBX-APIKEY': apiKey
          }
        });

        const retryAfterMs = this.updateRateLimitHeaders(res.headers);
        const text = await res.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = { raw: text };
        }

        if (res.ok) {
          return data;
        }

        if (res.status === 418) {
          const banWait = retryAfterMs || 120_000;
          this.rateLimitState.cooldownUntilMs = Date.now() + banWait;
          throw new ExchangeRateLimitError(
            (data && data.msg) || 'Binance IP ban active (HTTP 418)',
            { status: 418, retryAfterMs: banWait, body: data }
          );
        }

        if (res.status === 429) {
          const waitMs = this.computeBackoffDelay(attempt, retryAfterMs);
          if (retryAfterMs) {
            this.rateLimitState.cooldownUntilMs = Date.now() + retryAfterMs;
          }
          if (attempt >= this.maxRetries || waitMs > this.maxDelayMs) {
            throw new ExchangeRateLimitError(
              (data && data.msg) || 'Binance rate limit exceeded (HTTP 429)',
              { status: 429, retryAfterMs: waitMs, body: data }
            );
          }
          if (this.logger) {
            this.logger.warn('binance 429 rate limit, backing off', { attempt, waitMs });
          }
          await this.sleepFn(waitMs);
          continue;
        }

        if (res.status >= 500) {
          const err = new ExchangeApiError(
            (data && data.msg) || `Binance server error HTTP ${res.status}`,
            { status: res.status, code: data && data.code, body: data, retryable: true }
          );
          if (attempt >= this.maxRetries) {
            throw err;
          }
          lastError = err;
          await this.sleepFn(this.computeBackoffDelay(attempt));
          continue;
        }

        // Non-retryable 4xx error (invalid order, bad signature, insufficient funds, etc.)
        throw new ExchangeApiError(
          (data && data.msg) || `Binance rejected request with HTTP ${res.status}`,
          { status: res.status, code: data && data.code, body: data, retryable: false }
        );
      } catch (err) {
        if (err instanceof ExchangeApiError && !err.retryable) {
          throw err;
        }
        lastError = err;
        if (attempt >= this.maxRetries) {
          throw err;
        }
        await this.sleepFn(this.computeBackoffDelay(attempt));
      }
    }

    throw lastError;
  }

  async placeOrder({
    apiKey,
    apiSecret,
    symbol,
    side,
    type,
    quantity,
    price,
    timeInForce,
    clientOrderId
  }) {
    if (!CLIENT_ORDER_ID_REGEX.test(clientOrderId || '')) {
      throw new ExchangeApiError(
        'clientOrderId must be 1-36 characters matching [.A-Z:/a-z0-9_-]',
        { status: 400 }
      );
    }

    const params = {
      symbol: symbol.toUpperCase(),
      side: side.toUpperCase(),
      type: type.toUpperCase(),
      quantity: String(quantity),
      newClientOrderId: clientOrderId
    };

    if (params.type === 'LIMIT') {
      params.price = String(price);
      params.timeInForce = timeInForce || 'GTC';
    }

    return this.signedRequest('POST', '/api/v3/order', params, { apiKey, apiSecret });
  }

  async queryOrder({ apiKey, apiSecret, symbol, orderId, clientOrderId }) {
    const params = {
      symbol: symbol.toUpperCase()
    };
    if (orderId !== undefined && orderId !== null) {
      params.orderId = String(orderId);
    } else if (clientOrderId) {
      params.origClientOrderId = clientOrderId;
    } else {
      throw new ExchangeApiError('orderId or clientOrderId is required', { status: 400 });
    }

    return this.signedRequest('GET', '/api/v3/order', params, { apiKey, apiSecret });
  }
}

module.exports = {
  BinanceTestnetClient,
  ExchangeApiError,
  ExchangeRateLimitError,
  signParams,
  CLIENT_ORDER_ID_REGEX
};
