import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FCM_TOKEN_RE = /^[A-Za-z0-9:_\-.]{20,4096}$/;
const VALID_PLATFORMS = new Set(['android', 'ios', 'web']);
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function isValidFcmToken(value) {
  return typeof value === 'string' && FCM_TOKEN_RE.test(value.trim());
}

export function isValidPlatform(value) {
  return typeof value === 'string' && VALID_PLATFORMS.has(value.trim().toLowerCase());
}

export function maskSecret(value) {
  if (!value) return '';
  const str = String(value);
  if (str.length <= 6) return '***';
  return `***${str.slice(-6)}`;
}

export function generateDeviceId() {
  return randomUUID();
}

/**
 * Generate a 256-bit cryptographically random device secret.
 */
export function generateDeviceSecret() {
  return randomBytes(32).toString('base64url');
}

function buildScryptSalt(saltHex, pepper = '') {
  const cleanPepper = String(pepper || '');
  return cleanPepper ? `${saltHex}:${cleanPepper}` : saltHex;
}

/**
 * Derive a salted scrypt hash for a device secret.
 */
export async function hashDeviceSecret(secret, { saltHex = randomBytes(16).toString('hex'), pepper = process.env.DEVICE_SECRET_PEPPER || '' } = {}) {
  if (typeof secret !== 'string' || secret.length < 16 || secret.length > 512) {
    throw new Error('Device secret must be between 16 and 512 characters.');
  }
  if (typeof saltHex !== 'string' || !/^[0-9a-f]{16,128}$/i.test(saltHex)) {
    throw new Error('Invalid salt format.');
  }
  const derived = await scryptAsync(secret, buildScryptSalt(saltHex, pepper), SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
  });
  return {
    secretSalt: saltHex,
    secretHash: Buffer.from(derived).toString('hex'),
  };
}

/**
 * Verify a candidate device secret against a stored salted hash in constant time.
 */
export async function verifyDeviceSecret(secret, storedHashHex, storedSaltHex, { pepper = process.env.DEVICE_SECRET_PEPPER || '' } = {}) {
  if (
    typeof secret !== 'string' ||
    typeof storedHashHex !== 'string' ||
    typeof storedSaltHex !== 'string' ||
    secret.length < 16 ||
    secret.length > 512 ||
    !/^[0-9a-f]+$/i.test(storedHashHex)
  ) {
    return false;
  }

  const expectedBuf = Buffer.from(storedHashHex, 'hex');
  if (expectedBuf.length !== SCRYPT_PARAMS.keylen) return false;

  try {
    const derived = await scryptAsync(secret, buildScryptSalt(storedSaltHex, pepper), SCRYPT_PARAMS.keylen, {
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
    });
    const actualBuf = Buffer.from(derived);
    return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  } catch {
    return false;
  }
}

export function extractBearerToken(headerValue) {
  if (typeof headerValue !== 'string') return '';
  const match = headerValue.trim().match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1].trim() : '';
}

export function stripDeviceSecrets(device) {
  if (!device) return null;
  const { secretHash, secretSalt, fcmToken, ...safe } = device;
  return {
    ...safe,
    hasFcmToken: Boolean(safe.hasFcmToken || fcmToken),
  };
}

/**
 * Express middleware authenticating requests via `X-Device-Id` and `Authorization: Bearer <deviceSecret>`.
 * Explicitly rejects unknown device IDs and invalid credentials.
 */
export function createDeviceAuthMiddleware({ store, pepper = process.env.DEVICE_SECRET_PEPPER || '', required = true } = {}) {
  return async function authenticateDevice(req, res, next) {
    try {
      const rawDeviceId = String(req.get('x-device-id') || '').trim();
      const rawSecret = extractBearerToken(req.get('authorization'));

      if (!rawDeviceId && !rawSecret && !required) {
        req.deviceAuth = null;
        return next();
      }

      if (!isValidUuid(rawDeviceId) || !rawSecret || rawSecret.length < 16 || rawSecret.length > 512) {
        return res.status(401).json({ error: 'Valid X-Device-Id and Authorization Bearer device secret are required.' });
      }

      const device = await store.getDevice(rawDeviceId, { includeSecrets: true });
      if (!device || !device.secretHash || !device.secretSalt) {
        return res.status(401).json({ error: 'Unknown or revoked device credentials.' });
      }

      const valid = await verifyDeviceSecret(rawSecret, device.secretHash, device.secretSalt, { pepper });
      if (!valid) {
        return res.status(401).json({ error: 'Invalid device credentials.' });
      }

      req.deviceAuth = {
        deviceId: rawDeviceId,
        device: stripDeviceSecrets(device),
      };
      return next();
    } catch {
      return res.status(500).json({ error: 'Device authentication failed.' });
    }
  };
}

/**
 * Express middleware enforcing journey ownership for authenticated devices.
 */
export function createJourneyOwnershipMiddleware({ store, allowCreate = false, idSource = 'params' } = {}) {
  return async function authorizeJourney(req, res, next) {
    try {
      const journeyId = idSource === 'body'
        ? String(req.body?.journeyId || '').trim()
        : String(req.params?.id || '').trim();

      if (!journeyId || journeyId.length > 128) {
        return res.status(400).json({ error: 'A valid journeyId is required.' });
      }

      const existing = await store.getJourney(journeyId);
      if (!existing) {
        if (allowCreate) {
          req.existingJourney = null;
          return next();
        }
        return res.status(404).json({ error: 'Journey not found.' });
      }

      if (!existing.ownerDeviceId || existing.ownerDeviceId !== req.deviceAuth?.deviceId) {
        return res.status(403).json({ error: 'Not authorized to access or modify this journey.' });
      }

      req.existingJourney = existing;
      return next();
    } catch {
      return res.status(500).json({ error: 'Journey authorization check failed.' });
    }
  };
}

function sha256TimingSafeEqual(a, b) {
  const hashA = createHash('sha256').update(String(a || '')).digest();
  const hashB = createHash('sha256').update(String(b || '')).digest();
  return timingSafeEqual(hashA, hashB);
}

/**
 * Guard HTTP monitor invocation behind a server-side shared secret.
 */
export function createMonitorAuthMiddleware({ getSecret = () => process.env.MONITOR_TRIGGER_SECRET || '' } = {}) {
  return function authorizeMonitorRun(req, res, next) {
    const expected = String(getSecret() || '').trim();
    if (!expected) {
      return res.status(503).json({ error: 'Monitor trigger endpoint is disabled (MONITOR_TRIGGER_SECRET not configured).' });
    }
    const provided = String(req.get('x-monitor-secret') || extractBearerToken(req.get('authorization')) || '').trim();
    if (!provided || !sha256TimingSafeEqual(provided, expected)) {
      return res.status(401).json({ error: 'Invalid or missing monitor trigger credentials.' });
    }
    return next();
  };
}

/**
 * Resolve the client IP without trusting spoofable forwarding headers by default.
 * On AWS API Gateway (via serverless-http), `requestContext.http.sourceIp` comes
 * from API Gateway's connection metadata rather than caller-supplied headers.
 */
export function resolveClientIp(req) {
  const apiGwIp =
    req?.apiGateway?.event?.requestContext?.http?.sourceIp ||
    req?.apiGateway?.event?.requestContext?.identity?.sourceIp ||
    req?.requestContext?.http?.sourceIp ||
    '';
  if (typeof apiGwIp === 'string' && apiGwIp.trim()) return apiGwIp.trim();
  const ip = req?.ip || req?.socket?.remoteAddress || '';
  return typeof ip === 'string' && ip.trim() ? ip.trim() : 'unknown';
}

export const DEFAULT_MAX_LOCAL_BUCKETS = 2000;

/**
 * Expand a valid IPv6 address (including IPv4-embedded forms like `::ffff:192.0.2.1`)
 * into 8 lowercase 4-hex-digit groups.
 */
function expandIpv6Groups(address) {
  let addr = address.toLowerCase();
  // Convert trailing dotted-quad IPv4 suffix into two 16-bit hex groups.
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.includes('.')) {
    const tail = addr.slice(lastColon + 1);
    if (isIP(tail) !== 4) return null;
    const octets = tail.split('.').map(Number);
    const g6 = ((octets[0] << 8) | octets[1]).toString(16).padStart(4, '0');
    const g7 = ((octets[2] << 8) | octets[3]).toString(16).padStart(4, '0');
    addr = `${addr.slice(0, lastColon + 1)}${g6}:${g7}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const full = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  if (full.length !== 8) return null;

  const normalized = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    normalized.push(part.padStart(4, '0'));
  }
  return normalized;
}

/**
 * Normalize an IP address strictly for rate-limit bucketing:
 * - IPv4 addresses are preserved as-is.
 * - IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d` or hex form) map to their IPv4 address.
 * - Other IPv6 addresses are normalized to their `/64` network prefix.
 * - Missing or malformed values map to `'unknown'`.
 */
export function normalizeIpForRateLimit(rawIp) {
  if (typeof rawIp !== 'string') return 'unknown';
  let cleaned = rawIp.trim();
  if (!cleaned) return 'unknown';

  // Unwrap bracketed IPv6 literals and strip optional interface zone IDs (e.g. %eth0).
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx !== -1) cleaned = cleaned.slice(0, zoneIdx);

  const family = isIP(cleaned);
  if (family === 4) return cleaned;
  if (family !== 6) return 'unknown';

  const groups = expandIpv6Groups(cleaned);
  if (!groups) return 'unknown';

  const isIpv4Mapped =
    groups[0] === '0000' &&
    groups[1] === '0000' &&
    groups[2] === '0000' &&
    groups[3] === '0000' &&
    groups[4] === '0000' &&
    groups[5] === 'ffff';
  if (isIpv4Mapped) {
    const hi = parseInt(groups[6], 16);
    const lo = parseInt(groups[7], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  return `${groups[0]}:${groups[1]}:${groups[2]}:${groups[3]}::/64`;
}

function consumeLocalBucket(localBuckets, bucketId, windowMs, maxRequests, maxBuckets = DEFAULT_MAX_LOCAL_BUCKETS) {
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const expiresAt = windowStart + windowMs;
  const key = `${bucketId}|${windowStart}`;

  const existing = localBuckets.get(key);
  if (existing && existing.expiresAt > now) {
    const count = existing.count + 1;
    existing.count = count;
    return {
      allowed: count <= maxRequests,
      remaining: Math.max(0, maxRequests - count),
      retryAfterSeconds: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
    };
  }
  if (existing) {
    localBuckets.delete(key);
  }

  if (localBuckets.size >= maxBuckets) {
    // The map has a hard cap, so a full sweep is bounded by maxBuckets.
    // Never evict a live bucket: doing so lets callers regain quota by cycling keys.
    let earliestExpiry = Infinity;
    for (const [entryKey, entryVal] of localBuckets) {
      if (entryVal.expiresAt <= now) {
        localBuckets.delete(entryKey);
      } else {
        earliestExpiry = Math.min(earliestExpiry, entryVal.expiresAt);
      }
    }

    if (localBuckets.size >= maxBuckets) {
      return {
        allowed: false,
        capacityExceeded: true,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((earliestExpiry - now) / 1000)),
      };
    }
  }

  localBuckets.set(key, { count: 1, expiresAt });
  return {
    allowed: 1 <= maxRequests,
    remaining: Math.max(0, maxRequests - 1),
    retryAfterSeconds: Math.max(1, Math.ceil((expiresAt - now) / 1000)),
  };
}

/**
 * Rate-limiting middleware backed by store (DynamoDB or in-memory).
 * Falls back to bounded local in-memory limiting instead of failing open if the store errors.
 */
export function createRateLimiter({
  store = null,
  windowMs = 60000,
  maxRequests = 30,
  maxBuckets = DEFAULT_MAX_LOCAL_BUCKETS,
  keyPrefix = 'rl',
  keyFn = req => req.deviceAuth?.deviceId || normalizeIpForRateLimit(resolveClientIp(req)),
} = {}) {
  const localBuckets = new Map();
  const effectiveMaxBuckets = Number.isInteger(maxBuckets) && maxBuckets >= 1
    ? maxBuckets
    : DEFAULT_MAX_LOCAL_BUCKETS;

  async function rateLimit(req, res, next) {
    const subject = String(keyFn(req) || 'unknown').trim().slice(0, 128) || 'unknown';
    const bucketId = `${keyPrefix}:${subject}`;
    let result;

    if (store?.consumeRateLimit) {
      try {
        result = await store.consumeRateLimit(bucketId, { windowMs, maxRequests });
      } catch {
        result = consumeLocalBucket(localBuckets, bucketId, windowMs, maxRequests, effectiveMaxBuckets);
      }
    } else {
      result = consumeLocalBucket(localBuckets, bucketId, windowMs, maxRequests, effectiveMaxBuckets);
    }

    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));

    if (result.capacityExceeded) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      return res.status(503).json({ error: 'Rate limiter temporarily at capacity. Please try again later.', code: 'RATE_LIMITER_CAPACITY', retryAfterSeconds: result.retryAfterSeconds });
    }

    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      return res.status(429).json({ error: 'Rate limit exceeded. Please try again later.', code: 'RATE_LIMITED', retryAfterSeconds: result.retryAfterSeconds });
    }
    return next();
  }

  rateLimit._getLocalBucketCount = () => localBuckets.size;
  return rateLimit;
}
