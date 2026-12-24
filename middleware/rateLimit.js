const { createRateLimiter } = require('../utils/helpers');

/** Express middleware backed by the in-memory fixed-window limiter. */
const rateLimit = ({ windowMs = 15 * 60 * 1000, max = 20 } = {}) => {
  const limiter = createRateLimiter({ windowMs, max });
  return (req, res, next) => {
    limiter.prune();
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const result = limiter.check(key);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(result.remaining));
    res.setHeader('RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)));
      return res.status(429).json({
        success: false,
        message: 'Too many attempts. Please try again later.',
      });
    }
    next();
  };
};

module.exports = rateLimit;
