import express from 'express';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  createDeviceAuthMiddleware,
  createJourneyOwnershipMiddleware,
  createMonitorAuthMiddleware,
  createRateLimiter,
  generateDeviceId,
  generateDeviceSecret,
  hashDeviceSecret,
  isValidFcmToken,
  isValidPlatform,
} from './auth.js';
import { createNotifier, createStore, getAwsStatus } from './aws.js';
import { createFcmClient } from './fcm.js';
import { createRailRadarClient } from './railradar.js';
import { runMonitorCycle } from '../aws/monitor.mjs';

const hhmm = v => { const m = String(v || '').match(/(\d{2}:\d{2})/); return m ? m[1] : null; };
const toMins = v => { const m = hhmm(v); if (!m) return null; const [h, min] = m.split(':').map(Number); return h * 60 + min; };
const addMins = (v, d) => { const t = toMins(v); if (t === null) return null; const m = ((t + Number(d || 0)) % 1440 + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const shiftDate = (iso, days) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

function buildAlertDigest(alertList = []) {
  if (!Array.isArray(alertList) || !alertList.length) {
    return { total: 0, unread: 0, critical: 0, recovered: 0, text: 'No connection risk alerts recorded yet.' };
  }
  const unread = alertList.filter(a => !a.read).length;
  const critical = alertList.filter(a => ['MISSED', 'HIGH RISK', 'delay-surge'].includes(a.kind) || ['MISSED', 'HIGH RISK'].includes(a.level)).length;
  const moderate = alertList.filter(a => a.kind === 'moderate' || a.level === 'MODERATE').length;
  const recovered = alertList.filter(a => a.kind === 'recovered').length;
  const latest = alertList[0];
  const parts = [];
  if (critical) parts.push(`${critical} critical`);
  if (moderate) parts.push(`${moderate} moderate`);
  if (recovered) parts.push(`${recovered} recovered`);
  const trend = latest?.kind === 'recovered'
    ? 'Latest update shows your connection improving.'
    : ['missed', 'high-risk', 'delay-surge'].includes(latest?.kind)
      ? 'Latest alert shows worsening connection pressure.'
      : 'Latest alert reflects a tighter transfer window.';
  return {
    total: alertList.length,
    unread,
    critical,
    moderate,
    recovered,
    text: `${alertList.length} alert${alertList.length === 1 ? '' : 's'} (${parts.join(', ') || 'logged'}). Latest: ${latest?.title || 'Status change'}${latest?.body ? ` — ${latest.body}` : ''} ${trend}`.trim(),
  };
}

function buildLocalAssistantReply({ mode = 'briefing', question = '', journey = {}, riskSummary = {}, statusData = null, weather = null, alternatives = null, alerts: alertList = [] }) {
  const safeJourney = journey || {};
  const legs = Array.isArray(safeJourney.legs) ? safeJourney.legs : [];
  const leg0 = legs[0] || {}, leg1 = legs[1] || null;
  const worst = riskSummary?.worst || { level: 'LOW', slack: null, actual: null, text: 'Monitoring your itinerary.' };
  if (!legs.length && mode !== 'alerts') {
    return {
      provider: 'smart-local',
      headline: 'No active journey yet',
      summary: 'Track a 5-digit Indian Railways train number or plan a route in Find & track trains to get live delay risk, weather, and backup train briefings.',
      alertSummary: buildAlertDigest(alertList).text,
      actions: [{ label: 'Open alert log', type: 'open-alerts' }],
    };
  }
  const digest = buildAlertDigest(alertList);
  const delay0 = Number(leg0.delay || 0);
  const topAlt = alternatives?.alternatives?.[0] || null;
  const actions = [];
  if (legs.length > 1 && ['HIGH RISK', 'MISSED'].includes(worst.level)) actions.push({ label: 'Find backup trains', type: 'find-backups' });
  if (alertList.length > 0) actions.push({ label: 'Open alert log', type: 'open-alerts' });
  actions.push({ label: 'Refresh live status', type: 'refresh-status' });
  if (weather?.isFog && legs.length > 1 && worst.level !== 'LOW') actions.push({ label: 'Add +3m fog buffer', type: 'bump-buffer' });

  const weatherClause = weather?.available
    ? (weather.isFog
      ? ` Fog/low visibility (${weather.visibility ?? '—'} km) is reported near ${weather.location || leg0.from}; allow extra time on foot.`
      : weather.severity === 'caution'
        ? ` ${weather.condition} is reported near ${weather.location || leg0.from}; keep outdoor transfer buffer handy.`
        : ` Local weather near ${weather.location || leg0.from} looks clear.`)
    : '';

  const altClause = topAlt
    ? ` Best backup seen: ${topAlt.trainNumber} (${topAlt.expectedDeparture || topAlt.departure} → ${topAlt.arrival}, ${topAlt.waitMinutes != null ? `${topAlt.waitMinutes}m after arrival` : 'later departure'}).`
    : '';

  const liveClause = statusData?.available && statusData.currentLocation?.stationName
    ? ` ${leg0.train || 'Lead train'} was last reported near ${statusData.currentLocation.stationName} (${delay0 > 0 ? `+${delay0}m late` : 'on time'}).`
    : (delay0 > 0 ? ` ${leg0.train || 'Your first train'} currently has a +${delay0}m delay.` : ` ${leg0.train || 'Your first train'} is currently showing on time.`);

  if (mode === 'alerts') {
    const headline = alertList.length === 0
      ? 'No risk alerts to summarize'
      : digest.critical > 0
        ? `${digest.critical} critical alert${digest.critical === 1 ? '' : 's'} across ${alertList.length} update${alertList.length === 1 ? '' : 's'}`
        : `${alertList.length} connection update${alertList.length === 1 ? '' : 's'} summarized`;
    return {
      provider: 'smart-local',
      headline,
      summary: `${digest.text}${legs.length > 1 ? ` Current connection status: ${worst.level}${worst.actual != null ? ` (${worst.actual} min to change vs ${journey.buffer || 8} min buffer)` : ''}.` : ''}${altClause}`,
      alertSummary: digest.text,
      actions: actions.slice(0, 3),
    };
  }

  if (mode === 'chat' && question.trim()) {
    const q = question.toLowerCase();
    const extraDelayMatch = q.match(/(?:\+\s*)?(\d+)\s*(?:m|min|mins|minute|minutes)\b/);
    if ((q.includes('what if') || q.includes('if ') || q.includes('slip') || q.includes('grow') || q.includes('delay')) && extraDelayMatch && leg1) {
      const added = Number(extraDelayMatch[1] || 10);
      const baseActual = worst.actual != null ? worst.actual : 0;
      const simActual = baseActual - added;
      const simSlack = simActual - Number(journey.buffer || 8);
      const simState = simActual <= 0 ? `MISSED by ${Math.abs(simActual)} min` : simSlack < Math.max(2, Math.ceil((journey.buffer || 8) * 0.3)) ? `HIGH RISK (${simActual} min left)` : `manageable (${simActual} min left)`;
      return {
        provider: 'smart-local',
        headline: `Scenario: +${added}m additional delay`,
        summary: `If ${leg0.train || 'your incoming train'} slips another ${added} min (to +${delay0 + added}m total), your transfer at ${leg1.from} becomes ${simState}.${altClause}`,
        alertSummary: digest.text,
        actions: actions.slice(0, 3),
      };
    }
    if (q.includes('make') || q.includes('connection') || q.includes('transfer') || q.includes('catch')) {
      return {
        provider: 'smart-local',
        headline: worst.level === 'MISSED' ? `Likely missed at ${leg1?.from || 'transfer'}` : `${worst.level} transfer at ${leg1?.from || 'transfer'}`,
        summary: `${worst.text}${liveClause}${weatherClause}${altClause}`.trim(),
        alertSummary: digest.text,
        actions: actions.slice(0, 3),
      };
    }
    if (q.includes('weather') || q.includes('fog') || q.includes('visibility') || q.includes('rain')) {
      return {
        provider: 'smart-local',
        headline: weather?.available ? `Weather near ${weather.location || leg0.from}` : 'Weather status',
        summary: weather?.available ? `${weather.summary} (${weather.visibility != null ? `visibility ${weather.visibility} km, ` : ''}${weather.temperatureC != null ? `${Math.round(weather.temperatureC)}°C` : ''}). ${weather.advisory}` : 'Weather data is not available for this station yet.',
        alertSummary: digest.text,
        actions: actions.slice(0, 3),
      };
    }
    if (q.includes('alert') || q.includes('notif') || q.includes('summary') || q.includes('happened')) {
      return {
        provider: 'smart-local',
        headline: 'Recent alert summary',
        summary: digest.text,
        alertSummary: digest.text,
        actions: actions.slice(0, 3),
      };
    }
    if (q.includes('backup') || q.includes('alternative') || q.includes('miss') || q.includes('next train')) {
      return {
        provider: 'smart-local',
        headline: topAlt ? `Top backup: ${topAlt.trainNumber}` : 'Backup options',
        summary: topAlt
          ? `${topAlt.trainNumber} (${topAlt.trainName}) departs ${topAlt.fromCode} at ${topAlt.expectedDeparture || topAlt.departure} and arrives ${topAlt.toCode} at ${topAlt.arrival} (${topAlt.waitMinutes} min after your expected arrival, ${topAlt.meetsBuffer ? 'fits your buffer' : 'tight transfer'}).`
          : (legs.length > 1 ? 'No backup trains are loaded yet—click "Find backup trains" to search live later departures on this segment.' : 'You are on a direct leg; use "Find backups" to look for other departures on this route.'),
        alertSummary: digest.text,
        actions: actions.slice(0, 3),
      };
    }
  }

  const headline = legs.length <= 1
    ? (delay0 > 0 ? `Running +${delay0}m late on direct trip` : 'Direct trip on schedule')
    : worst.level === 'MISSED'
      ? `Connection likely missed at ${leg1?.from || 'transfer'}`
      : worst.level === 'HIGH RISK'
        ? `Tight ${worst.actual}m transfer at ${leg1?.from || 'transfer'}`
        : worst.level === 'MODERATE'
          ? `Watch transfer window at ${leg1?.from || 'transfer'}`
          : `Connection looks safe (${worst.actual ?? '—'}m window)`;

  const summary = `${worst.text}${liveClause}${weatherClause}${altClause}`.trim();
  return {
    provider: 'smart-local',
    headline,
    summary,
    alertSummary: digest.text,
    actions: actions.slice(0, 3),
  };
}

function extractInteractionText(body) {
  if (typeof body?.output_text === 'string' && body.output_text.trim()) return body.output_text.trim();
  const steps = Array.isArray(body?.steps) ? body.steps : [];
  const modelSteps = steps.filter(s => s?.type === 'model_output');
  const last = modelSteps.at(-1);
  if (!last || !Array.isArray(last.content)) return '';
  return last.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n').trim();
}

export function createApp({
  store = createStore(),
  notifier = createNotifier(),
  fcm = createFcmClient(),
  railClient = createRailRadarClient(),
  devicePepper = process.env.DEVICE_SECRET_PEPPER || '',
  getMonitorSecret = () => process.env.MONITOR_TRIGGER_SECRET || '',
} = {}) {
  const appInstance = express();
  const corsOrigins = new Set(
    (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:8100,capacitor://localhost,http://localhost,https://localhost')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean)
  );

  appInstance.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && corsOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Device-Id,X-Monitor-Secret');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  appInstance.use(express.json({ limit: '64kb' }));

  const { rail, fetchTrainLiveStatus, cacheMs } = railClient;
  const weatherCache = new Map(), weatherPlaces = new Map(), assistantCache = new Map();
  const route = (fn, source = 'railradar') => (req, res) =>
    Promise.resolve(fn(req, res)).catch(e =>
      res.status(e.status || 502).json({ error: e.message, details: e.details || null, source, quota: railClient.getQuota() })
    );

  const requireDeviceAuth = createDeviceAuthMiddleware({ store, pepper: devicePepper, required: true });
  const optionalDeviceAuth = createDeviceAuthMiddleware({ store, pepper: devicePepper, required: false });
  const requireJourneyOwner = createJourneyOwnershipMiddleware({ store, allowCreate: false, idSource: 'params' });
  const requireJourneyOwnerOrCreate = createJourneyOwnershipMiddleware({ store, allowCreate: true, idSource: 'params' });
  const requireBodyJourneyOwner = createJourneyOwnershipMiddleware({ store, allowCreate: false, idSource: 'body' });
  const requireMonitorAuth = createMonitorAuthMiddleware({ getSecret: getMonitorSecret });

  const registerRateLimit = createRateLimiter({ store, windowMs: 60000, maxRequests: 15, keyPrefix: 'dev-reg', keyFn: req => req.ip || 'unknown' });
  const deviceWriteRateLimit = createRateLimiter({ store, windowMs: 60000, maxRequests: 40, keyPrefix: 'dev-write' });
  const alertNotifyRateLimit = createRateLimiter({ store, windowMs: 3600000, maxRequests: 12, keyPrefix: 'alert-notify' });
  const monitorRateLimit = createRateLimiter({ store, windowMs: 60000, maxRequests: 6, keyPrefix: 'monitor', keyFn: req => req.ip || 'unknown' });

  appInstance.get('/api/health', (_req, res) => {
    const awsStatus = getAwsStatus();
    res.json({
      ok: true,
      provider: process.env.RAILRADAR_API_KEY ? 'railradar' : 'unconfigured',
      cacheMs,
      quota: railClient.getQuota(),
      storeMode: store.mode,
      fcmConfigured: Boolean(fcm.configured),
      aws: { ...awsStatus, fcmConfigured: Boolean(fcm.configured) },
    });
  });

  appInstance.post(
    '/api/devices/register',
    registerRateLimit,
    optionalDeviceAuth,
    route(async (req, res) => {
      const body = req.body || {};
      const platform = String(body.platform || 'web').trim().toLowerCase();
      if (!isValidPlatform(platform)) {
        return res.status(400).json({ error: 'platform must be one of android, ios, or web.' });
      }

      const hasTokenField = body.fcmToken !== undefined && body.fcmToken !== null && String(body.fcmToken).trim() !== '';
      const fcmToken = hasTokenField ? String(body.fcmToken).trim() : '';
      if (hasTokenField && !isValidFcmToken(fcmToken)) {
        return res.status(400).json({ error: 'Invalid FCM token format.' });
      }

      // Existing authenticated device updating/refreshing its token
      if (req.deviceAuth) {
        const pushEnabled = body.pushEnabled !== undefined ? Boolean(body.pushEnabled) : undefined;
        const updated = await store.updateDeviceToken({
          deviceId: req.deviceAuth.deviceId,
          platform,
          fcmToken: body.fcmToken !== undefined ? fcmToken : undefined,
          pushEnabled,
        });
        if (!updated) {
          return res.status(401).json({ error: 'Unknown or revoked device credentials.' });
        }
        return res.json({
          registered: true,
          deviceId: updated.deviceId,
          fcmConfigured: Boolean(fcm.configured),
          pushActive: Boolean(updated.pushEnabled && fcm.configured),
          device: updated,
        });
      }

      // Reject attempts to supply a client-chosen deviceId without valid authentication
      if (body.deviceId !== undefined) {
        return res.status(401).json({ error: 'Cannot register or claim an explicit deviceId without authentication.' });
      }

      const deviceId = generateDeviceId();
      const deviceSecret = generateDeviceSecret();
      const { secretHash, secretSalt } = await hashDeviceSecret(deviceSecret, { pepper: devicePepper });
      const pushEnabled = body.pushEnabled !== undefined ? Boolean(body.pushEnabled && fcmToken) : Boolean(fcmToken);

      const device = await store.registerDevice({
        deviceId,
        platform,
        fcmToken,
        secretHash,
        secretSalt,
        pushEnabled,
      });

      return res.status(201).json({
        registered: true,
        deviceId,
        deviceSecret,
        fcmConfigured: Boolean(fcm.configured),
        pushActive: Boolean(device.pushEnabled && fcm.configured),
        device,
      });
    }, 'auth')
  );

  appInstance.post(
    '/api/devices/unregister',
    requireDeviceAuth,
    deviceWriteRateLimit,
    route(async (req, res) => {
      const deviceId = req.deviceAuth.deviceId;
      const updated = await store.invalidateDeviceToken(deviceId, 'USER_UNREGISTERED', { clearToken: true });
      const journeyId = String(req.body?.journeyId || '').trim();
      if (journeyId) {
        const journey = await store.getJourney(journeyId);
        if (journey?.ownerDeviceId === deviceId) {
          await store.unbindJourneyDevice(journeyId, deviceId);
        }
      }
      res.json({ unregistered: true, device: updated });
    }, 'auth')
  );

  appInstance.get('/api/status', route(async (req, res) => res.json(await fetchTrainLiveStatus({ train: req.query.train, fromCode: req.query.fromCode, toCode: req.query.toCode, bypassCache: req.query.fresh === '1' }))));
  appInstance.get('/api/stations', route(async (req, res) => res.json(await rail('/lookup/search/stations', { query: { q: String(req.query.q || '').slice(0, 100), limit: 10 } }))));
  appInstance.get('/api/trains/between/:from/:to', route(async (req, res) => res.json(await rail(`/trains/between/${encodeURIComponent(req.params.from)}/${encodeURIComponent(req.params.to)}`, { query: { date: req.query.date, live: req.query.live || 'true', byCity: req.query.byCity } }))));
  appInstance.get('/api/trains/:number/live', route(async (req, res) => res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/live`, { query: { authoritative: req.query.authoritative || 'true' } }))));
  appInstance.get('/api/trains/:number/schedule', route(async (req, res) => res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}`))));
  appInstance.get('/api/trains/:number/route', route(async (req, res) => res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/route`))));
  appInstance.get('/api/trains/:number/coaches', route(async (req, res) => res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/coaches`))));
  appInstance.get('/api/stations/:code/live', route(async (req, res) => res.json(await rail(`/stations/${encodeURIComponent(req.params.code)}/live`, { query: { hours: req.query.hours || 4 } }))));
  appInstance.get('/api/stations/:code/trains', route(async (req, res) => res.json(await rail(`/stations/${encodeURIComponent(req.params.code)}/trains`))));
  appInstance.post('/api/journeys/plan', route(async (req, res) => res.json(await rail('/journeys/plan', { method: 'POST', body: req.body }))));

  async function resolveStationCode(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (s.includes(' · ')) { const code = s.split(' · ')[0].trim().toUpperCase(); if (/^[A-Z0-9]{1,5}$/.test(code)) return code; }
    if (/^[A-Z0-9]{1,5}$/i.test(s) && !s.includes(' ')) return s.toUpperCase();
    const res = await rail('/lookup/search/stations', { query: { q: s.slice(0, 100), limit: 5 }, cacheMsOverride: 1800000 });
    const list = res.data || [];
    const exact = list.find(x => x.code?.toUpperCase() === s.toUpperCase() || x.name?.toLowerCase() === s.toLowerCase());
    return (exact || list[0])?.code || null;
  }

  appInstance.get('/api/alternatives', route(async (req, res) => {
    if (!process.env.RAILRADAR_API_KEY) return res.json({ available: false, source: 'unconfigured', message: 'RailRadar API key is not configured.', alternatives: [] });
    const rawFrom = String(req.query.from || '').trim(), rawTo = String(req.query.to || '').trim();
    const excludeTrain = String(req.query.excludeTrain || '').trim();
    const hasExplicitCodes = Boolean(req.query.fromCode && req.query.toCode);
    if (!hasExplicitCodes && excludeTrain && !/^\d{5}$/.test(excludeTrain)) {
      return res.json({ available: false, source: 'demo', message: 'Alternative search works with Indian Railways routes. Plan a route in Find & track trains to see live backups.', alternatives: [] });
    }
    const fromCode = req.query.fromCode ? String(req.query.fromCode).trim().toUpperCase() : await resolveStationCode(rawFrom);
    const toCode = req.query.toCode ? String(req.query.toCode).trim().toUpperCase() : await resolveStationCode(rawTo);
    if (!fromCode || !toCode) {
      return res.json({ available: false, source: 'unmatched', message: 'Could not match both stations to Indian Railways station codes.', alternatives: [] });
    }
    const baseDate = String(req.query.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const isNextDay = req.query.nextDay === '1';
    const queryDate = isNextDay ? shiftDate(baseDate, 1) : baseDate;
    const after = hhmm(req.query.after);
    const afterMins = toMins(after);
    const buffer = Math.max(0, Number(req.query.buffer || 8));
    const resBody = await rail(`/trains/between/${encodeURIComponent(fromCode)}/${encodeURIComponent(toCode)}`, { query: { date: queryDate, live: 'true' }, bypassCache: req.query.fresh === '1', cacheMsOverride: 600000 });
    const data = resBody.data || {};
    const rawTrains = Array.isArray(data.trains) ? data.trains : [];
    const mapped = rawTrains.filter(t => String(t.train?.number || '') !== excludeTrain).map(t => {
      const dep = hhmm(t.from?.departure) || '00:00';
      const arr = hhmm(t.to?.arrival) || '00:00';
      const delay = Math.max(0, Number(t.live?.delayMinutes || 0));
      const expDep = hhmm(t.live?.expectedArrivalTime) || addMins(dep, delay) || dep;
      const expDepMins = toMins(expDep);
      let waitMinutes = null;
      if (afterMins !== null && expDepMins !== null) {
        waitMinutes = isNextDay ? (expDepMins - afterMins + 1440) : (expDepMins - afterMins);
      }
      return {
        trainNumber: String(t.train?.number || ''),
        trainName: t.train?.name || '',
        trainType: t.train?.type || 'Indian Railways',
        fromCode: t.from?.code || fromCode,
        fromName: t.from?.name || rawFrom,
        toCode: t.to?.code || toCode,
        toName: t.to?.name || rawTo,
        departure: dep,
        expectedDeparture: expDep,
        arrival: arr,
        durationMinutes: Number(t.duration || 0),
        delayMinutes: delay,
        platform: t.live?.platform || '',
        waitMinutes,
        meetsBuffer: waitMinutes === null ? true : waitMinutes >= buffer,
        liveType: t.live?.type || null,
      };
    }).filter(x => x.waitMinutes === null || x.waitMinutes >= 0);
    mapped.sort((a, b) => Number(b.meetsBuffer) - Number(a.meetsBuffer) || (a.waitMinutes ?? 0) - (b.waitMinutes ?? 0) || (a.durationMinutes || 9999) - (b.durationMinutes || 9999));
    res.json({
      available: true,
      source: 'railradar',
      from: data.from || { code: fromCode, name: rawFrom },
      to: data.to || { code: toCode, name: rawTo },
      date: queryDate,
      nextDay: isNextDay,
      totalFound: rawTrains.length,
      alternatives: mapped.slice(0, 5),
      cached: Boolean(resBody._cached),
      quota: resBody._quota || railClient.getQuota(),
    });
  }));

  appInstance.get('/api/weather', route(async (req, res) => {
    const station = String(req.query.station || '').trim().slice(0, 120);
    if (!station) return res.status(400).json({ available: false, error: 'A station name is required.' });
    if (!process.env.OPENWEATHER_API_KEY) return res.status(503).json({ available: false, source: 'unconfigured', error: 'OpenWeather API key is not configured.' });
    const cacheKey = station.toLocaleLowerCase(); const old = weatherCache.get(cacheKey);
    if (old && Date.now() - old.cachedAt < 600000) return res.json({ ...old.data, cached: true });
    let place = weatherPlaces.get(cacheKey);
    if (!place) {
      const q = station.includes(' · ') ? station.split(' · ').slice(1).join(' · ').trim() : station;
      const geoUrl = new URL('https://api.openweathermap.org/geo/1.0/direct'); geoUrl.searchParams.set('q', `${q},IN`); geoUrl.searchParams.set('limit', '1'); geoUrl.searchParams.set('appid', process.env.OPENWEATHER_API_KEY);
      const gr = await fetch(geoUrl, { signal: AbortSignal.timeout(10000) }); if (!gr.ok) { const e = new Error(gr.status === 401 ? 'OpenWeather rejected the API key. Check that the key is active.' : `OpenWeather geocoding failed (${gr.status}).`); e.status = gr.status === 401 ? 503 : 502; throw e; }
      const matches = await gr.json(); place = matches?.[0]; if (!place) return res.status(404).json({ available: false, source: 'openweather', station, error: 'Could not locate this station for weather lookup.' }); weatherPlaces.set(cacheKey, place);
    }
    const weatherUrl = new URL('https://api.openweathermap.org/data/2.5/weather'); weatherUrl.searchParams.set('lat', place.lat); weatherUrl.searchParams.set('lon', place.lon); weatherUrl.searchParams.set('units', 'metric'); weatherUrl.searchParams.set('appid', process.env.OPENWEATHER_API_KEY);
    const wr = await fetch(weatherUrl, { signal: AbortSignal.timeout(10000) }); if (!wr.ok) { const e = new Error(wr.status === 401 ? 'OpenWeather rejected the API key. Check that the key is active.' : `OpenWeather current-weather request failed (${wr.status}).`); e.status = wr.status === 401 ? 503 : 502; throw e; }
    const raw = await wr.json(), condition = raw.weather?.[0], visibilityKm = raw.visibility == null ? null : Number((raw.visibility / 1000).toFixed(1));
    const isFog = [701, 711, 721, 731, 741].includes(condition?.id), poorVisibility = visibilityKm !== null && visibilityKm <= 2;
    const severity = visibilityKm !== null && visibilityKm <= 0.5 ? 'high' : isFog ? 'moderate' : poorVisibility ? 'caution' : ['Thunderstorm', 'Rain', 'Snow'].includes(condition?.main) ? 'caution' : 'clear';
    let advisory = 'No fog or severe visibility issue reported near this station.';
    if (isFog) advisory = visibilityKm !== null && visibilityKm <= 0.5 ? 'Very low visibility reported nearby. Allow extra time around the station and check railway announcements.' : 'Fog, mist, or haze reported nearby. Allow extra time for outdoor transfers.';
    else if (severity === 'caution') advisory = `${condition.main} reported nearby. Allow extra time for outdoor transfers and check railway announcements.`;
    const data = { available: true, source: 'openweather', station, location: place.name, country: place.country, latitude: place.lat, longitude: place.lon, summary: condition?.description || condition?.main || 'Current conditions', condition: condition?.main || 'Unknown', conditionId: condition?.id ?? null, icon: condition?.icon || null, isFog, poorVisibility, visibility: visibilityKm, temperatureC: raw.main?.temp ?? null, feelsLikeC: raw.main?.feels_like ?? null, humidity: raw.main?.humidity ?? null, windSpeedMs: raw.wind?.speed ?? null, severity, advisory, observedAt: raw.dt ? new Date(raw.dt * 1000).toISOString() : null, updatedAt: new Date().toISOString() };
    weatherCache.set(cacheKey, { cachedAt: Date.now(), data }); res.json(data);
  }, 'openweather'));

  appInstance.get('/api/weather/forecast', route(async (req, res) => {
    const station = String(req.query.station || '').trim().slice(0, 120), date = String(req.query.date || '').trim();
    if (!station) return res.status(400).json({ available: false, error: 'A station name is required.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ available: false, error: 'A journey date is required.' });
    if (!process.env.OPENWEATHER_API_KEY) return res.status(503).json({ available: false, source: 'unconfigured', error: 'OpenWeather API key is not configured.' });
    const key = station.toLocaleLowerCase(); let place = weatherPlaces.get(key);
    if (!place) { const q = station.includes(' · ') ? station.split(' · ').slice(1).join(' · ').trim() : station; const geo = new URL('https://api.openweathermap.org/geo/1.0/direct'); geo.searchParams.set('q', `${q},IN`); geo.searchParams.set('limit', '1'); geo.searchParams.set('appid', process.env.OPENWEATHER_API_KEY); const gr = await fetch(geo, { signal: AbortSignal.timeout(10000) }); if (!gr.ok) throw Object.assign(new Error(`OpenWeather geocoding failed (${gr.status}).`), { status: 502 }); place = (await gr.json())?.[0]; if (!place) return res.status(404).json({ available: false, source: 'openweather', error: 'Could not locate this station for forecast lookup.' }); weatherPlaces.set(key, place); }
    const url = new URL('https://api.openweathermap.org/data/2.5/forecast'); url.searchParams.set('lat', place.lat); url.searchParams.set('lon', place.lon); url.searchParams.set('units', 'metric'); url.searchParams.set('appid', process.env.OPENWEATHER_API_KEY); const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) { const msg = response.status === 401 ? 'OpenWeather rejected the API key.' : response.status === 429 ? 'OpenWeather forecast quota is unavailable.' : 'OpenWeather forecast is unavailable for this account or request.'; return res.status(200).json({ available: false, source: 'openweather', message: msg }); }
    const raw = await response.json(), items = (raw.list || []).filter(x => new Date(x.dt * 1000).toISOString().slice(0, 10) === date).map(x => ({ time: new Date(x.dt * 1000).toISOString(), temperatureC: x.main?.temp ?? null, condition: x.weather?.[0]?.description || 'Unknown', icon: x.weather?.[0]?.icon || null, conditionId: x.weather?.[0]?.id ?? null, visibility: x.visibility == null ? null : Number((x.visibility / 1000).toFixed(1)), windSpeedMs: x.wind?.speed ?? null }));
    res.json({ available: items.length > 0, source: 'openweather', station, date, items, message: items.length ? null : 'Forecast is outside the available forecast window.' });
  }, 'openweather'));

  appInstance.get('/api/journeys', requireDeviceAuth, route(async (req, res) => {
    const journeys = await store.listDeviceJourneys(req.deviceAuth.deviceId);
    res.json({ journeys, storeMode: store.mode });
  }, 'store'));

  appInstance.post('/api/journeys', requireDeviceAuth, deviceWriteRateLimit, route(async (req, res) => {
    const j = req.body;
    if (!j?.source || !j?.destination || !Array.isArray(j.legs) || !j.legs.length) {
      return res.status(400).json({ error: 'source, destination, and at least one leg are required' });
    }
    const requestedId = j.id ? String(j.id).trim() : '';
    if (requestedId) {
      const existing = await store.getJourney(requestedId);
      if (existing && (!existing.ownerDeviceId || existing.ownerDeviceId !== req.deviceAuth.deviceId)) {
        return res.status(403).json({ error: 'Not authorized to access or modify this journey.' });
      }
    }
    const { pushEnabled, ...journeyData } = j;
    const saved = await store.saveJourney({
      ...journeyData,
      ...(requestedId ? { id: requestedId } : {}),
      ownerDeviceId: req.deviceAuth.deviceId,
    });
    if (pushEnabled === true && req.deviceAuth.device.hasFcmToken && req.deviceAuth.device.pushEnabled) {
      await store.bindJourneyDevice(saved.id, req.deviceAuth.deviceId);
    }
    res.status(201).json(saved);
  }, 'store'));

  appInstance.get('/api/journeys/:id', requireDeviceAuth, requireJourneyOwner, route(async (req, res) => {
    res.json(req.existingJourney);
  }, 'store'));

  appInstance.get('/api/journeys/:id/status', requireDeviceAuth, requireJourneyOwner, route(async (req, res) => {
    const s = await store.getTrainStatus(req.params.id);
    s ? res.json(s) : res.status(404).json({ error: 'No stored status snapshot yet' });
  }, 'store'));

  appInstance.put('/api/journeys/:id', requireDeviceAuth, deviceWriteRateLimit, requireJourneyOwnerOrCreate, route(async (req, res) => {
    const j = req.body;
    if (!j?.source || !j?.destination || !Array.isArray(j.legs) || !j.legs.length) {
      return res.status(400).json({ error: 'source, destination, and at least one leg are required' });
    }
    const { pushEnabled, ...journeyData } = j;
    const saved = await store.saveJourney({
      ...journeyData,
      id: req.params.id,
      ownerDeviceId: req.deviceAuth.deviceId,
    });

    if (pushEnabled === false) {
      await store.unbindJourneyDevice(saved.id, req.deviceAuth.deviceId);
    } else if (pushEnabled === true && req.deviceAuth.device.hasFcmToken && req.deviceAuth.device.pushEnabled) {
      await store.bindJourneyDevice(saved.id, req.deviceAuth.deviceId);
    }

    res.json(saved);
  }, 'store'));

  appInstance.put('/api/journeys/:id/push', requireDeviceAuth, deviceWriteRateLimit, requireJourneyOwner, route(async (req, res) => {
    const enabled = req.body?.enabled !== false;
    const journeyId = req.params.id;
    const deviceId = req.deviceAuth.deviceId;

    if (!enabled) {
      await store.unbindJourneyDevice(journeyId, deviceId);
      return res.json({ journeyId, deviceId, subscribed: false, fcmConfigured: Boolean(fcm.configured) });
    }

    if (!req.deviceAuth.device.hasFcmToken || !req.deviceAuth.device.pushEnabled) {
      return res.status(400).json({ error: 'Register an active FCM token before subscribing this journey to push alerts.' });
    }

    await store.bindJourneyDevice(journeyId, deviceId);
    return res.json({ journeyId, deviceId, subscribed: true, fcmConfigured: Boolean(fcm.configured) });
  }, 'store'));

  appInstance.delete('/api/journeys/:id/push', requireDeviceAuth, requireJourneyOwner, route(async (req, res) => {
    await store.unbindJourneyDevice(req.params.id, req.deviceAuth.deviceId);
    res.json({ journeyId: req.params.id, deviceId: req.deviceAuth.deviceId, subscribed: false });
  }, 'store'));

  appInstance.post('/api/alerts', requireDeviceAuth, alertNotifyRateLimit, requireBodyJourneyOwner, route(async (req, res) => {
    const { journeyId, status, message, title, kind, notify, phoneNumber } = req.body || {};
    if (!journeyId || !status) return res.status(400).json({ error: 'journeyId and status are required' });
    const text = String(message || '').slice(0, 500);
    const saved = await store.saveAlert(journeyId, {
      id: randomUUID(),
      journeyId,
      status,
      level: status,
      kind: kind || 'alert',
      title: String(title || status).slice(0, 120),
      body: text,
      message: text,
    });
    let sns = null;
    if (notify) {
      sns = await notifier.sendNotification({
        subject: `RailRelay: ${saved.title}`,
        message: saved.body || saved.title,
        phoneNumber: phoneNumber || req.existingJourney?.passengerPhone || '',
      });
    }
    res.status(201).json({ ...saved, sns });
  }, 'store'));

  appInstance.get('/api/alerts/:id', requireDeviceAuth, requireJourneyOwner, route(async (req, res) => {
    res.json({ alerts: await store.listAlerts(req.params.id), storeMode: store.mode });
  }, 'store'));

  appInstance.post('/api/monitor/run', requireMonitorAuth, monitorRateLimit, route(async (req, res) => {
    res.json(await runMonitorCycle({
      store,
      notifier,
      fcm,
      fetchStatus: params => fetchTrainLiveStatus(params),
      forceAll: Boolean(req.body?.forceAll),
    }));
  }, 'monitor'));

  appInstance.post('/api/assistant', route(async (req, res) => {
    const { mode = 'briefing', question = '', journey = {}, riskSummary = {}, statusData = null, weather = null, alternatives = null, alerts: alertList = [] } = req.body || {};
    const safeMode = ['briefing', 'alerts', 'chat'].includes(mode) ? mode : 'briefing';
    const safeQuestion = String(question || '').trim().slice(0, 300);
    const local = buildLocalAssistantReply({ mode: safeMode, question: safeQuestion, journey, riskSummary, statusData, weather, alternatives, alerts: alertList });
    if (!process.env.GEMINI_API_KEY) return res.json(local);

    const safeJourney = journey || {};
    const context = {
      mode: safeMode,
      question: safeQuestion || undefined,
      route: `${safeJourney.source || ''} -> ${safeJourney.destination || ''} (${safeJourney.date || ''})`,
      bufferMinutes: safeJourney.buffer,
      legs: (safeJourney.legs || []).map(l => ({ train: l.train, from: l.from, to: l.to, dep: l.departure, arr: l.arrival, delayMin: l.delay, platform: l.platform })),
      worstRisk: riskSummary?.worst,
      liveStatus: statusData?.available ? { train: statusData.trainNumber, isLive: statusData.isLive, delayMin: statusData.delayMinutes, location: statusData.currentLocation?.stationName, nextHalt: statusData.nextHalt?.stationName } : null,
      weather: weather?.available ? { summary: weather.summary, isFog: weather.isFog, visibilityKm: weather.visibility, advisory: weather.advisory } : null,
      topAlternatives: (alternatives?.alternatives || []).slice(0, 3).map(a => ({ train: a.trainNumber, name: a.trainName, dep: a.expectedDeparture || a.departure, arr: a.arrival, waitMin: a.waitMinutes, fitsBuffer: a.meetsBuffer })),
      recentAlerts: (alertList || []).slice(0, 8).map(a => ({ level: a.level, kind: a.kind, title: a.title, body: a.body, at: a.createdAt })),
    };
    const cacheKey = safeMode === 'chat' ? null : JSON.stringify(context);
    if (cacheKey) {
      const cached = assistantCache.get(cacheKey);
      if (cached && Date.now() - cached.time < 60000) return res.json({ ...cached.data, cached: true });
    }
    try {
      const model = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';
      const prompt = safeMode === 'chat'
        ? `Answer the traveler's question concisely using ONLY the provided rail data.\nQuestion: ${safeQuestion}\nData: ${JSON.stringify(context)}`
        : safeMode === 'alerts'
          ? `Summarize the traveler's recent risk alerts and what they mean right now using ONLY the provided rail data.\nData: ${JSON.stringify(context)}`
          : `Give a concise, helpful travel briefing (2-3 sentences) and alert digest using ONLY the provided rail data.\nData: ${JSON.stringify(context)}`;
      const systemInstruction = 'You are RailRelay AI Travel Assistant. Ground every train number, time, delay, station, weather, and alert fact strictly in the supplied JSON data. Never invent schedules or platform numbers. Reply ONLY as raw JSON (no markdown fences) with keys: {"headline":"short <=8 word title","summary":"2-3 concise actionable sentences","alertSummary":"1-2 sentence digest of recent alerts"}.';
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json', 'Api-Revision': '2026-05-20' },
        body: JSON.stringify({ model, system_instruction: systemInstruction, input: prompt, store: false, generation_config: { max_output_tokens: 450 } }),
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) throw new Error(`Gemini HTTP ${r.status}`);
      const body = await r.json();
      const rawText = extractInteractionText(body);
      if (!rawText) throw new Error('Empty Gemini response');
      const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/, '').trim();
      let parsed = null;
      try { parsed = JSON.parse(cleaned); } catch {}
      const result = {
        provider: 'gemini',
        model,
        headline: parsed?.headline || local.headline,
        summary: parsed?.summary || cleaned,
        alertSummary: parsed?.alertSummary || local.alertSummary,
        actions: local.actions,
      };
      if (cacheKey) assistantCache.set(cacheKey, { time: Date.now(), data: result });
      return res.json(result);
    } catch {
      return res.json(local);
    }
  }, 'assistant'));

  return appInstance;
}

export const app = createApp();

const isEntrypoint = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isEntrypoint && !process.env.AWS_LAMBDA_FUNCTION_NAME && process.env.NODE_ENV !== 'test') {
  const port = Number(process.env.PORT || 4000);
  const storeMode = process.env.DYNAMODB_TABLE ? 'dynamodb' : 'memory';
  const snsReady = Boolean(process.env.SNS_TOPIC_ARN || process.env.SNS_SMS_ENABLED === 'true');
  const fcmReady = createFcmClient().configured;
  app.listen(port, () =>
    console.log(`RailRelay API listening on ${port} (RailRadar: ${process.env.RAILRADAR_API_KEY ? 'ready' : 'unconfigured'}, Store: ${storeMode}, SNS: ${snsReady ? 'ready' : 'unconfigured'}, FCM: ${fcmReady ? 'ready' : 'unconfigured'})`)
  );
}
