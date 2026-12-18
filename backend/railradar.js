const BASE_URL = 'https://api.railradar.in/v1';
const STALE_AFTER_MS = 15 * 60 * 1000;
const isRetryableStatus = status => status === 401 || status === 403 || status === 429 || status >= 500;

export function isValidTrainIdentifier(value) {
 const train = String(value || '').trim();
 return /^[0-9A-Za-z\s_/-]{1,20}$/.test(train);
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
 fetchImpl = globalThis.fetch,
 now = Date.now,
} = {}) {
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
  const keys = orderedKeys(options.apiKey);
  if (!keys.length) throw createApiError('RailRadar API key is not configured.', { status: 503, code: 'UNCONFIGURED' });

  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(options.query || {})) {
   if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  const cacheKey = options.body
   ? `${options.method || 'GET'}:${url.toString()}:${JSON.stringify(options.body)}`
   : `${options.method || 'GET'}:${url.toString()}`;
  const cached = cache.get(cacheKey);
  if (!options.bypassCache && cached && now() - cached.time < (options.cacheMsOverride || cacheMs)) {
   return { ...cached.body, _cached: true, _cachedAt: cached.time, _quota: quota };
  }

  const primaryKey = resolveKeys(options.apiKey)[0];
  let lastError = null;
  for (let i = 0; i < keys.length; i += 1) {
   const keyToUse = keys[i];
   try {
    const body = await requestOnce(url, keyToUse, options);
    cooldownUntil.delete(keyToUse);
    const timestamp = now();
    cache.set(cacheKey, { time: timestamp, body });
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
