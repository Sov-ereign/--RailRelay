const BASE_URL = 'https://api.railradar.in/v1';
const BASE_URL_PARSED = new URL(BASE_URL);
const ALLOWED_PATH_PREFIX = `${BASE_URL_PARSED.pathname.replace(/\/$/, '')}/`;
const STALE_AFTER_MS = 15 * 60 * 1000;
const STATION_CODE_RE = /^[A-Z0-9]{1,10}$/;
const UNSAFE_DECODED_SEGMENT_RE = /[\\?#\x00-\x1f\x7f]/;
const isRetryableStatus = status => status === 401 || status === 403 || status === 429 || status >= 500;

export function normalizeStationCode(value) {
 if (typeof value !== 'string') return '';
 if (/[\x00-\x1f\x7f]/.test(value)) return '';
 const code = value.trim().toUpperCase();
 return STATION_CODE_RE.test(code) ? code : '';
}

export function isValidStationCode(value) {
 return Boolean(normalizeStationCode(value));
}

export function isValidTrainIdentifier(value) {
 if (value === null || value === undefined) return false;
 const raw = String(value);
 if (/[\x00-\x1f\x7f]/.test(raw)) return false;
 const train = raw.trim();
 return /^[0-9A-Za-z _/-]{1,20}$/.test(train);
}

function rejectInvalidPath() {
 return createApiError('Invalid RailRadar API path.', { status: 400, code: 'VALIDATION_ERROR' });
}

function hasUnsafeSegment(rawSegment) {
 if (/^\.{1,2}$/.test(rawSegment)) return true;
 if (/%2e|%5c/i.test(rawSegment)) return true;

 let decoded = rawSegment;
 let fullyDecoded = false;
 for (let depth = 0; depth < 3; depth += 1) {
  let next;
  try {
   next = decodeURIComponent(decoded);
  } catch {
   return true;
  }
  if (next === decoded) {
   fullyDecoded = true;
   break;
  }
  decoded = next;
  if (/%2e|%5c/i.test(decoded) || UNSAFE_DECODED_SEGMENT_RE.test(decoded)) return true;
  const parts = decoded.split(/[\\/]/);
  if (parts.some(p => p === '.' || p === '..')) return true;
 }
 if (!fullyDecoded) {
  // Fail closed if further percent-decoding remains possible after bounded iterations.
  try {
   if (decodeURIComponent(decoded) !== decoded) return true;
  } catch {
   return true;
  }
 }
 // Reject un-decoded remainder that still contains encoded dots, backslashes, or unsafe chars.
 if (/%2e|%5c/i.test(decoded) || UNSAFE_DECODED_SEGMENT_RE.test(decoded)) return true;
 return false;
}

/**
 * Validate and build a RailRadar URL strictly pinned to the configured origin and `/v1/` prefix.
 * Rejects raw or encoded dot-segment traversal, backslashes, malformed percent-encoding,
 * and query/fragment injection before calling `new URL()`.
 */
export function buildSafeRailRadarUrl(path, query = {}) {
 if (
  typeof path !== 'string' ||
  !path.startsWith('/') ||
  path.startsWith('//') ||
  path.includes('\\') ||
  path.includes('?') ||
  path.includes('#') ||
  /[\x00-\x1f\x7f]/.test(path)
 ) {
  throw rejectInvalidPath();
 }

 const segments = path.slice(1).split('/');
 if (segments.some(hasUnsafeSegment)) {
  throw rejectInvalidPath();
 }

 let url;
 try {
  url = new URL(BASE_URL + path);
 } catch {
  throw rejectInvalidPath();
 }

 if (
  url.origin !== BASE_URL_PARSED.origin ||
  url.username !== '' ||
  url.password !== '' ||
  !url.pathname.startsWith(ALLOWED_PATH_PREFIX) ||
  url.pathname.split('/').some(seg => seg === '.' || seg === '..')
 ) {
  throw rejectInvalidPath();
 }

 for (const [key, value] of Object.entries(query || {})) {
  if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
 }
 return url;
}

function createApiError(message, { status = 502, code = 'RAILRADAR_ERROR', details = null, traceId = null } = {}) {
 const error = new Error(message);
 error.status = status;
 error.code = code;
 error.details = details;
 error.traceId = traceId;
 return error;
}

function validTimestamp(value) {
 const timestamp = value ? Date.parse(value) : NaN;
 return Number.isFinite(timestamp) ? timestamp : null;
}

/** Create a backend-only RailRadar client with caching, quota tracking, and fallback API key rotation. */
export function createRailRadarClient({
 apiKey = process.env.RAILRADAR_API_KEY,
 fallbackApiKey = process.env.RAILRADAR_FALLBACK_API_KEY,
 cacheMs = Number(process.env.RAILRADAR_CACHE_MS || 180000),
 cacheMaxEntries = Number(process.env.RAILRADAR_CACHE_MAX_ENTRIES || 500),
 fetchImpl = globalThis.fetch,
 now = Date.now,
} = {}) {
 const maxCacheEntries = Number.isInteger(cacheMaxEntries) && cacheMaxEntries > 0 ? cacheMaxEntries : 500;
 const cache = new Map();
 const cooldownUntil = new Map();
 let quota = null;

 function resolveKeys(overrideKey) {
  const extras = String(process.env.RAILRADAR_FALLBACK_API_KEYS || '')
   .split(',')
   .map(s => s.trim())
   .filter(Boolean);
  const raw = [
   overrideKey,
   apiKey ?? process.env.RAILRADAR_API_KEY,
   fallbackApiKey ?? process.env.RAILRADAR_FALLBACK_API_KEY,
   ...extras,
  ]
   .map(s => String(s || '').trim())
   .filter(Boolean);
  return [...new Set(raw)];
 }

 function orderedKeys(overrideKey) {
  const keys = resolveKeys(overrideKey);
  if (keys.length <= 1) return keys;
  const currentMs = now();
  const ready = keys.filter(k => (cooldownUntil.get(k) || 0) <= currentMs);
  const cooling = keys.filter(k => (cooldownUntil.get(k) || 0) > currentMs);
  return [...ready, ...cooling];
 }

 async function requestOnce(url, keyToUse, options) {
  let response;
  try {
   response = await fetchImpl(url, {
    method: options.method || 'GET',
    headers: {
     Authorization: `Bearer ${keyToUse}`,
     Accept: 'application/json',
     'Content-Type': 'application/json',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(12000),
   });
  } catch (cause) {
   const timeout = cause?.name === 'TimeoutError' || cause?.name === 'AbortError';
   throw createApiError(timeout ? 'RailRadar request timed out.' : 'Could not reach RailRadar.', {
    status: timeout ? 504 : 502,
    code: timeout ? 'NETWORK_TIMEOUT' : 'NETWORK_ERROR',
    details: { cause: cause?.message || null },
   });
  }

  const limitMonth = response.headers?.get('x-ratelimit-limit-month');
  const remainingMonth = response.headers?.get('x-ratelimit-remaining-month');
  const limitMin = response.headers?.get('x-ratelimit-limit-min');
  const remainingMin = response.headers?.get('x-ratelimit-remaining-min');
  if (limitMonth !== null || remainingMonth !== null) {
   quota = {
    limitMonth: limitMonth === null ? null : Number(limitMonth),
    remainingMonth: remainingMonth === null ? null : Number(remainingMonth),
    limitMin: limitMin === null ? null : Number(limitMin),
    remainingMin: remainingMin === null ? null : Number(remainingMin),
    updatedAt: new Date(now()).toISOString(),
   };
  }

  const body = await response.json().catch(() => null);
  const providerError = body?.error;
  if (!response.ok || body?.success === false) {
   const status = response.status || 502;
   throw createApiError(
    providerError?.message || body?.message || `RailRadar request failed (${status}).`,
    {
     status,
     code: providerError?.code || 'RAILRADAR_ERROR',
     details: providerError?.details || null,
     traceId: body?.meta?.traceId || null,
    }
   );
  }
  if (!body || typeof body !== 'object') {
   throw createApiError('RailRadar returned an invalid response.', { code: 'INVALID_RESPONSE' });
  }
  return body;
 }

 async function rail(path, options = {}) {
  const url = buildSafeRailRadarUrl(path, options.query);
  const keys = orderedKeys(options.apiKey);
  if (!keys.length) throw createApiError('RailRadar API key is not configured.', { status: 503, code: 'UNCONFIGURED' });
  const currentMs = now();
  for (const [key, entry] of cache) {
   if (currentMs >= entry.expiresAt) cache.delete(key);
  }
  const cacheKey = options.body
   ? `${options.method || 'GET'}:${url.toString()}:${JSON.stringify(options.body)}`
   : `${options.method || 'GET'}:${url.toString()}`;
  const cached = cache.get(cacheKey);
  if (!options.bypassCache && cached && currentMs < cached.expiresAt) {
   cache.delete(cacheKey);
   cache.set(cacheKey, cached);
   return { ...cached.body, _cached: true, _cachedAt: cached.time, _quota: quota };
  }
  if (cached) cache.delete(cacheKey);

  const primaryKey = resolveKeys(options.apiKey)[0];
  let lastError = null;
  for (let i = 0; i < keys.length; i += 1) {
   const keyToUse = keys[i];
   try {
    const body = await requestOnce(url, keyToUse, options);
    cooldownUntil.delete(keyToUse);
    const timestamp = now();
    const ttl = options.cacheMsOverride || cacheMs;
    while (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value);
    cache.set(cacheKey, { time: timestamp, expiresAt: timestamp + ttl, body });
    return { ...body, _cached: false, _cachedAt: timestamp, _quota: quota, _usedFallback: Boolean(primaryKey && keyToUse !== primaryKey) };
   } catch (err) {
    lastError = err;
    const status = Number(err?.status || 0);
    if (status === 429 || status === 401 || status === 403) {
     const isMonthlyExhausted = status === 429 && /monthly/i.test(String(err?.message || ''));
     const ttl = isMonthlyExhausted ? 6 * 60 * 60000 : status === 429 ? 5 * 60000 : 15 * 60000;
     cooldownUntil.set(keyToUse, now() + ttl);
    }
    if (!isRetryableStatus(status) || i === keys.length - 1) throw err;
   }
  }
  throw lastError;
 }

 async function fetchTrainLiveStatus({ train, fromCode = '', toCode = '', bypassCache = false } = {}) {
  const trainNumber = String(train || '').trim();
  if (!resolveKeys().length) {
   return { available: false, source: 'unconfigured', message: 'RailRadar API key is not configured. Set RAILRADAR_API_KEY in the backend environment.', quota };
  }
  if (!isValidTrainIdentifier(trainNumber)) {
   throw createApiError('Enter a valid RailRadar train identifier (1–20 letters, numbers, spaces, hyphens, underscores, or slashes).', {
    status: 400,
    code: 'VALIDATION_ERROR',
   });
  }

  const fromUpper = String(fromCode || '').trim().toUpperCase();
  const toUpper = String(toCode || '').trim().toUpperCase();
  const response = await rail(`/trains/${encodeURIComponent(trainNumber)}/live`, {
   query: { authoritative: 'true' },
   bypassCache,
  });
  const data = response.data || response;
  const route = Array.isArray(data.route) ? data.route : [];
  const stationCode = stop => String(stop?.stationCode || stop?.station?.code || '').toUpperCase();
  const toStop = toUpper ? route.find(stop => stationCode(stop) === toUpper) : null;
  const fromStop = fromUpper ? route.find(stop => stationCode(stop) === fromUpper) : null;
  const rawDelay = toStop?.delayArrival ?? toStop?.delayDeparture ?? data.delayMinutes ?? data.currentLocation?.delayMinutes;
  const parsedDelay = rawDelay === undefined || rawDelay === null || rawDelay === '' ? null : Number(rawDelay);
  const delayMinutes = Number.isFinite(parsedDelay) ? parsedDelay : null;
  const lastUpdatedAt = data.lastUpdatedAt || response.meta?.timestamp || null;
  const observedAtMs = validTimestamp(lastUpdatedAt);
  const isLive = Boolean(data.isLive ?? ['running', 'delayed'].includes(String(data.status || '').toLowerCase()));
  const stale = Boolean(isLive && observedAtMs && now() - observedAtMs > STALE_AFTER_MS);
  const nextHalt = data.nextHalt ? { ...data.nextHalt } : null;
  if (nextHalt) {
   const nextStop = route.find(stop => stationCode(stop) === String(nextHalt.stationCode || '').toUpperCase());
   if (nextStop) {
    nextHalt.expectedArrival ||= nextStop.expectedArrival || nextStop.scheduledArrival || null;
    nextHalt.expectedDeparture ||= nextStop.expectedDeparture || nextStop.scheduledDeparture || null;
    nextHalt.platform ||= nextStop.platform || null;
   }
  }

  return {
   available: true,
   source: 'railradar',
   providerSource: response.meta?.source || null,
   cached: Boolean(response._cached),
   cachedAt: response._cachedAt ? new Date(response._cachedAt).toISOString() : null,
   trainNumber: data.trainNumber || data.train?.number || trainNumber,
   trainName: data.trainName || data.train?.name || '',
   startDate: data.startDate || null,
   isLive,
   stale,
   trackingMode: data.trackingMode || null,
   delayMinutes,
   overallDelayMinutes: data.delayMinutes === null || data.delayMinutes === undefined || data.delayMinutes === '' ? null : (Number.isFinite(Number(data.delayMinutes)) ? Number(data.delayMinutes) : null),
   platform: toStop?.platform || fromStop?.platform || '',
   status: data.status || data.currentLocation?.status || (data.isLive ? 'running' : 'scheduled'),
   currentLocation: data.currentLocation || null,
   nextHalt,
   toStop: toStop ? {
    stationCode: stationCode(toStop),
    stationName: toStop.stationName || toStop.station?.name || '',
    scheduledArrival: toStop.scheduledArrival || toStop.arrival || null,
    expectedArrival: toStop.expectedArrival || null,
    actualArrival: toStop.actualArrival || null,
    delayArrival: toStop.delayArrival ?? null,
    platform: toStop.platform || null,
    status: toStop.status || null,
   } : null,
   fromStop: fromStop ? {
    stationCode: stationCode(fromStop),
    stationName: fromStop.stationName || fromStop.station?.name || '',
    scheduledDeparture: fromStop.scheduledDeparture || fromStop.departure || null,
    expectedDeparture: fromStop.expectedDeparture || null,
    actualDeparture: fromStop.actualDeparture || null,
    delayDeparture: fromStop.delayDeparture ?? null,
    platform: fromStop.platform || null,
    status: fromStop.status || null,
   } : null,
   lastUpdatedAt,
   quota: response._quota || quota,
  };
 }

 return {
  rail,
  fetchTrainLiveStatus,
  hasApiKey: () => resolveKeys().length > 0,
  keyCount: () => resolveKeys().length,
  getQuota: () => quota,
  cacheMs,
 };
}
