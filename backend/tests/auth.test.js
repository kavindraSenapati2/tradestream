const request = require('supertest');
const crypto = require('crypto');
const { createApp } = require('../src/app');
const { sanitizeMeta } = require('../src/utils/logger');
const {
  hashPassword,
  verifyPassword,
  encryptSecret,
  decryptSecret
} = require('../src/utils/crypto');

function createInMemoryUserPool() {
  const usersByEmail = new Map();

  return {
    usersByEmail,
    async query(sql, params) {
      if (sql.includes('INSERT INTO users')) {
        const [email, passwordHash] = params;
        if (usersByEmail.has(email)) {
          const err = new Error('duplicate key value violates unique constraint');
          err.code = '23505';
          throw err;
        }
        const row = {
          id: crypto.randomUUID(),
          email,
          password_hash: passwordHash,
          is_system: false,
          created_at: new Date().toISOString()
        };
        usersByEmail.set(email, row);
        return { rowCount: 1, rows: [row] };
      }

      if (sql.includes('FROM users')) {
        const [email] = params;
        const row = usersByEmail.get(email);
        return row ? { rowCount: 1, rows: [row] } : { rowCount: 0, rows: [] };
      }

      throw new Error(`Unexpected SQL in auth mock pool: ${sql}`);
    }
  };
}

describe('Auth, Password Hashing, JWT & AES-256-GCM Encryption', () => {
  const config = {
    jwtSecret: 'test-jwt-secret-that-is-sufficiently-long-1234',
    jwtExpiresIn: '1h',
    encryptionKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    rateLimitWindowSec: 60,
    rateLimitMaxRequests: 100
  };

  test('hashPassword and verifyPassword use salted scrypt and constant-time check', async () => {
    const hash1 = await hashPassword('StrongPass!123');
    const hash2 = await hashPassword('StrongPass!123');

    expect(hash1).toMatch(/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/);
    expect(hash1).not.toEqual(hash2);
    expect(await verifyPassword('StrongPass!123', hash1)).toBe(true);
    expect(await verifyPassword('WrongPass!123', hash1)).toBe(false);
    expect(await verifyPassword('StrongPass!123', 'bad-format')).toBe(false);
  });

  test('encryptSecret and decryptSecret round-trip with AES-256-GCM and reject tampering', () => {
    const secret = 'binance-testnet-api-secret-xyz';
    const enc1 = encryptSecret(secret, config.encryptionKey);
    const enc2 = encryptSecret(secret, config.encryptionKey);

    expect(enc1).toMatch(/^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(enc1).not.toEqual(enc2);
    expect(decryptSecret(enc1, config.encryptionKey)).toBe(secret);

    // Tamper with ciphertext byte
    const parts = enc1.split(':');
    parts[3] = (parts[3].startsWith('aa') ? 'bb' : 'aa') + parts[3].slice(2);
    expect(() => decryptSecret(parts.join(':'), config.encryptionKey)).toThrow();
  });

  test('register, duplicate rejection, login, invalid credentials, and JWT guard', async () => {
    const pool = createInMemoryUserPool();
    const app = createApp({ config, pool, redis: null });

    // Invalid short password -> 400
    const badReg = await request(app)
      .post('/auth/register')
      .send({ email: 'alice@example.com', password: 'short' });
    expect(badReg.status).toBe(400);

    // Valid registration -> 201 + JWT
    const regRes = await request(app)
      .post('/auth/register')
      .send({ email: 'Alice@Example.com', password: 'Password123!' });
    expect(regRes.status).toBe(201);
    expect(regRes.body.user.email).toBe('alice@example.com');
    expect(typeof regRes.body.token).toBe('string');

    // Duplicate registration -> 409
    const dupRes = await request(app)
      .post('/auth/register')
      .send({ email: 'alice@example.com', password: 'Password123!' });
    expect(dupRes.status).toBe(409);

    // Login wrong password -> 401
    const wrongPw = await request(app)
      .post('/auth/login')
      .send({ email: 'alice@example.com', password: 'WrongPassword!' });
    expect(wrongPw.status).toBe(401);

    // Login valid -> 200 + token
    const loginRes = await request(app)
      .post('/auth/login')
      .send({ email: 'alice@example.com', password: 'Password123!' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.token).toBeTruthy();

    // Protected /auth/me without token -> 401
    const unauthMe = await request(app).get('/auth/me');
    expect(unauthMe.status).toBe(401);

    // Protected /auth/me with tampered token -> 401
    const badMe = await request(app)
      .get('/auth/me')
      .set('Authorization', `Bearer ${loginRes.body.token}tamper`);
    expect(badMe.status).toBe(401);

    // Protected /auth/me with valid token -> 200
    const okMe = await request(app)
      .get('/auth/me')
      .set('Authorization', `Bearer ${loginRes.body.token}`);
    expect(okMe.status).toBe(200);
    expect(okMe.body.user.email).toBe('alice@example.com');
  });

  test('logger sanitizeMeta redacts sensitive credentials and secrets', () => {
    const clean = sanitizeMeta({
      user: 'alice',
      password: 'plain-password',
      apiSecret: 'secret-value',
      nested: { token: 'jwt-abc', api_key: 'key-123', okField: 42 }
    });
    expect(clean.user).toBe('alice');
    expect(clean.password).toBe('[REDACTED]');
    expect(clean.apiSecret).toBe('[REDACTED]');
    expect(clean.nested.token).toBe('[REDACTED]');
    expect(clean.nested.api_key).toBe('[REDACTED]');
    expect(clean.nested.okField).toBe(42);
  });
});
