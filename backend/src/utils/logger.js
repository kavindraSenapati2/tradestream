const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100
};

const REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'apisecret',
  'api_secret',
  'api_secret_enc',
  'apikey',
  'api_key',
  'api_key_enc',
  'secret',
  'token',
  'authorization',
  'jwtsecret',
  'encryptionkey'
]);

function sanitizeMeta(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      code: value.code
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMeta(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (REDACTED_KEYS.has(key.toLowerCase())) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeMeta(val, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function createLogger(level = process.env.LOG_LEVEL || 'info') {
  const minLevel = LEVELS[level.toLowerCase()] ?? LEVELS.info;

  function emit(lvlName, msg, meta) {
    if ((LEVELS[lvlName] ?? 20) < minLevel) return;
    const entry = {
      ts: new Date().toISOString(),
      level: lvlName,
      msg
    };
    if (meta && typeof meta === 'object') {
      Object.assign(entry, sanitizeMeta(meta));
    }
    const line = JSON.stringify(entry);
    if (lvlName === 'error') {
      console.error(line);
    } else if (lvlName === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }

  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta)
  };
}

module.exports = {
  createLogger,
  sanitizeMeta
};
