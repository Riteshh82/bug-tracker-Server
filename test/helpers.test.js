const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  pick,
  escapeRegex,
  normalizeEmail,
  parsePagination,
  parseEnumList,
  createRateLimiter,
  signedUploadUrl,
  verifySignedUpload,
  transformScreenshots,
  sanitizeScreenshots,
  parseAllowedOrigins,
  isOriginAllowed,
  hasValidFileSignature,
  isValidObjectId,
} = require('../utils/helpers');

test('pick copies only allowlisted, present keys', () => {
  assert.deepEqual(
    pick({ name: 'A', role: 'Admin', owner: 'x', description: undefined }, ['name', 'description']),
    { name: 'A' }
  );
  assert.deepEqual(pick(null, ['name']), {});
  assert.deepEqual(pick('nope', ['name']), {});
});

test('escapeRegex neutralizes regex metacharacters', () => {
  assert.equal(escapeRegex('a.b*c(d)'), 'a\\.b\\*c\\(d\\)');
  assert.equal(escapeRegex('.*'), '\\.\\*');
  assert.doesNotThrow(() => new RegExp(escapeRegex('(a+)+$')));
});

test('normalizeEmail trims and lowercases', () => {
  assert.equal(normalizeEmail('  Foo@Example.COM '), 'foo@example.com');
  assert.equal(normalizeEmail(undefined), '');
  assert.equal(normalizeEmail(42), '');
});

test('parsePagination clamps page and limit', () => {
  assert.deepEqual(parsePagination('2', '50'), { page: 2, limit: 50 });
  assert.deepEqual(parsePagination('0', '9999', { maxLimit: 500 }), { page: 1, limit: 500 });
  assert.deepEqual(parsePagination('abc', 'xyz'), { page: 1, limit: 50 });
  assert.deepEqual(parsePagination(undefined, undefined, { defaultLimit: 200, maxLimit: 500 }),
    { page: 1, limit: 200 });
  assert.deepEqual(parsePagination('-3', '-1'), { page: 1, limit: 50 });
});

test('parseEnumList validates against the allowlist', () => {
  assert.deepEqual(parseEnumList('High, Low', ['Blocker', 'High', 'Medium', 'Low']), ['High', 'Low']);
  assert.deepEqual(parseEnumList('', ['High']), []);
  assert.deepEqual(parseEnumList(undefined, ['High']), []);
  assert.equal(parseEnumList('High,Urgent', ['High']), null);
  assert.equal(parseEnumList({ $ne: 'High' }, ['High']), null);
});

test('isValidObjectId accepts only 24-char hex strings', () => {
  assert.equal(isValidObjectId('507f1f77bcf86cd799439011'), true);
  assert.equal(isValidObjectId('507f1f77bcf86cd79943901'), false);
  assert.equal(isValidObjectId({ $ne: null }), false);
});

test('rate limiter allows up to max, then blocks until the window resets', () => {
  let now = 1_000_000;
  const limiter = createRateLimiter({ windowMs: 60_000, max: 3, now: () => now });
  assert.equal(limiter.check('ip1').allowed, true);
  assert.equal(limiter.check('ip1').allowed, true);
  const third = limiter.check('ip1');
  assert.equal(third.allowed, true);
  assert.equal(third.remaining, 0);
  const blocked = limiter.check('ip1');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0);
  assert.equal(limiter.check('ip2').allowed, true); // other keys unaffected
  now += 60_001;
  assert.equal(limiter.check('ip1').allowed, true); // window reset
  limiter.prune();
  assert.equal(limiter.size(), 1);
});

test('signed upload URLs verify, expire and reject tampering', () => {
  const secret = 'test-secret';
  const now = Date.now();
  const url = signedUploadUrl('123-abc.png', secret, 3600, now);
  const parsed = new URL(url, 'http://localhost');
  assert.equal(parsed.pathname, '/api/uploads/123-abc.png');
  const exp = parsed.searchParams.get('exp');
  const sig = parsed.searchParams.get('sig');
  assert.equal(verifySignedUpload('123-abc.png', exp, sig, secret, now), true);
  assert.equal(verifySignedUpload('123-abc.png', exp, sig, 'wrong-secret', now), false);
  assert.equal(verifySignedUpload('other.png', exp, sig, secret, now), false);
  assert.equal(verifySignedUpload('123-abc.png', exp, `${sig}x`, secret, now), false);
  assert.equal(verifySignedUpload('123-abc.png', exp, sig, secret, now + 3601_000), false);
  assert.equal(verifySignedUpload('../secret.png', exp, sig, secret, now), false);
  assert.equal(signedUploadUrl('../../etc/passwd', secret, 3600, now).startsWith('/api/uploads/passwd'), true);
});

test('transformScreenshots signs local files and keeps external https', () => {
  const secret = 'test-secret';
  const [local, external, junk] = transformScreenshots(
    [
      { url: '/uploads/abc.png', filename: 'shot.png' },
      { url: 'https://cdn.example.com/x.png', filename: 'x.png' },
      { url: 'javascript:alert(1)', filename: 'evil' },
    ],
    secret
  );
  assert.match(local.url, /^\/api\/uploads\/abc\.png\?exp=\d+&sig=/);
  assert.equal(local.filename, 'shot.png');
  assert.equal(external.url, 'https://cdn.example.com/x.png');
  assert.equal(junk.url, '');
  assert.deepEqual(transformScreenshots(undefined, secret), []);
});

test('sanitizeScreenshots accepts local/https and rejects the rest', () => {
  assert.deepEqual(
    sanitizeScreenshots([{ url: '/api/uploads/abc.png?exp=1&sig=x', filename: 'a.png' }]),
    [{ url: '/uploads/abc.png', filename: 'a.png' }]
  );
  assert.deepEqual(
    sanitizeScreenshots([{ url: 'https://example.com/a.png', filename: 'a.png' }]),
    [{ url: 'https://example.com/a.png', filename: 'a.png' }]
  );
  assert.equal(sanitizeScreenshots([{ url: 'http://example.com/a.png' }]), null);
  assert.equal(sanitizeScreenshots([{ url: '/uploads/../../etc/passwd' }]), null);
  assert.equal(sanitizeScreenshots('nope'), null);
  assert.equal(sanitizeScreenshots(Array(6).fill({ url: '/uploads/a.png' })), null);
});

test('CORS allowlist is exact (no wildcard subdomains)', () => {
  const allowed = parseAllowedOrigins({
    CLIENT_URLS: 'https://app.example.com, https://admin.example.com/',
  });
  assert.equal(isOriginAllowed('https://app.example.com', allowed), true);
  assert.equal(isOriginAllowed('https://admin.example.com', allowed), true);
  assert.equal(isOriginAllowed('https://evil-app.example.com', allowed), false);
  assert.equal(isOriginAllowed('https://anything.vercel.app', allowed), false);
  assert.equal(isOriginAllowed('http://localhost:5173', allowed), true);
  assert.equal(isOriginAllowed(undefined, allowed), true); // non-browser clients

  const fallback = parseAllowedOrigins({ CLIENT_URL: 'https://one.example.com' });
  assert.equal(isOriginAllowed('https://one.example.com', fallback), true);
});

test('hasValidFileSignature checks magic bytes per extension', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const pdf = Buffer.from('%PDF-1.7....');
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
  assert.equal(hasValidFileSignature(png, '.png'), true);
  assert.equal(hasValidFileSignature(png, '.jpg'), false);
  assert.equal(hasValidFileSignature(jpg, '.jpeg'), true);
  assert.equal(hasValidFileSignature(pdf, '.pdf'), true);
  assert.equal(hasValidFileSignature(webp, '.webp'), true);
  assert.equal(hasValidFileSignature(Buffer.from('<script>alert(1)</script>'), '.png'), false);
  assert.equal(hasValidFileSignature(png, '.exe'), false);
});
