const crypto = require('crypto');
const { promisify } = require('util');

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_KEY_LEN = 64;
const GCM_IV_LEN = 12;

/**
 * Hash a plaintext password with per-user random salt using Node scrypt.
 */
async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('Password must be at least 8 characters');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, SCRYPT_KEY_LEN);
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

/**
 * Constant-time verification of plaintext password against a stored scrypt hash.
 */
async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = await scryptAsync(password, salt, expectedBuf.length);
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Parse a 32-byte AES-256 key from 64-char hex or base64 encoding.
 */
function parseAes256Key(keyString) {
  if (typeof keyString !== 'string' || !keyString.trim()) {
    throw new Error('ENCRYPTION_KEY is required');
  }
  const trimmed = keyString.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const b64 = Buffer.from(trimmed, 'base64');
  if (b64.length === 32) {
    return b64;
  }
  throw new Error('ENCRYPTION_KEY must decode to exactly 32 bytes (64 hex chars or 32-byte base64)');
}

/**
 * Encrypt sensitive text using AES-256-GCM with a random 12-byte IV.
 */
function encryptSecret(plaintext, encryptionKey) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('Plaintext secret must be a non-empty string');
  }
  const key = parseAes256Key(encryptionKey);
  const iv = crypto.randomBytes(GCM_IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt an AES-256-GCM payload produced by encryptSecret.
 */
function decryptSecret(payload, encryptionKey) {
  if (typeof payload !== 'string') {
    throw new Error('Encrypted payload must be a string');
  }
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted payload format');
  }
  const [, ivHex, tagHex, cipherHex] = parts;
  const key = parseAes256Key(encryptionKey);
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(tagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  if (iv.length !== GCM_IV_LEN || authTag.length !== 16) {
    throw new Error('Invalid AES-256-GCM parameters');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

module.exports = {
  hashPassword,
  verifyPassword,
  parseAes256Key,
  encryptSecret,
  decryptSecret
};
