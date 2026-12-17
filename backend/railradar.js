const BASE_URL = 'https://api.railradar.in/v1';

/**
 * Create a RailRadar API client with in-memory caching and quota tracking.
 */
export function createRailRadarClient({
 apiKey = process.env.RAILRADAR_API_KEY,
 cacheMs = Number(process.env.RAILRADAR_CACHE_MS || 180000)
} = {}) {
 const cache = new Map();
 let quota = null;

 async function rail(path, options = {}) {
  const keyToUse = options.apiKey || apiKey || process.env.RAILRADAR_API_KEY;
  if (!keyToUse) {
   const e = new Error('RailRadar is not configured. Set RAILRADAR_API_KEY in .env.');
   e.status = 503;
   throw e;
  }
  const url = new URL(BASE_URL + path);
  for (const [k, v] of Object.entries(options.query || {})) {
   if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
  }
  const key = url.toString();
  const cached = cache.get(key);
  const minFreshAge = options.bypassCache ? 15000 : (options.cacheMsOverride || cacheMs);
  if (cached && Date.now() - cached.time < minFreshAge) {
   return { ...cached.body, _cached: true, _cachedAt: cached.time, _quota: quota };
  }
  const response = await fetch(url, {
   method: options.method || 'GET',
   headers: {
    Authorization: `Bearer ${keyToUse}`,
    Accept: 'application/json',
    'Content-Type': 'application/json'
   },
   body: options.body ? JSON.stringify(options.body) : undefined,
   signal: AbortSignal.timeout(12000)
  });
  const limitMonth = response.headers.get('x-ratelimit-limit-month');
  const remainingMonth = response.headers.get('x-ratelimit-remaining-month');
  const limitMin = response.headers.get('x-ratelimit-limit-min');
  const remainingMin = response.headers.get('x-ratelimit-remaining-min');
  if (limitMonth !== null || remainingMonth !== null) {
   quota = {
    limitMonth: Number(limitMonth),
    remainingMonth: Number(remainingMonth),
    limitMin: limitMin !== null ? Number(limitMin) : null,
    remainingMin: remainingMin !== null ? Number(remainingMin) : null,
    updatedAt: new Date().toISOString()
   };
  }
  const body = await response.json().catch(() => ({ success: false, error: { message: 'Invalid response from RailRadar' } }));
  if (!response.ok) {
   const e = new Error(body.error?.message || body.message || `RailRadar error (${response.status})`);
   e.status = response.status;
   e.details = body.error || body;
   throw e;
  }
  const now = Date.now();
  cache.set(key, { time: now, body });
  return { ...body, _cached: false, _cachedAt: now, _quota: quota };
 }

 async function fetchTrainLiveStatus({ train, fromCode = '', toCode = '', bypassCache = false } = {}) {
  const trainNo = String(train || '').trim();
  const fromUpper = String(fromCode || '').trim().toUpperCase();
  const toUpper = String(toCode || '').trim().toUpperCase();
  if (!apiKey && !process.env.RAILRADAR_API_KEY) {
   return { available: false, source: 'unconfigured', message: 'RailRadar API key is not configured.', quota };
  }
  if (!/^\d{5}$/.test(trainNo)) {
   return { available: false, source: 'demo', message: 'Live tracking requires a 5-digit Indian Railways train number.', quota };
  }
  const resBody = await rail(`/trains/${encodeURIComponent(trainNo)}/live`, {
   query: { authoritative: 'true' },
   bypassCache
  });
  const data = resBody.data || {};
  const routeStops = Array.isArray(data.route) ? data.route : [];
  const toStop = toUpper ? routeStops.find(s => s.stationCode === toUpper) : null;
  const fromStop = fromUpper ? routeStops.find(s => s.stationCode === fromUpper) : null;
  const rawDelay = toStop?.delayArrival ?? toStop?.delayDeparture ?? data.delayMinutes ?? data.currentLocation?.delayMinutes ?? 0;
  const delayMinutes = Number.isFinite(Number(rawDelay)) ? Math.max(0, Number(rawDelay)) : 0;
  const platform = toStop?.platform || fromStop?.platform || '';
  return {
   available: true,
   source: 'railradar',
   cached: Boolean(resBody._cached),
   cachedAt: resBody._cachedAt ? new Date(resBody._cachedAt).toISOString() : new Date().toISOString(),
   trainNumber: data.trainNumber || trainNo,
   trainName: data.trainName || data.train?.name || '',
   isLive: Boolean(data.isLive),
   trackingMode: data.trackingMode || null,
   delayMinutes,
   overallDelayMinutes: Number.isFinite(Number(data.delayMinutes)) ? Math.max(0, Number(data.delayMinutes)) : 0,
   platform,
   status: data.status || data.currentLocation?.status || (data.isLive ? 'running' : 'scheduled'),
   currentLocation: data.currentLocation || null,
   nextHalt: data.nextHalt || null,
   toStop: toStop ? {
    stationCode: toStop.stationCode,
    stationName: toStop.stationName,
    scheduledArrival: toStop.scheduledArrival,
    expectedArrival: toStop.expectedArrival,
    actualArrival: toStop.actualArrival,
    delayArrival: toStop.delayArrival ?? null,
    platform: toStop.platform || null,
    status: toStop.status || null
   } : null,
   fromStop: fromStop ? {
    stationCode: fromStop.stationCode,
    stationName: fromStop.stationName,
    scheduledDeparture: fromStop.scheduledDeparture,
    expectedDeparture: fromStop.expectedDeparture,
    actualDeparture: fromStop.actualDeparture,
    delayDeparture: fromStop.delayDeparture ?? null,
    platform: fromStop.platform || null,
    status: fromStop.status || null
   } : null,
   lastUpdatedAt: data.lastUpdatedAt || null,
   quota: resBody._quota || quota
  };
 }

 return {
  rail,
  fetchTrainLiveStatus,
  getQuota: () => quota,
  cacheMs
 };
}
