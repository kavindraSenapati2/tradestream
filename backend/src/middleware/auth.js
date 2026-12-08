const jwt = require('jsonwebtoken');

function signToken(user, jwtSecret, expiresIn = '24h') {
  if (!jwtSecret) {
    throw new Error('JWT_SECRET is required to sign tokens');
  }
  return jwt.sign(
    {
      sub: user.id,
      email: user.email
    },
    jwtSecret,
    {
      expiresIn,
      issuer: 'tradestream'
    }
  );
}

function verifyToken(token, jwtSecret) {
  if (!jwtSecret) {
    throw new Error('JWT_SECRET is required to verify tokens');
  }
  return jwt.verify(token, jwtSecret, { issuer: 'tradestream' });
}

function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

function createAuthMiddleware({ jwtSecret }) {
  return (req, res, next) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Missing or malformed Authorization Bearer token'
      });
    }

    try {
      const payload = verifyToken(token, jwtSecret);
      req.user = {
        id: payload.sub,
        email: payload.email
      };
      return next();
    } catch (err) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid or expired JWT token'
      });
    }
  };
}

module.exports = {
  signToken,
  verifyToken,
  extractBearerToken,
  createAuthMiddleware
};
