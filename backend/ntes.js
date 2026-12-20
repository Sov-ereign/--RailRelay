import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import https from 'node:https';
import { searchLocalStations } from './stations.js';
import { createExpiringCache } from './expiringCache.js';
import { createNominatimQueue } from './nominatimQueue.js';

const NTES_BASE_URL = 'https://enquiry.indianrail.gov.in/crisns/AppServAnd';
const IRCTC_BASE_URL = 'https://www.irctc.co.in';
const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';

const STALE_AFTER_MS = 15 * 60 * 1000;
const NTES_KEY = Buffer.from('8EA4DB2CC1EB3DC5', 'utf8');
const NTES_IV = Buffer.from('7DC5EB3BB4DB6EA8', 'utf8');
const NTES_SECRET = '645fbc1e56e23365f2f3c204ae0899f6';

const ANDROID_UA = 'Dalvik/2.1.0 (Linux; Android 11)';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isValidTrainIdentifier(value) {
  const train = String(value || '').trim();
  return !/[^0-9A-Za-z _/-]/.test(String(value || '')) && train.length >= 1 && train.length <= 20;
}

export function normalizeStationCode(value) {
  if (typeof value !== 'string' || /[^a-zA-Z0-9 ]/.test(value)) return '';
  const code = String(value || '').trim().toUpperCase();
  return /^[A-Z0-9]{1,10}$/.test(code) ? code : '';
}

function createApiError(message, { status = 502, code = 'NTES_ERROR', details = null, traceId = null } = {}) {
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

/** Format YYYY-MM-DD / DD-MM-YYYY / Date into NTES DD-MMM-YYYY (e.g. "02-May-2026"). */
export function formatNtesDate(input) {
  if (!input) {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    const dd = String(ist.getUTCDate()).padStart(2, '0');
    const mmm = MONTHS[ist.getUTCMonth()];
    return `${dd}-${mmm}-${ist.getUTCFullYear()}`;
  }
  const s = String(input).trim();
  if (/^\d{2}-[A-Za-z]{3}-\d{4}$/.test(s)) return s;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}-${MONTHS[Number(m[2]) - 1]}-${m[1]}`;
  m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (m) return `${m[1]}-${MONTHS[Number(m[2]) - 1]}-${m[3]}`;
  const d = new Date(s);
  if (Number.isFinite(d.getTime())) {
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const mmm = MONTHS[d.getUTCMonth()];
    return `${dd}-${mmm}-${d.getUTCFullYear()}`;
  }
  return s;
}

/** Format YYYY-MM-DD / DD-MM-YYYY / DD-MMM-YYYY into IRCTC YYYY-MM-DD. */
export function formatIrctcDate(input) {
  if (!input) {
    const now = new Date();
    const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().slice(0, 10);
  }
  const s = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{2})[-/]([A-Za-z]{3})[-/](\d{4})$/);
  if (m) {
    const idx = MONTHS.findIndex(mon => mon.toLowerCase() === m[2].toLowerCase());
    if (idx >= 0) return `${m[3]}-${String(idx + 1).padStart(2, '0')}-${m[1]}`;
  }
  return s;
}

function parseDelayMinutes(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/on\s*time|right\s*time|^rt$/i.test(text)) return 0;
  const num = Number(text);
  if (Number.isFinite(num)) return num;
  // NTES HH:MM delay format (e.g. "02:24" -> 144 mins)
  const colon = text.match(/^(\d{1,2}):(\d{2})$/);
  if (colon) return Number(colon[1]) * 60 + Number(colon[2]);
  const hm = text.match(/(\d+)\s*h(?:r|rs|our|ours)?(?:\s*(\d+)\s*m(?:in|ins)?)?/i);
  if (hm) return Number(hm[1]) * 60 + Number(hm[2] || 0);
  const mins = text.match(/(\d+)\s*(?:min|mins|minute|minutes|m)\b/i);
  if (mins) return Number(mins[1]);
  return null;
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Pure Node.js port of NTESCrypto from x64vbhv/ntes-client.
 * Wire format:
 *   Request:  MD5(data + secret) # HEX(BASE64(AES-128-CBC(data)))
 *   Response: jsonIn holding optional "<sig>#" + HEX(BASE64(AES-128-CBC(json)))
 */
export function createNtesCrypto({ key = NTES_KEY, iv = NTES_IV, secret = NTES_SECRET } = {}) {
  function encrypt(data) {
    const cipher = createCipheriv('aes-128-cbc', key, iv);
    const encrypted = Buffer.concat([cipher.update(Buffer.from(data, 'utf8')), cipher.final()]);
    const b64 = encrypted.toString('base64');
    return Buffer.from(b64, 'utf8').toString('hex').toUpperCase();
  }

  function decode(enc) {
    if (!enc) throw createApiError('Empty NTES response payload.', { code: 'NTES_CRYPTO_ERROR' });
    const rawEnc = String(enc).includes('#') ? String(enc).split('#', 2)[1] : String(enc);
    try {
      const b64 = Buffer.from(rawEnc, 'hex').toString('utf8');
      const cipherBytes = Buffer.from(b64, 'base64');
      const decipher = createDecipheriv('aes-128-cbc', key, iv);
      const decrypted = Buffer.concat([decipher.update(cipherBytes), decipher.final()]).toString('utf8');
      return safeJsonParse(decrypted);
    } catch (cause) {
      throw createApiError(`NTES decryption failed: ${cause?.message || cause}`, {
        code: 'NTES_CRYPTO_ERROR',
      });
    }
  }

  function hash(data) {
    return createHash('md5').update(`${data}${secret}`, 'utf8').digest('hex').toUpperCase();
  }

  function build(data) {
    if (!data) throw createApiError('Empty NTES request payload.', { code: 'NTES_CRYPTO_ERROR' });
    return `${hash(data)}#${encrypt(data)}`;
  }

  return { encrypt, decode, hash, build };
}

/**
 * POST JSON using legacy TLS cipher list (indianrail.gov.in requires DEFAULT@SECLEVEL=1).
 */
function postLegacyTls(urlString, body, { headers = {}, timeoutMs = 12000 } = {}) {
  const url = new URL(urlString);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...headers,
        },
        ciphers: 'DEFAULT@SECLEVEL=1',
        timeout: timeoutMs,
      },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 502,
            text: async () => Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('NTES request timed out.'), { name: 'TimeoutError' }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function extractNtesAlert(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return data.AlertMsg || data.alertMsg || data.AlertMsgHindi || data.alertMsgHindi || null;
}

function hasMinimumNtesStructure(payload, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const subService = String(payload).match(/[?&]subService=([^&]+)/)?.[1] || String(payload).match(/subService=([^&]+)/)?.[1] || '';
  switch (subService) {
    case 'TrainsAtStationJson':
      return Array.isArray(data.TrainsAtStation);
    case 'TrainBtwStnJson':
      return Array.isArray(data.Trains);
    case 'GetTrainSchedule':
      return Array.isArray(data.stations);
    case 'ShowFullRunJson':
      return ['STNS', 'stations', 'route', 'vStnList', 'LDEL', 'DelayDep', 'DelayArr', 'LastUpdate', 'CurrentStation', 'isArrDSTN', 'TrainNo', 'TrainNumber', 'TrainName', 'TRUNST', 'LUPDFULL', 'LASTUPD', 'LSTN']
        .some(key => Object.hasOwn(data, key));
    case 'GetTrainInstance':
      return Array.isArray(data.vInstanceList);
    case 'TrainExcpInfo':
      return true;
    default:
      return Object.keys(data).length > 0;
  }
}

function normalizeScheduleStop(stop, idx) {
  const code = String(stop?.SC || stop?.StationCode || stop?.stnCode || stop?.stationCode || '').trim().toUpperCase();
  const name = String(stop?.SN || stop?.StationName || stop?.stnName || stop?.stationName || code).trim();
  const sta = stop?.STA || stop?.sta || stop?.scheduledArrival || null;
  const std = stop?.STD || stop?.std || stop?.scheduledDeparture || null;
  const distance = stop?.DIST ?? stop?.Distance ?? stop?.distance ?? null;
  const day = stop?.Day ?? stop?.day ?? null;
  const arrived = Boolean(stop?.ISA);
  const departed = Boolean(stop?.ISD);
  const intermediateStations = Array.isArray(stop?.WTTSTNS)
    ? stop.WTTSTNS.map(w => ({
        code: String(w?.SC || '').trim().toUpperCase(),
        name: String(w?.SN || w?.SC || '').trim(),
        scheduledArrival: w?.STA || null,
        scheduledDeparture: w?.STD || null,
        distance: w?.DIST === null || w?.DIST === undefined || w?.DIST === '' ? null : Number(w.DIST),
      })).filter(w => w.code || w.name)
    : [];
  return {
    sequence: idx + 1,
    stationCode: code,
    stationName: name,
    station: { code, name },
    scheduledArrival: sta && !/^source$/i.test(String(sta)) ? String(sta) : null,
    scheduledDeparture: std && !/^dest/i.test(String(std)) ? String(std) : null,
    arrival: sta && !/^source$/i.test(String(sta)) ? String(sta) : null,
    departure: std && !/^dest/i.test(String(std)) ? String(std) : null,
    distance: distance === null || distance === '' ? null : Number(distance),
    day: day === null || day === '' ? null : Number(day),
    expectedArrival: stop?.ETA || stop?.eta || null,
    expectedDeparture: stop?.ETD || stop?.etd || null,
    actualArrival: stop?.ATA || stop?.ata || null,
    actualDeparture: stop?.ATD || stop?.atd || null,
    delayArrival: parseDelayMinutes(stop?.DARR ?? stop?.DelayArr ?? stop?.delayArr),
    delayDeparture: parseDelayMinutes(stop?.DDEP ?? stop?.DelayDep ?? stop?.delayDep),
    platform: stop?.PF || stop?.PFNO || stop?.Platform || stop?.PFNo || stop?.pfNo || stop?.platform || null,
    status: stop?.Status || stop?.status || (departed ? 'departed' : arrived ? 'arrived' : null),
    intermediateStations,
  };
}

function normalizeLiveStop(stop, idx) {
  return normalizeScheduleStop(stop, idx);
}

/**
 * Pure Node.js NTES + IRCTC reservation chart client.
 */
export function createNtesClient({
  cacheMs = Number(process.env.NTES_CACHE_MS || 180000),
  timeoutMs = Number(process.env.NTES_TIMEOUT_MS || 12000),
  retries = 2,
  postImpl = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  const crypto = createNtesCrypto();
  const cache = createExpiringCache({ maxEntries: 2000, now });
  const scheduleNominatim = createNominatimQueue({ spacingMs: 1000, now });

  async function ntesRequest(payload, { bypassCache = false, cacheMsOverride = null } = {}) {
    const cacheKey = `NTES:${payload}`;
    const cached = cache.get(cacheKey);
    if (!bypassCache && cached && now() - cached.time < (cacheMsOverride || cacheMs)) {
      return { data: cached.data, _cached: true, _cachedAt: cached.time };
    }

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const body = { jsonIn: crypto.build(payload) };
        const res = postImpl
          ? await postImpl(NTES_BASE_URL, body, { headers: { 'User-Agent': ANDROID_UA, charset: 'utf-8' }, timeoutMs })
          : await postLegacyTls(NTES_BASE_URL, body, {
              headers: { 'User-Agent': ANDROID_UA, charset: 'utf-8' },
              timeoutMs,
            });
        const responseStatus = Number(res?.status);
        if (res?.ok === false || (Number.isFinite(responseStatus) && (responseStatus < 200 || responseStatus >= 300))) {
          throw createApiError('NTES provider returned an error response.', {
            status: 502,
            code: 'NTES_PROVIDER_ERROR',
          });
        }
        const text = await res.text();
        if (!text || !text.trim()) {
          throw createApiError('NTES returned an empty response.', { status: 502, code: 'NTES_EMPTY' });
        }
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          throw createApiError('NTES returned invalid JSON.', { status: 502, code: 'INVALID_RESPONSE' });
        }
        const decoded = json && typeof json === 'object' && 'jsonIn' in json ? crypto.decode(json.jsonIn) : json;
        const alertMsg = extractNtesAlert(decoded);
        if (alertMsg) {
          throw createApiError('NTES has no matching data for this request.', { status: 404, code: 'NTES_ALERT' });
        }
        if (!hasMinimumNtesStructure(payload, decoded)) {
          throw createApiError('NTES returned an invalid response structure.', {
            status: 502,
            code: 'INVALID_RESPONSE',
          });
        }
        const timestamp = now();
        cache.set(cacheKey, { time: timestamp, data: decoded }, Math.max(cacheMs, cacheMsOverride || 0));
        return { data: decoded, _cached: false, _cachedAt: timestamp };
      } catch (err) {
        lastError = err;
        // Do not retry explicit server alert errors like "invalid train".
        if (err?.code === 'NTES_ALERT') break;
      }
    }
    const timeout = lastError?.name === 'TimeoutError' || lastError?.name === 'AbortError';
    const knownErrors = {
      NTES_ALERT: { status: 404, message: 'NTES has no matching data for this request.' },
      NTES_EMPTY: { status: 502, message: 'NTES returned an empty response.' },
      NTES_PROVIDER_ERROR: { status: 502, message: 'NTES provider returned an error response.' },
      INVALID_RESPONSE: { status: 502, message: 'NTES returned an invalid response.' },
      NTES_CRYPTO_ERROR: { status: 502, message: 'NTES response could not be decoded.' },
    };
    const known = knownErrors[lastError?.code];
    throw createApiError(
      known?.message || (timeout ? 'NTES request timed out.' : 'Could not reach NTES.'),
      {
        status: known?.status || (timeout ? 504 : 502),
        code: known ? lastError.code : timeout ? 'NETWORK_TIMEOUT' : 'NTES_ERROR',
      }
    );
  }

  // Raw NTES API methods (ported 1:1 from x64vbhv/ntes-client)
  const search = (query, opts) =>
    ntesRequest(`service=TrainRunningMob&subService=FindTrainJson&trainNo=${encodeURIComponent(String(query || '').trim())}`, opts);

  const trainInfo = (trainNo, opts) =>
    ntesRequest(`service=TrainRunningMob&subService=GetTrainInstance&trainNo=${encodeURIComponent(String(trainNo || '').trim())}`, opts);

  const schedule = (trainNo, startDate = '', opts) => {
    const dt = startDate ? formatNtesDate(startDate) : '';
    return ntesRequest(
      `service=TrainRunningMob&subService=GetTrainSchedule&trainNo=${encodeURIComponent(String(trainNo || '').trim())}&startDate=${encodeURIComponent(dt)}`,
      opts
    );
  };

  const stationLive = (stationCode, hours = 2, opts) =>
    ntesRequest(
      `service=TrainRunningMob&subService=TrainsAtStationJson&jStation=${encodeURIComponent(String(stationCode || '').trim().toUpperCase())}&nHr=${Number(hours) || 2}&jToStation=`,
      opts
    );

  const trainsBetween = (fromStation, toStation, trainType = 'XXX', opts) =>
    ntesRequest(
      `service=TrainRunningMob&subService=TrainBtwStnJson&stnFrom=${encodeURIComponent(String(fromStation || '').trim().toUpperCase())}&stnTo=${encodeURIComponent(String(toStation || '').trim().toUpperCase())}&trainType=${encodeURIComponent(trainType || 'XXX')}`,
      opts
    );

  const liveStatus = (trainNo, startDate, opts = {}) =>
    ntesRequest(
      `service=TrainRunningMob&subService=ShowFullRunJson&trainNo=${encodeURIComponent(String(trainNo || '').trim())}&startDate=${encodeURIComponent(formatNtesDate(startDate))}`,
      { ...opts, cacheMsOverride: opts.cacheMsOverride || Math.min(cacheMs, 15000) }
    );

  const exceptions = (trainNo, opts) =>
    ntesRequest(`service=TrainRunningMob&subService=TrainExcpInfo&trainNo=${encodeURIComponent(String(trainNo || '').trim())}`, opts);

  /** Port of irctc_reservation_chart from x64vbhv/ntes-client/ntes/irctc.py */
  async function irctcReservationChart({
    trainNo,
    boardingStation,
    journeyDate,
    includeVacantBerths = false,
    classFilter = null,
    chartType = 2,
  } = {}) {
    if (boardingStation === undefined || boardingStation === null || String(boardingStation).trim() === '') {
      throw createApiError('boardingStation query parameter is required for IRCTC coach composition.', {
        status: 400,
        code: 'BOARDING_STATION_REQUIRED',
      });
    }
    const station = normalizeStationCode(String(boardingStation));
    if (!station) {
      throw createApiError('Enter a valid boarding station code (1–10 letters or numbers).', {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    const jDate = formatIrctcDate(journeyDate);
    const headers = {
      'User-Agent': BROWSER_UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'en-GB,en-IN;q=0.9,en-US;q=0.8,en;q=0.7',
      Origin: IRCTC_BASE_URL,
      Referer: `${IRCTC_BASE_URL}/online-charts/`,
      'Content-Type': 'application/json',
    };

    let compResp;
    try {
      compResp = await fetchImpl(`${IRCTC_BASE_URL}/online-charts/api/trainComposition`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ trainNo: String(trainNo), jDate, boardingStation: station }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw createApiError(
        timeout ? 'IRCTC coach composition request timed out.' : 'IRCTC coach composition service is unavailable.',
        {
          status: timeout ? 504 : 502,
          code: timeout ? 'IRCTC_TIMEOUT' : 'IRCTC_UNAVAILABLE',
        }
      );
    }
    if (!compResp.ok) {
      const upstreamStatus = Number(compResp.status);
      throw createApiError(
        upstreamStatus === 403
          ? 'IRCTC coach composition is currently unavailable.'
          : 'IRCTC coach composition provider returned an error.',
        { status: 502, code: 'IRCTC_ERROR' }
      );
    }
    const comp = await compResp.json().catch(() => null);
    if (!comp || comp.error) {
      throw createApiError(`Chart unavailable for ${trainNo} on ${jDate} from ${station}.`, {
        status: 404,
        code: 'CHART_UNAVAILABLE',
      });
    }

    const result = {
      trainNumber: comp.trainNo || String(trainNo),
      trainName: comp.trainName || '',
      from: comp.from || null,
      to: comp.to || null,
      journeyDate: jDate,
      trainStartDate: comp.trainStartDate || null,
      remote: comp.remote || null,
      nextRemote: comp.nextRemote || null,
      destinationStation: comp.destinationStation || null,
      chartOneDate: comp.chartOneDate || null,
      chartTwoDate: comp.chartTwoDate || null,
      chartStatus: comp.chartStatusResponseDto || null,
      boardingStation: station,
      coaches: Array.isArray(comp.cdd) ? comp.cdd : [],
      composition: Array.isArray(comp.cdd) ? comp.cdd : [],
    };

    if (includeVacantBerths && result.remote && result.from) {
      const seen = new Set();
      const vacantBerths = [];
      for (const c of result.coaches) {
        const cls = c?.classCode;
        if (!cls || (classFilter && !classFilter.includes(cls)) || seen.has(cls)) continue;
        seen.add(cls);
        try {
          const vr = await fetchImpl(`${IRCTC_BASE_URL}/online-charts/api/vacantBerth`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              trainNo: String(trainNo),
              boardingStation: station,
              remoteStation: result.remote,
              trainSourceStation: result.from,
              jDate: comp.trainStartDate || jDate,
              cls,
              chartType,
            }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (vr.ok) vacantBerths.push({ cls, data: await vr.json() });
        } catch {
          // best effort
        }
      }
      result.vacantBerths = vacantBerths;
    }

    return result;
  }

  /** Fast local Indian Railways station lookup with Nominatim fallback for unlisted halts. */
  async function searchStations(query, { limit = 10, cacheMsOverride = null } = {}) {
    const q = String(query || '').trim().slice(0, 100);
    if (!q) return { success: true, data: [], _cached: false, _cachedAt: now() };

    // 1. Instant local match across all ~8,989 Indian Railways stations (<5ms, zero rate limit)
    const local = searchLocalStations(q, limit);
    if (local.length > 0) {
      return { success: true, data: local, _cached: true, _cachedAt: now(), meta: { source: 'local' } };
    }

    const cacheKey = `STN:${q.toLowerCase()}:${limit}`;
    const cached = cache.get(cacheKey);
    if (cached && now() - cached.time < (cacheMsOverride || 24 * 60 * 60 * 1000)) {
      return { success: true, data: cached.data, _cached: true, _cachedAt: cached.time };
    }

    const url = new URL(NOMINATIM_SEARCH_URL);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('q', `${q} railway station`);
    url.searchParams.set('countrycodes', 'in');
    url.searchParams.set('limit', String(Math.min(20, Math.max(1, Number(limit) || 10))));
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('extratags', '1');

    let resp;
    try {
      resp = await scheduleNominatim(() => fetchImpl(url, {
        headers: {
          Accept: 'application/json',
          'Accept-Language': 'en',
          'User-Agent': 'RailRelay/1.0 (Indian Railways station lookup)',
        },
        signal: AbortSignal.timeout(8000),
      }));
    } catch (err) {
      if (local.length > 0) return { success: true, data: local, _cached: true, _cachedAt: now() };
      const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw createApiError(
        timeout ? 'Station lookup request timed out.' : 'Station lookup is temporarily unavailable.',
        { status: timeout ? 504 : 503, code: timeout ? 'STATION_LOOKUP_TIMEOUT' : 'STATION_LOOKUP_ERROR' }
      );
    }
    if (!resp.ok) {
      if (local.length > 0) return { success: true, data: local, _cached: true, _cachedAt: now() };
      throw createApiError('Station lookup is temporarily unavailable.', { status: 503, code: 'STATION_LOOKUP_ERROR' });
    }
    const items = await resp.json().catch(() => []);
    const qUpper = q.toUpperCase();
    const remote = (Array.isArray(items) ? items : []).flatMap(item => {
      const name = String(item?.name || '').trim();
      if (!name || /^(railway\s*station|train\s*station|station|halt|junction)$/i.test(name)) return [];
      const lat = Number(item?.lat);
      const lng = Number(item?.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
      const rawCode = String(item?.extratags?.['IR:stn_code'] || item?.extratags?.['railway:ref'] || '')
        .trim()
        .toUpperCase();
      const code = /^[A-Z0-9]{2,6}$/.test(rawCode) ? rawCode : '';
      if (!code && !item?.address?.city && !item?.address?.town) return [];
      return [{ code, name, lat, lng, latitude: lat, longitude: lng, city: item?.address?.city || item?.address?.town || '' }];
    });
    const seen = new Set(local.map(s => s.code));
    const merged = [...local, ...remote.filter(s => !s.code || !seen.has(s.code))].slice(0, Number(limit) || 10);
    const timestamp = now();
    cache.set(cacheKey, { time: timestamp, data: merged }, Math.max(cacheMsOverride || 0, 24 * 60 * 60 * 1000));
    return { success: true, data: merged, _cached: false, _cachedAt: timestamp };
  }

  async function resolveStartDate(trainNumber, explicitDate, opts) {
    if (explicitDate) return formatNtesDate(explicitDate);
    try {
      const info = await trainInfo(trainNumber, opts);
      const instances = Array.isArray(info.data?.vInstanceList) ? info.data.vInstanceList : [];
      // Prefer a currently running instance (trainStatus === 1 or active position) over "Yet to start"
      const active = instances.find(
        inst => inst?.startDate && (Number(inst.trainStatus) === 1 || /running|departed|arrived|late/i.test(String(inst.trainPosition || '')))
      );
      if (active?.startDate) return formatNtesDate(active.startDate);
      if (instances.length > 0 && instances[0].startDate) {
        return formatNtesDate(instances[0].startDate);
      }
    } catch {
      // Fall back to today's IST date
    }
    return formatNtesDate();
  }

  function normalizeLivePayload(trainNumber, startDate, raw, meta = {}) {
    const data = raw && typeof raw === 'object' ? raw : {};
    const rawStops = Array.isArray(data.STNS)
      ? data.STNS
      : Array.isArray(data.stations)
        ? data.stations
        : Array.isArray(data.route)
          ? data.route
          : Array.isArray(data.vStnList)
            ? data.vStnList
            : [];
    const route = rawStops.map(normalizeLiveStop);
    const delayRaw = data.LDEL ?? data.DelayDep ?? data.delayDep ?? data.DelayArr ?? data.delayArr ?? data.delayMinutes;
    const overallDelay = parseDelayMinutes(delayRaw);
    const statusText = String(data.LUPDFULL || data.LASTUPD || data.LastUpdate || data.trainPosition || data.status || '').trim();
    const currentCode = String(data.LSTN || data.CurrentStation || '').trim().toUpperCase();
    const currentName = String(data.LSTNN || data.CurrentStationName || currentCode).trim();
    const nextCode = String(data.NSTN || data.NextStationCode || '').trim().toUpperCase();
    const nextName = String(data.NSTNN || data.NextStationName || nextCode).trim();
    const nextStopCode = String(data.NPSTN || '').trim().toUpperCase();
    const nextStopName = String(data.NPSTNN || nextStopCode).trim();
    const arrivedDestination = Boolean(data.isArrDSTN);
    const isRunning =
      arrivedDestination ||
      Number(data.TRUNST) === 1 ||
      /departed|arrived|running|late|crossed|started/i.test(statusText) ||
      Boolean(currentCode);
    const lastUpdatedAt = data.lastUpdatedAt || new Date(meta.cachedAt || now()).toISOString();
    const nextHalt = !arrivedDestination && nextCode
      ? {
          stationCode: nextCode,
          stationName: nextName,
        }
      : null;
    const nextStoppage = !arrivedDestination && nextStopCode
      ? {
          stationCode: nextStopCode,
          stationName: nextStopName,
        }
      : null;
    const currentLocation = currentCode
      ? {
          stationCode: currentCode,
          stationName: currentName,
          message: statusText || null,
          delayMinutes: overallDelay,
        }
      : null;

    return {
      trainNumber: String(data.TN || data.TrainNo || data.TrainNumber || trainNumber),
      trainName: String(data.TNM || data.TrainName || ''),
      startDate,
      isLive: isRunning,
      arrivedDestination,
      trackingMode: 'ntes',
      delayMinutes: overallDelay,
      platform: data.Platform || null,
      status: arrivedDestination
        ? 'terminated'
        : /yet to start/i.test(statusText)
          ? 'not-started'
          : statusText || (isRunning ? 'running' : 'scheduled'),
      currentLocation,
      nextHalt,
      nextStoppage,
      route,
      lastUpdatedAt,
    };
  }

  async function fetchTrainLiveStatus({ train, fromCode = '', toCode = '', boardingDate = '', startDate = '', bypassCache = false } = {}) {
    const trainNumber = String(train || '').trim();
    if (!isValidTrainIdentifier(trainNumber)) {
      throw createApiError('Enter a valid train identifier (1–20 letters, numbers, spaces, hyphens, underscores, or slashes).', {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    if (!startDate && boardingDate) {
      const boarding = new Date(String(boardingDate) + 'T00:00:00Z');
      if (!Number.isFinite(boarding.getTime()) || boarding.toISOString().slice(0,10) !== boardingDate) {
        throw createApiError('Invalid boarding date.', { status: 400, code: 'VALIDATION_ERROR' });
      }
      // NTES identifies a run by its origin date, even if boarding after midnight.
      const timetable = await schedule(trainNumber, '', { cacheMsOverride: 86400000 });
      const stops = (timetable.data?.stations || []).map(normalizeScheduleStop);
      const stop = stops.find(s => s.stationCode === normalizeStationCode(fromCode));
      if (!stop || !Number.isInteger(stop.day) || stop.day < 1) {
        throw createApiError('Could not verify the train boarding day.', { status: 502 });
      }
      boarding.setUTCDate(boarding.getUTCDate() - (stop.day - 1));
      startDate = boarding.toISOString().slice(0,10);
    }
    const resolvedDate = await resolveStartDate(trainNumber, startDate, { bypassCache });
    const response = await liveStatus(trainNumber, resolvedDate, { bypassCache });
    const normalized = normalizeLivePayload(trainNumber, resolvedDate, response.data, { cachedAt: response._cachedAt });
    const route = normalized.route;
    const fromUpper = String(fromCode || '').trim().toUpperCase();
    const toUpper = String(toCode || '').trim().toUpperCase();
    const toStop = toUpper ? route.find(stop => stop.stationCode === toUpper) : null;
    const fromStop = fromUpper ? route.find(stop => stop.stationCode === fromUpper) : null;
    const delayMinutes = toStop?.delayArrival ?? toStop?.delayDeparture ?? normalized.delayMinutes;
    const observedAtMs = validTimestamp(normalized.lastUpdatedAt);
    const stale = Boolean(normalized.isLive && observedAtMs && now() - observedAtMs > STALE_AFTER_MS);
    const nextHalt = normalized.nextHalt ? { ...normalized.nextHalt } : null;
    if (nextHalt) {
      const nextStop = route.find(stop => stop.stationCode === nextHalt.stationCode);
      if (nextStop) {
        nextHalt.expectedArrival ||= nextStop.expectedArrival || nextStop.scheduledArrival || null;
        nextHalt.expectedDeparture ||= nextStop.expectedDeparture || nextStop.scheduledDeparture || null;
        nextHalt.platform ||= nextStop.platform || null;
      }
    }

    return {
      available: true,
      source: 'ntes',
      providerSource: 'ntes',
      cached: Boolean(response._cached),
      cachedAt: response._cachedAt ? new Date(response._cachedAt).toISOString() : null,
      trainNumber: normalized.trainNumber,
      trainName: normalized.trainName,
      startDate: normalized.startDate,
      isLive: normalized.isLive,
      stale,
      trackingMode: 'ntes',
      delayMinutes: delayMinutes ?? null,
      overallDelayMinutes: normalized.delayMinutes ?? null,
      platform: toStop?.platform || fromStop?.platform || normalized.platform || '',
      status: normalized.status,
      currentLocation: normalized.currentLocation,
      nextHalt,
      nextStoppage: normalized.nextStoppage || null,
      toStop: toStop || null,
      fromStop: fromStop || null,
      lastUpdatedAt: normalized.lastUpdatedAt,
      quota: null,
    };
  }

  /**
   * Compatibility layer matching the old `rail(path, options)` signature so
   * existing server routes, connectingRoutes.js, and weather.js work seamlessly.
   */
  async function rail(path, options = {}) {
    const cleanPath = String(path || '').split('?')[0];
    const query = options.query || {};
    const opts = { bypassCache: Boolean(options.bypassCache), cacheMsOverride: options.cacheMsOverride || null };

    // 1. Live train status: /trains/:number/live
    let m = cleanPath.match(/^\/trains\/([^/]+)\/live$/);
    if (m) {
      const trainNumber = decodeURIComponent(m[1]);
      const resolvedDate = await resolveStartDate(trainNumber, query.date || query.startDate, opts);
      const res = await liveStatus(trainNumber, resolvedDate, opts);
      const data = normalizeLivePayload(trainNumber, resolvedDate, res.data, { cachedAt: res._cachedAt });
      return { success: true, data, meta: { source: 'ntes', timestamp: data.lastUpdatedAt }, _cached: res._cached, _cachedAt: res._cachedAt, _quota: null };
    }

    // 2. Train route or full schedule: /trains/:number or /trains/:number/route
    m = cleanPath.match(/^\/trains\/([^/]+)(?:\/route)?$/);
    if (m) {
      const trainNumber = decodeURIComponent(m[1]);
      const res = await schedule(trainNumber, query.date || query.startDate || '', opts);
      const raw = res.data || {};
      const stops = (Array.isArray(raw.stations) ? raw.stations : []).map(normalizeScheduleStop);
      return {
        success: true,
        data: {
          trainNumber: String(raw.TrainNumber || raw.TrainNo || trainNumber),
          trainName: String(raw.TrainName || ''),
          travelTime: raw.TravelTime || null,
          daysOfRun: raw.DaysOfRun || null,
          route: stops,
        },
        meta: { source: 'ntes', timestamp: new Date(res._cachedAt).toISOString() },
        _cached: res._cached,
        _cachedAt: res._cachedAt,
        _quota: null,
      };
    }

    // 3. Coach composition via IRCTC online charts: /trains/:number/coaches
    m = cleanPath.match(/^\/trains\/([^/]+)\/coaches$/);
    if (m) {
      const trainNumber = decodeURIComponent(m[1]);
      const data = await irctcReservationChart({
        trainNo: trainNumber,
        boardingStation: query.boardingStation || query.station || '',
        journeyDate: query.date || query.jDate || '',
        includeVacantBerths: query.vacant === '1' || query.vacant === 'true',
      });
      return { success: true, data, meta: { source: 'irctc' }, _cached: false, _cachedAt: now(), _quota: null };
    }

    // 4. Train exceptions: /trains/:number/exceptions
    m = cleanPath.match(/^\/trains\/([^/]+)\/exceptions$/);
    if (m) {
      const trainNumber = decodeURIComponent(m[1]);
      const res = await exceptions(trainNumber, opts);
      return { success: true, data: res.data, meta: { source: 'ntes' }, _cached: res._cached, _cachedAt: res._cachedAt, _quota: null };
    }

    // 5. Trains between stations: /trains/between/:from/:to
    m = cleanPath.match(/^\/trains\/between\/([^/]+)\/([^/]+)$/);
    if (m) {
      const from = decodeURIComponent(m[1]).toUpperCase();
      const to = decodeURIComponent(m[2]).toUpperCase();
      const res = await trainsBetween(from, to, query.trainType || 'XXX', opts);
      const raw = res.data || {};
      const list = Array.isArray(raw.Trains) ? raw.Trains : [];
      const trains = list.map(t => ({
        train: {
          number: String(t.TrainNumber || ''),
          name: String(t.TrainName || ''),
          type: String(t.TrainType || ''),
          category: String(t.TrainTypeDesc || t.TrainType || ''),
          source: { code: String(t.Source || '').toUpperCase() },
          destination: { code: String(t.Destination || '').toUpperCase() },
        },
        from: {
          code: String(t.FromStation || from).toUpperCase(),
          name: String(t.FromStationName || raw.StationFrom || from),
          departure: t.DepTimeFrom || null,
        },
        to: {
          code: String(t.toStation || t.ToStation || to).toUpperCase(),
          name: String(t.ToStationName || raw.StationTo || to),
          arrival: t.ArrTimeTo || null,
        },
        travelTime: t.TravelTime || null,
        daysOfRun: t.DayOfRun || null,
        live: null,
      }));
      return {
        success: true,
        data: {
          from: { code: raw.StationFromCode || from, name: raw.StationFrom || from },
          to: { code: raw.StationToCode || to, name: raw.StationTo || to },
          trains,
          total: raw.TotalTrains ?? trains.length,
        },
        meta: { source: 'ntes', timestamp: new Date(res._cachedAt).toISOString() },
        _cached: res._cached,
        _cachedAt: res._cachedAt,
        _quota: null,
      };
    }

    // 6. Live station board: /stations/:code/live
    m = cleanPath.match(/^\/stations\/([^/]+)\/live$/);
    if (m) {
      const code = decodeURIComponent(m[1]).toUpperCase();
      const hours = Number(query.hours || 4);
      const res = await stationLive(code, hours, opts);
      const raw = res.data || {};
      const list = Array.isArray(raw.TrainsAtStation) ? raw.TrainsAtStation : [];
      const trains = list.map(t => ({
        trainNumber: String(t.TrainNumber || ''),
        trainName: String(t.TrainName || ''),
        train: { number: String(t.TrainNumber || ''), name: String(t.TrainName || '') },
        live: {
          scheduledArrival: t.STA || null,
          scheduledDeparture: t.STD || null,
          expectedArrival: t.ETA || null,
          expectedDeparture: t.ETD || null,
          platform: t.Platform || null,
          delayMinutes: parseDelayMinutes(t.DelayDep ?? t.DelayArr),
          delayArrival: parseDelayMinutes(t.DelayArr),
          delayDeparture: parseDelayMinutes(t.DelayDep),
        },
      }));
      return {
        success: true,
        data: { station: { code, name: code }, trains },
        meta: { source: 'ntes', timestamp: new Date(res._cachedAt).toISOString() },
        _cached: res._cached,
        _cachedAt: res._cachedAt,
        _quota: null,
      };
    }

    // 7. Trains at station: /stations/:code/trains (NTES accepts an 8-hour board for hub discovery)
    m = cleanPath.match(/^\/stations\/([^/]+)\/trains$/);
    if (m) {
      const code = decodeURIComponent(m[1]).toUpperCase();
      const res = await stationLive(code, 8, opts);
      const raw = res.data || {};
      const list = Array.isArray(raw.TrainsAtStation) ? raw.TrainsAtStation : [];
      const trains = list.map(t => ({
        train: {
          number: String(t.TrainNumber || ''),
          name: String(t.TrainName || ''),
          source: { code: String(t.Source || '').toUpperCase(), name: t.SourceName },
          destination: { code: String(t.Destination || '').toUpperCase(), name: t.DestinationName },
        },
        expectedArrival: t.ETA || null,
        expectedDeparture: t.ETD || null,
        platform: t.Platform || null,
      }));
      return {
        success: true,
        data: { station: { code, name: code }, trains },
        meta: { source: 'ntes', timestamp: new Date(res._cachedAt).toISOString() },
        _cached: res._cached,
        _cachedAt: res._cachedAt,
        _quota: null,
      };
    }

    // 8. Station search & coordinates fallback via OpenStreetMap Nominatim
    if (cleanPath === '/lookup/search/stations') {
      return searchStations(query.q, { limit: query.limit || 10, cacheMsOverride: opts.cacheMsOverride });
    }

    // 9. Multi-leg journey plan: NTES has no planner, return direct trains so server.js runs connectingRoutes.js fallback
    if (cleanPath === '/journeys/plan') {
      const body = options.body || {};
      const stops = Array.isArray(body.stops) ? body.stops : [];
      const from = String(stops[0] || '').trim().toUpperCase();
      const to = String(stops[stops.length - 1] || '').trim().toUpperCase();
      let direct = [];
      if (from && to && from !== to) {
        const between = await rail(`/trains/between/${encodeURIComponent(from)}/${encodeURIComponent(to)}`, opts);
        direct = Array.isArray(between?.data?.trains) ? between.data.trains : [];
      }
      return {
        success: true,
        data: {
          segments: [
            {
              from,
              to,
              date: body.date || formatIrctcDate(),
              plan: { from: { code: from, name: from }, to: { code: to, name: to }, direct, itineraries: [], count: direct.length },
            },
          ],
        },
        meta: { source: 'ntes' },
        _cached: false,
        _cachedAt: now(),
        _quota: null,
      };
    }

    throw createApiError(`Unsupported NTES route: ${cleanPath}`, { status: 404, code: 'UNSUPPORTED_ROUTE' });
  }

  return {
    rail,
    fetchTrainLiveStatus,
    search,
    trainInfo,
    schedule,
    stationLive,
    trainsBetween,
    liveStatus,
    exceptions,
    irctcReservationChart,
    searchStations,
    hasApiKey: () => true,
    keyCount: () => 0,
    getQuota: () => null,
    cacheMs,
  };
}
