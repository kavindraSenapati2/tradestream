const crypto = require('crypto');
const {
  BinanceTestnetClient,
  ExchangeApiError,
  ExchangeRateLimitError,
  signParams
} = require('../src/exchange/binanceTestnet');

function mockResponse(status, body, headers = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return normalizedHeaders.get(name.toLowerCase()) ?? null;
      }
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    }
  };
}

describe('Binance Spot Testnet Client (HMAC, Retries, Backoff, Rate Limits)', () => {
  test('signParams produces valid HMAC-SHA256 signature', () => {
    const queryWithSig = signParams(
      { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.01', timestamp: 1700000000000 },
      'my-secret'
    );
    const [qs, sigPart] = queryWithSig.split('&signature=');
    const expected = crypto.createHmac('sha256', 'my-secret').update(qs).digest('hex');
    expect(sigPart).toBe(expected);
  });

  test('retries on 503 and 429 respecting Retry-After and records weight headers', async () => {
    const sleeps = [];
    let attempt = 0;
    const capturedUrls = [];

    const fetchImpl = async (url, init) => {
      capturedUrls.push({ url, headers: init.headers });
      attempt += 1;
      if (attempt === 1) {
        return mockResponse(503, { code: -1001, msg: 'Service unavailable' });
      }
      if (attempt === 2) {
        return mockResponse(
          429,
          { code: -1003, msg: 'Too many requests' },
          { 'Retry-After': '1', 'X-MBX-USED-WEIGHT-1M': '1200' }
        );
      }
      return mockResponse(
        200,
        {
          orderId: 998877,
          clientOrderId: 'ts-order-1',
          status: 'FILLED',
          executedQty: '0.01',
          cummulativeQuoteQty: '400.0'
        },
        { 'X-MBX-USED-WEIGHT-1M': '1201', 'X-MBX-ORDER-COUNT-10S': '1' }
      );
    };

    const client = new BinanceTestnetClient({
      fetchImpl,
      maxRetries: 3,
      baseDelayMs: 50,
      maxDelayMs: 3000,
      sleepFn: async (ms) => sleeps.push(ms)
    });

    const resp = await client.placeOrder({
      apiKey: 'test-key-1234',
      apiSecret: 'test-secret-1234',
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: 0.01,
      clientOrderId: 'ts-order-1'
    });

    expect(resp.orderId).toBe(998877);
    expect(attempt).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]).toBe(1000); // Retry-After: 1s respected
    expect(client.rateLimitState.usedWeight1m).toBe(1201);
    expect(client.rateLimitState.orderCount10s).toBe(1);
    expect(capturedUrls[0].headers['X-MBX-APIKEY']).toBe('test-key-1234');
    expect(capturedUrls[0].url).toContain('newClientOrderId=ts-order-1');
  });

  test('fails fast on non-retryable 400 and enters cooldown on 418 IP ban', async () => {
    let calls = 0;
    const client400 = new BinanceTestnetClient({
      fetchImpl: async () => {
        calls += 1;
        return mockResponse(400, { code: -1013, msg: 'Filter failure: LOT_SIZE' });
      },
      maxRetries: 3,
      sleepFn: async () => {}
    });

    await expect(
      client400.placeOrder({
        apiKey: 'k1234567890',
        apiSecret: 's1234567890',
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'MARKET',
        quantity: 0.0000001,
        clientOrderId: 'bad-lot-1'
      })
    ).rejects.toThrow(ExchangeApiError);
    expect(calls).toBe(1);

    const client418 = new BinanceTestnetClient({
      fetchImpl: async () =>
        mockResponse(418, { code: -1003, msg: 'IP banned' }, { 'Retry-After': '120' }),
      maxRetries: 3,
      maxDelayMs: 5000,
      sleepFn: async () => {}
    });

    await expect(
      client418.queryOrder({
        apiKey: 'k1234567890',
        apiSecret: 's1234567890',
        symbol: 'BTCUSDT',
        clientOrderId: 'abc'
      })
    ).rejects.toThrow(ExchangeRateLimitError);

    // Subsequent call immediately rejected during cooldown without hitting fetch
    await expect(
      client418.queryOrder({
        apiKey: 'k1234567890',
        apiSecret: 's1234567890',
        symbol: 'BTCUSDT',
        clientOrderId: 'abc'
      })
    ).rejects.toThrow(/cooldown/i);
  });

  test('429 with Retry-After exceeding maxDelayMs fails fast without sleeping or retrying', async () => {
    let calls = 0;
    const sleeps = [];
    const client = new BinanceTestnetClient({
      fetchImpl: async () => {
        calls += 1;
        return mockResponse(429, { code: -1003, msg: 'Too many requests' }, { 'Retry-After': '60' });
      },
      maxRetries: 3,
      maxDelayMs: 5000,
      sleepFn: async (ms) => sleeps.push(ms)
    });

    await expect(
      client.placeOrder({
        apiKey: 'k1234567890',
        apiSecret: 's1234567890',
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'MARKET',
        quantity: 0.01,
        clientOrderId: 'rate-fast-fail-1'
      })
    ).rejects.toThrow(ExchangeRateLimitError);

    expect(calls).toBe(1);
    expect(sleeps).toHaveLength(0);
  });
});
