import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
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
 * Rate-limiting middleware backed by store (DynamoDB or in-memory).
 */
export function createRateLimiter({
  store = null,
  windowMs = 60000,
  maxRequests = 30,
  keyPrefix = 'rl',
  keyFn = req => req.deviceAuth?.deviceId || req.ip || 'unknown',
} = {}) {
  const localBuckets = new Map();

  return async function rateLimit(req, res, next) {
    try {
      const subject = String(keyFn(req) || 'unknown').slice(0, 128);
      const bucketId = `${keyPrefix}:${subject}`;
      let result;

      if (store?.consumeRateLimit) {
        result = await store.consumeRateLimit(bucketId, { windowMs, maxRequests });
      } else {
        const now = Date.now();
        const windowStart = Math.floor(now / windowMs) * windowMs;
        const key = `${bucketId}:${windowStart}`;
        const count = (localBuckets.get(key) || 0) + 1;
        localBuckets.set(key, count);
        if (localBuckets.size > 2000) {
          for (const k of localBuckets.keys()) {
            const ts = Number(k.split(':').at(-1));
            if (Number.isFinite(ts) && now - ts > windowMs * 2) localBuckets.delete(k);
          }
        }
        result = {
          allowed: count <= maxRequests,
          remaining: Math.max(0, maxRequests - count),
          retryAfterSeconds: Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000)),
        };
      }

      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));

      if (!result.allowed) {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
        return res.status(429).json({ error: 'Rate limit exceeded. Please try again later.' });
      }
      return next();
    } catch {
      return next();
    }
  };
}
