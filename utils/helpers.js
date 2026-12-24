const crypto = require('crypto');
const path = require('path');

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

const isValidObjectId = (value) =>
  typeof value === 'string' && OBJECT_ID_RE.test(value.trim());

const normalizeEmail = (email) =>
  typeof email === 'string' ? email.trim().toLowerCase() : '';

/** Copy only allowlisted keys that are present (not undefined) on source. */
const pick = (source, allowedKeys) => {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
};

const escapeRegex = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Clamp page/limit query values. Non-numeric or <1 values fall back to
 * defaults; limit is capped at maxLimit.
 */
const parsePagination = (page, limit, { defaultLimit = 50, maxLimit = 100 } = {}) => {
  const parsedPage = parseInt(page, 10);
  const parsedLimit = parseInt(limit, 10);
  return {
    page: Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1,
    limit:
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, maxLimit)
        : Math.min(defaultLimit, maxLimit),
  };
};

/** Parse a comma-separated enum filter. Returns null when a value is invalid. */
const parseEnumList = (value, allowed) => {
  if (value === undefined || value === null || value === '') return [];
  if (typeof value !== 'string') return null;
  const values = value.split(',').map((v) => v.trim()).filter(Boolean);
  if (values.some((v) => !allowed.includes(v))) return null;
  return [...new Set(values)];
};

/** A query value is usable only when it is a plain string (no operator objects). */
const isPlainQueryValue = (value) =>
  value === undefined || typeof value === 'string';

/**
 * Fixed-window in-memory rate limiter (single-instance only; use a shared
 * store such as Redis if the API is ever scaled horizontally).
 */
const createRateLimiter = ({ windowMs = 15 * 60 * 1000, max = 20, now = Date.now } = {}) => {
  const hits = new Map(); // key -> { count, resetAt }
  const check = (key) => {
    const current = now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= current) {
      entry = { count: 0, resetAt: current + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    const allowed = entry.count <= max;
    return {
      allowed,
      remaining: Math.max(0, max - entry.count),
      resetAt: entry.resetAt,
      retryAfterMs: allowed ? 0 : entry.resetAt - current,
    };
  };
  // Opportunistic cleanup so the map cannot grow without bound.
  const prune = () => {
    const current = now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= current) hits.delete(key);
    }
  };
  return { check, prune, size: () => hits.size };
};

// --- Signed upload URLs -----------------------------------------------------
// Screenshots are served from /api/uploads/<filename>?exp=<unix>&sig=<hmac>
// where sig = HMAC-SHA256(JWT_SECRET, "<filename>.<exp>"). Links expire, so a
// leaked URL does not grant permanent access to the file.

const signUpload = (filename, secret, exp) =>
  crypto.createHmac('sha256', secret).update(`${filename}.${exp}`).digest('base64url');

const signedUploadUrl = (filename, secret, ttlSeconds = 3600, nowMs = Date.now()) => {
  const base = path.basename(String(filename || ''));
  if (!base || !secret) return '';
  const exp = Math.floor(nowMs / 1000) + ttlSeconds;
  const sig = signUpload(base, secret, exp);
  return `/api/uploads/${encodeURIComponent(base)}?exp=${exp}&sig=${sig}`;
};

const verifySignedUpload = (filename, exp, sig, secret, nowMs = Date.now()) => {
  const base = path.basename(String(filename || ''));
  if (!base || base !== filename || !secret || typeof sig !== 'string') return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum * 1000 <= nowMs) return false;
  const expected = signUpload(base, secret, expNum);
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * Rewrite stored screenshot entries for an API response: local uploads become
 * signed expiring URLs, external https URLs pass through unchanged, anything
 * else is dropped to an empty url.
 */
const transformScreenshots = (screenshots, secret, ttlSeconds = 3600) => {
  if (!Array.isArray(screenshots)) return [];
  return screenshots.map((shot) => {
    const url = shot && typeof shot.url === 'string' ? shot.url : '';
    const filename = shot && typeof shot.filename === 'string' ? shot.filename : '';
    if (/^https:\/\//i.test(url)) return { url, filename };
    const local = url.match(/^\/(?:api\/)?uploads\/([^/?#]+)$/);
    if (local) {
      return { url: signedUploadUrl(decodeURIComponent(local[1]), secret, ttlSeconds), filename };
    }
    return { url: '', filename };
  });
};

/** Validate client-supplied screenshot entries before storing them. */
const sanitizeScreenshots = (screenshots) => {
  if (!Array.isArray(screenshots) || screenshots.length > 5) return null;
  const out = [];
  for (const shot of screenshots) {
    if (!shot || typeof shot.url !== 'string') return null;
    const filename = typeof shot.filename === 'string' ? shot.filename.slice(0, 255) : '';
    if (/^https:\/\//i.test(shot.url)) {
      out.push({ url: shot.url, filename });
      continue;
    }
    const local = shot.url.match(/^\/(?:api\/)?uploads\/([^/?#]+)(?:\?.*)?$/);
    if (!local) return null;
    out.push({ url: `/uploads/${path.basename(decodeURIComponent(local[1]))}`, filename });
  }
  return out;
};

// --- CORS allowlist ----------------------------------------------------------

const parseAllowedOrigins = (env = process.env) => {
  const raw = env.CLIENT_URLS || env.CLIENT_URL || '';
  const fromEnv = raw
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const localhostDev = ['http://localhost:5173', 'http://127.0.0.1:5173'];
  return [...new Set([...fromEnv, ...localhostDev])];
};

const isOriginAllowed = (origin, allowedOrigins) =>
  !origin || allowedOrigins.includes(String(origin).replace(/\/$/, ''));

// --- Upload file signatures (magic bytes) ------------------------------------

const FILE_SIGNATURES = {
  '.jpg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  '.jpeg': (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  '.png': (b) =>
    b.length >= 8 &&
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  '.gif': (b) => b.length >= 6 && /^GIF8[79]a$/.test(b.toString('ascii', 0, 6)),
  '.webp': (b) =>
    b.length >= 12 &&
    b.toString('ascii', 0, 4) === 'RIFF' &&
    b.toString('ascii', 8, 12) === 'WEBP',
  '.pdf': (b) => b.length >= 4 && b.toString('ascii', 0, 4) === '%PDF',
};

const hasValidFileSignature = (buffer, ext) => {
  const check = FILE_SIGNATURES[String(ext || '').toLowerCase()];
  return Boolean(check && Buffer.isBuffer(buffer) && check(buffer));
};

module.exports = {
  isValidObjectId,
  normalizeEmail,
  pick,
  escapeRegex,
  parsePagination,
  parseEnumList,
  isPlainQueryValue,
  createRateLimiter,
  signedUploadUrl,
  verifySignedUpload,
  transformScreenshots,
  sanitizeScreenshots,
  parseAllowedOrigins,
  isOriginAllowed,
  hasValidFileSignature,
};
