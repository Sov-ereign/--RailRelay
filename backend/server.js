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
  normalizeIpForRateLimit,
  resolveClientIp,
} from './auth.js';
import { createNotifier, createStore, getAwsStatus } from './aws.js';
import { createFcmClient } from './fcm.js';
import { createNtesClient, isValidTrainIdentifier, normalizeStationCode } from './ntes.js';
import { findFogReroute } from './fogReroute.js';
import { createWeatherClient } from './weather.js';
import { createExpiringCache } from './expiringCache.js';
import { createNominatimQueue } from './nominatimQueue.js';
import {
  filterUpcomingItineraries,
  filterUpcomingTrains,
  findConnectingRoutes,
  getIstNow,
  mergeAndRankConnectingItineraries,
  resolveMinDepartureMinutes,
  shouldRunHubDiscovery,
  serviceOnDate,
} from './connectingRoutes.js';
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
  railClient = createNtesClient(),
  devicePepper = process.env.DEVICE_SECRET_PEPPER || '',
  getMonitorSecret = () => process.env.MONITOR_TRIGGER_SECRET || '',
  trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0),
  rateLimits = {},
} = {}) {
  const appInstance = express();
  if (Number.isInteger(trustProxyHops) && trustProxyHops > 0) {
    appInstance.set('trust proxy', trustProxyHops);
  }
  const corsOrigins = new Set(
    (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:8100,capacitor://localhost,http://localhost,https://localhost')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean)
  );
  const parseLimit = (override, envValue, fallback) => {
    const val = override ?? envValue;
    const n = Number(val);
    return Number.isInteger(n) && n >= 1 ? n : fallback;
  };
  const limitWindowMs = parseLimit(rateLimits.windowMs, process.env.RL_WINDOW_MS, 60000);
  const ipKeyFn = req => normalizeIpForRateLimit(resolveClientIp(req));
  const apiIpRateLimit = createRateLimiter({ store, windowMs: limitWindowMs, maxRequests: parseLimit(rateLimits.apiIpMax, process.env.RL_API_IP_MAX, 120), keyPrefix: 'api-ip', keyFn: ipKeyFn });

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
  // Count API traffic before parsing bodies so malformed payloads share the same IP ceiling.
  appInstance.use('/api', apiIpRateLimit);
  appInstance.use(express.json({ limit: '64kb' }));

  const { rail, fetchTrainLiveStatus, cacheMs } = railClient;
  const weatherClient = createWeatherClient({ rail });
  const assistantCache = createExpiringCache({ maxEntries: 500 });
  const nearbyStationCache = createExpiringCache({ maxEntries: 500 });
  const stationCoordsCache = createExpiringCache({ maxEntries: 1000 });
  const STATION_COORDS_TTL_MS = 24 * 60 * 60 * 1000;
  const scheduleNearbyNominatim = createNominatimQueue({ spacingMs: 1000 });
  const logRouteError = (err, req, status, source) => {
    const method = req?.method || 'UNKNOWN';
    const path = req?.path || req?.url?.split('?')[0] || 'unknown';
    console.error(`[API Error] ${method} ${path} (${source}) -> ${status}:`, err);
  };

  const sendRouteError = (err, req, res, next, source = 'ntes') => {
    if (res.headersSent) return next(err);

    const rawStatus = Number(err?.status ?? err?.statusCode);
    const hasValidStatus = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599;
    const status = hasValidStatus ? rawStatus : 500;
    const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : null;
    const isExplicitlySafe =
      (err?.expose === true && hasValidStatus) ||
      (err?.expose !== false && hasValidStatus && status !== 500 && Boolean(code));

    if (isExplicitlySafe) {
      const fallbackMessage =
        status === 500
          ? 'Internal server error.'
          : status >= 400 && status < 500
            ? 'Invalid request.'
            : 'The upstream request failed.';
      const safeMessage =
        typeof err?.message === 'string' && err.message.trim() ? err.message : fallbackMessage;
      return res.status(status).json({
        error: safeMessage,
        code,
        details: err?.details ?? null,
        traceId: err?.traceId ?? null,
        source,
      });
    }

    logRouteError(err, req, status, source);
    const isClientError = status >= 400 && status < 500;
    const isUpstreamError = status >= 501 && status <= 599;
    return res.status(status).json({
      error: isClientError
        ? 'Invalid request.'
        : isUpstreamError
          ? 'The upstream request failed.'
          : 'Internal server error.',
      code: isClientError
        ? 'BAD_REQUEST'
        : isUpstreamError
          ? 'UPSTREAM_ERROR'
          : 'INTERNAL_ERROR',
      details: null,
      traceId: null,
      source,
    });
  };

  const route = (fn, source = 'ntes') => (req, res, next) =>
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch(err => sendRouteError(err, req, res, next, source));

  const requireDeviceAuth = createDeviceAuthMiddleware({ store, pepper: devicePepper, required: true });
  const optionalDeviceAuth = createDeviceAuthMiddleware({ store, pepper: devicePepper, required: false });
  const requireJourneyOwner = createJourneyOwnershipMiddleware({ store, allowCreate: false, idSource: 'params' });
  const requireJourneyOwnerOrCreate = createJourneyOwnershipMiddleware({ store, allowCreate: true, idSource: 'params' });
  const requireBodyJourneyOwner = createJourneyOwnershipMiddleware({ store, allowCreate: false, idSource: 'body' });
  const requireMonitorAuth = createMonitorAuthMiddleware({ getSecret: getMonitorSecret });

  const when = (predicate, middleware) => (req, res, next) =>
    predicate(req) ? middleware(req, res, next) : next();

  // Shared ceiling across every API route prevents route changes and rotating
  // device IDs from bypassing aggregate per-client request limits.
  const alertIpRateLimit = createRateLimiter({ store, windowMs: 3600000, maxRequests: parseLimit(rateLimits.alertIpMax, process.env.RL_ALERT_IP_MAX, 120), keyPrefix: 'alert-ip', keyFn: ipKeyFn });

  const registerRateLimit = createRateLimiter({ store, windowMs: limitWindowMs, maxRequests: parseLimit(rateLimits.registerMax, process.env.RL_REGISTER_IP_MAX, 15), keyPrefix: 'dev-reg', keyFn: ipKeyFn });
  const deviceWriteRateLimit = createRateLimiter({ store, windowMs: limitWindowMs, maxRequests: parseLimit(rateLimits.deviceWriteMax, process.env.RL_DEVICE_WRITE_MAX, 40), keyPrefix: 'dev-write' });
  const alertNotifyRateLimit = createRateLimiter({ store, windowMs: 3600000, maxRequests: parseLimit(rateLimits.alertNotifyMax, process.env.RL_ALERT_NOTIFY_MAX, 12), keyPrefix: 'alert-notify' });
  const monitorRateLimit = createRateLimiter({ store, windowMs: limitWindowMs, maxRequests: parseLimit(rateLimits.monitorMax, process.env.RL_MONITOR_IP_MAX, 6), keyPrefix: 'monitor', keyFn: ipKeyFn });

  // Dual IP + device limits for paid / high-amplification routes.
  // IP limiter runs BEFORE requireDeviceAuth to block scrypt DoS and rotating-device bypass.
  const assistantWindowMs = parseLimit(rateLimits.assistantWindowMs, process.env.RL_ASSISTANT_WINDOW_MS, limitWindowMs);
  const assistantIpRateLimit = createRateLimiter({ store, windowMs: assistantWindowMs, maxRequests: parseLimit(rateLimits.assistantIpMax, process.env.RL_ASSISTANT_IP_MAX, 20), keyPrefix: 'assistant-ip', keyFn: ipKeyFn });
  const assistantDeviceRateLimit = createRateLimiter({ store, windowMs: assistantWindowMs, maxRequests: parseLimit(rateLimits.assistantDeviceMax, process.env.RL_ASSISTANT_DEVICE_MAX, 10), keyPrefix: 'assistant-dev' });

  const coordsWindowMs = parseLimit(rateLimits.coordsWindowMs, process.env.RL_COORDS_WINDOW_MS, limitWindowMs);
  const coordsIpRateLimit = createRateLimiter({ store, windowMs: coordsWindowMs, maxRequests: parseLimit(rateLimits.coordsIpMax, process.env.RL_COORDS_IP_MAX, 20), keyPrefix: 'coords-ip', keyFn: ipKeyFn });
  const coordsDeviceRateLimit = createRateLimiter({ store, windowMs: coordsWindowMs, maxRequests: parseLimit(rateLimits.coordsDeviceMax, process.env.RL_COORDS_DEVICE_MAX, 10), keyPrefix: 'coords-dev' });

  const planWindowMs = parseLimit(rateLimits.planWindowMs, process.env.RL_PLAN_WINDOW_MS, limitWindowMs);
  const planIpRateLimit = createRateLimiter({ store, windowMs: planWindowMs, maxRequests: parseLimit(rateLimits.planIpMax, process.env.RL_PLAN_IP_MAX, 20), keyPrefix: 'plan-ip', keyFn: ipKeyFn });
  const planDeviceRateLimit = createRateLimiter({ store, windowMs: planWindowMs, maxRequests: parseLimit(rateLimits.planDeviceMax, process.env.RL_PLAN_DEVICE_MAX, 12), keyPrefix: 'plan-dev' });

  const fogWindowMs = parseLimit(rateLimits.fogWindowMs, process.env.RL_FOG_WINDOW_MS, limitWindowMs);
  const fogIpRateLimit = createRateLimiter({ store, windowMs: fogWindowMs, maxRequests: parseLimit(rateLimits.fogIpMax, process.env.RL_FOG_IP_MAX, 12), keyPrefix: 'fog-ip', keyFn: ipKeyFn });
  const fogDeviceRateLimit = createRateLimiter({ store, windowMs: fogWindowMs, maxRequests: parseLimit(rateLimits.fogDeviceMax, process.env.RL_FOG_DEVICE_MAX, 6), keyPrefix: 'fog-device' });

  const nearbyWindowMs = parseLimit(rateLimits.nearbyWindowMs, process.env.RL_NEARBY_WINDOW_MS, limitWindowMs);
  const nearbyIpRateLimit = createRateLimiter({ store, windowMs: nearbyWindowMs, maxRequests: parseLimit(rateLimits.nearbyIpMax, process.env.RL_NEARBY_IP_MAX, 20), keyPrefix: 'nearby-ip', keyFn: ipKeyFn });
  const nearbyDeviceRateLimit = createRateLimiter({ store, windowMs: nearbyWindowMs, maxRequests: parseLimit(rateLimits.nearbyDeviceMax, process.env.RL_NEARBY_DEVICE_MAX, 10), keyPrefix: 'nearby-dev' });

  // Strict IP-keyed limit for cache-bypass flags (`fresh=1`, `authoritative=true`).
  const cacheBypassWindowMs = parseLimit(rateLimits.cacheBypassWindowMs, process.env.RL_CACHE_BYPASS_WINDOW_MS, limitWindowMs);
  const cacheBypassIpRateLimit = createRateLimiter({ store, windowMs: cacheBypassWindowMs, maxRequests: parseLimit(rateLimits.cacheBypassIpMax, process.env.RL_CACHE_BYPASS_IP_MAX, 10), keyPrefix: 'cache-bypass-ip', keyFn: ipKeyFn });
  const limitFreshBypass = when(req => req.query.fresh === '1', cacheBypassIpRateLimit);
  const limitAuthoritativeBypass = when(req => req.query.authoritative === 'true', cacheBypassIpRateLimit);

  appInstance.get('/api/health', (_req, res) => {
    const awsStatus = getAwsStatus();
    const hasRailKey = typeof railClient.hasApiKey === 'function' ? railClient.hasApiKey() : true;
    res.json({
      ok: true,
      provider: hasRailKey ? 'ntes' : 'unconfigured',
      weatherProvider: 'open-meteo',
      cacheMs,
      quota: null,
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

  const validateTrainParam = (req, res, next) =>
    isValidTrainIdentifier(req.params.number)
      ? next()
      : res.status(400).json({
          error: 'Enter a valid train identifier (1–20 letters, numbers, spaces, hyphens, underscores, or slashes).',
          code: 'VALIDATION_ERROR',
          source: 'ntes',
        });

  const invalidStationCode = res =>
    res.status(400).json({
      error: 'Enter a valid station code (1–10 letters or numbers).',
      code: 'VALIDATION_ERROR',
      source: 'ntes',
    });

  const validateStationCodeParam = paramName => (req, res, next) => {
    const code = normalizeStationCode(req.params[paramName]);
    if (!code) return invalidStationCode(res);
    req.params[paramName] = code;
    return next();
  };

  appInstance.get('/api/status', limitFreshBypass, route(async (req, res) => res.json(await fetchTrainLiveStatus({ train: req.query.train, fromCode: req.query.fromCode, toCode: req.query.toCode, boardingDate: req.query.boardingDate || '', startDate: req.query.date || req.query.startDate || '', bypassCache: req.query.fresh === '1' }))));
  appInstance.get('/api/stations', route(async (req, res) => res.json(await rail('/lookup/search/stations', { query: { q: String(req.query.q || '').slice(0, 100), limit: 10 } }))));
  appInstance.get('/api/stations/nearby', nearbyIpRateLimit, requireDeviceAuth, nearbyDeviceRateLimit, route(async (req, res) => {
    const latitude = Number(req.query.latitude), longitude = Number(req.query.longitude);
    const radiusKm = Math.min(25, Math.max(1, Number(req.query.radiusKm) || 25));
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({ available: false, error: 'Valid latitude and longitude are required.', code: 'INVALID_COORDINATES' });
    }
    const cacheKey = `${latitude.toFixed(3)},${longitude.toFixed(3)},${radiusKm}`;
    const cached = nearbyStationCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < 5 * 60 * 1000) return res.json({ ...cached.body, cached: true });
    const latitudeDelta = radiusKm / 110.574;
    const longitudeDelta = radiusKm / (111.32 * Math.max(0.1, Math.cos(latitude * Math.PI / 180)));
    const west = Math.max(-180, longitude - longitudeDelta), east = Math.min(180, longitude + longitudeDelta);
    const north = Math.min(90, latitude + latitudeDelta), south = Math.max(-90, latitude - latitudeDelta);
    const url = new URL('https://nominatim.openstreetmap.org/search');
    for (const [key, value] of Object.entries({ format: 'jsonv2', q: 'railway station', viewbox: `${west},${north},${east},${south}`, bounded: '1', limit: '50', addressdetails: '1', extratags: '1', countrycodes: 'in' })) url.searchParams.set(key, value);
    const response = await scheduleNearbyNominatim(() => fetch(url, { headers: { Accept: 'application/json', 'Accept-Language': 'en', 'User-Agent': 'RailRelay/1.0 (nearby Indian railway station search)' }, signal: AbortSignal.timeout(7000) }));
    if (!response.ok) throw Object.assign(new Error(`Nearby railway station lookup failed (${response.status}).`), { status: 503, code: 'NEARBY_STATIONS_UNAVAILABLE' });
    const osmResults = await response.json();
    const toRadians = value => value * Math.PI / 180;
    const distanceKm = (lat, lon) => {
      const dLat = toRadians(lat - latitude), dLon = toRadians(lon - longitude);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(latitude)) * Math.cos(toRadians(lat)) * Math.sin(dLon / 2) ** 2;
      return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    };
    const stations = (Array.isArray(osmResults) ? osmResults : []).flatMap(station => {
      const name = String(station?.name || '').trim();
      const lat = Number(station?.lat), lon = Number(station?.lon);
      const type = String(station?.type || '').toLowerCase(), mode = String(station?.extratags?.station || '').toLowerCase();
      if (!name || station?.category !== 'railway' || !['station', 'halt'].includes(type) || ['subway', 'light_rail', 'monorail', 'tram'].includes(mode) || !Number.isFinite(lat) || !Number.isFinite(lon)) return [];
      const distance = distanceKm(lat, lon);
      if (distance > radiusKm) return [];
      const address = station.address || {};
      const rawCode = String(station.extratags?.['IR:stn_code'] || station.extratags?.['railway:ref'] || '').trim().toUpperCase();
      const code = /^[A-Z0-9]{2,6}$/.test(rawCode) && /[A-Z]/.test(rawCode) ? rawCode : '';
      return [{ code, name, city: String(address.city || address.town || address.municipality || ''), lat, lng: lon, distanceKm: Math.round(distance * 10) / 10, source: 'openstreetmap' }];
    }).sort((a, b) => a.distanceKm - b.distanceKm || a.name.localeCompare(b.name));
    const firstStation = stations[0];
    const locationLabel = String(firstStation?.city || '');
    const result = { available: stations.length > 0, source: 'openstreetmap', locationLabel, radiusKm, stations: stations.slice(0, 40), notice: stations.length ? null : `No railway stations were found within ${radiusKm} km of your location.` };
    nearbyStationCache.set(cacheKey, { cachedAt: Date.now(), body: result }, 5 * 60 * 1000);
    res.set('Cache-Control', 'public, max-age=300');
    return res.json(result);
  }, 'openstreetmap'));
  appInstance.get('/api/trains/between/:from/:to', validateStationCodeParam('from'), validateStationCodeParam('to'), route(async (req, res) => {
    const response = await rail(`/trains/between/${encodeURIComponent(req.params.from)}/${encodeURIComponent(req.params.to)}`, { query: { date: req.query.date, live: req.query.live || 'true', byCity: req.query.byCity } });
    const onlyUpcoming = req.query.onlyUpcoming === 'true' || req.query.onlyUpcoming === '1';
    const cutoffMins = resolveMinDepartureMinutes({ date: req.query.date, onlyUpcoming, minDepartureMinutes: req.query.minDepartureMinutes });
    if (cutoffMins === null) return res.json(response);
    const trains = Array.isArray(response?.data?.trains) ? response.data.trains : (Array.isArray(response?.trains) ? response.trains : []);
    const filtered = filterUpcomingTrains(trains, cutoffMins, req.query.date);
    if (Array.isArray(response?.data?.trains)) {
      return res.json({ ...response, data: { ...response.data, trains: filtered, totalAllDay: trains.length, onlyUpcoming: true, cutoffClock: getIstNow().clock } });
    }
    return res.json({ ...response, trains: filtered, totalAllDay: trains.length, onlyUpcoming: true, cutoffClock: getIstNow().clock });
  }));
  appInstance.get('/api/trains/:number/live', validateTrainParam, limitAuthoritativeBypass, route(async (req, res) => {
    const response = await rail(`/trains/${encodeURIComponent(req.params.number)}/live`, { query: { authoritative: req.query.authoritative || 'true', date: req.query.date || req.query.startDate }, bypassCache: req.query.authoritative === 'true' });
    const data = response.data || response;
    const lastUpdatedAt = data.lastUpdatedAt || response.meta?.timestamp || null;
    const updatedMs = lastUpdatedAt ? Date.parse(lastUpdatedAt) : NaN;
    return res.json({ ...response, data: { ...data, source: response.meta?.source || 'ntes', providerSource: response.meta?.source || 'ntes', lastUpdatedAt, stale: Boolean(data.isLive && Number.isFinite(updatedMs) && Date.now() - updatedMs > 15 * 60 * 1000), cached: Boolean(response._cached), cachedAt: response._cachedAt ? new Date(response._cachedAt).toISOString() : null } });
  }));
  appInstance.get('/api/trains/:number/schedule', validateTrainParam, route(async (req, res) => res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}`, { query: { date: req.query.date || req.query.startDate } }))));
  appInstance.get('/api/trains/:number/route', validateTrainParam, route(async (req, res) => res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/route`, { query: { date: req.query.date || req.query.startDate } }))));
  appInstance.get('/api/trains/:number/coaches', validateTrainParam, route(async (req, res) => res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/coaches`, { query: req.query }))));
  appInstance.get('/api/trains/:number/exceptions', validateTrainParam, route(async (req, res) => res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/exceptions`))));
  appInstance.post('/api/fog/reroute', fogIpRateLimit, requireDeviceAuth, fogDeviceRateLimit, route(async (req, res) => {
    const body = req.body || {};
    const result = await findFogReroute({
      ntesClient: railClient,
      currentTrain: body.currentTrain || body.train,
      destination: body.destination || body.destinationCode,
      currentStation: body.currentStation || '',
      delayThresholdMin: body.delayThresholdMin ?? 10,
      bufferMinutes: body.bufferMinutes ?? 5,
      maxStationsToCheck: body.maxStationsToCheck ?? 12,
      maxLiveChecks: body.maxLiveChecks ?? 8,
      force: Boolean(body.force),
      bypassCache: Boolean(body.fresh),
    });
    return res.json(result);
  }));
  appInstance.get('/api/stations/:code/live', validateStationCodeParam('code'), route(async (req, res) => res.json(await rail(`/stations/${encodeURIComponent(req.params.code)}/live`, { query: { hours: req.query.hours || 4 } }))));
  appInstance.get('/api/stations/:code/trains', validateStationCodeParam('code'), route(async (req, res) => res.json(await rail(`/stations/${encodeURIComponent(req.params.code)}/trains`))));
  appInstance.post('/api/stations/coordinates', coordsIpRateLimit, requireDeviceAuth, coordsDeviceRateLimit, route(async (req, res) => {
    const rawStations = Array.isArray(req.body?.stations) ? req.body.stations : [];
    const seen = new Set();
    const requested = [];
    for (const item of rawStations) {
      const code = normalizeStationCode(item?.code ? item.code : item?.stationCode);
      const name = String(item?.name || item?.stationName || '').trim().slice(0, 100);
      if (!code || seen.has(code)) continue;
      seen.add(code);
      requested.push({ code, name });
      if (requested.length >= 40) break;
    }
    const coords = {};
    const missing = [];
    const nowMs = Date.now();
    for (const st of requested) {
      const cached = stationCoordsCache.get(st.code);
      if (cached && nowMs - cached.cachedAt < STATION_COORDS_TTL_MS) {
        if (cached.coord) coords[st.code] = cached.coord;
      } else {
        missing.push(st);
      }
    }
    const hasStationLookup = typeof railClient.hasApiKey === 'function' ? railClient.hasApiKey() : true;
    if (missing.length > 0 && hasStationLookup) {
      let abortBatch = false;
      const BATCH = 4;
      for (let i = 0; i < missing.length && !abortBatch; i += BATCH) {
        const chunk = missing.slice(i, i + BATCH);
        await Promise.all(chunk.map(async st => {
          if (abortBatch) return;
          try {
            const resp = await rail('/lookup/search/stations', { query: { q: st.code, limit: 5 }, cacheMsOverride: STATION_COORDS_TTL_MS });
            const list = Array.isArray(resp?.data) ? resp.data : [];
            const match = list.find(x => String(x?.code || '').toUpperCase() === st.code) || null;
            const lat = Number(match?.lat ?? match?.latitude);
            const lng = Number(match?.lng ?? match?.lon ?? match?.longitude);
            const valid = Number.isFinite(lat) && lat >= -90 && lat <= 90 && Number.isFinite(lng) && lng >= -180 && lng <= 180;
            const coord = valid ? { lat, lng } : null;
            stationCoordsCache.set(st.code, { coord, cachedAt: Date.now() }, STATION_COORDS_TTL_MS);
            if (coord) coords[st.code] = coord;
          } catch (err) {
            if (err?.status === 429 || err?.status === 401 || err?.status === 403 || err?.status === 503) {
              abortBatch = true;
            }
          }
        }));
      }
    }
    const unresolved = requested.filter(st => !coords[st.code]).map(st => st.code);
    res.json({ available: Object.keys(coords).length > 0, coords, unresolved, source: hasStationLookup ? 'ntes' : 'unconfigured' });
  }));
  appInstance.post('/api/journeys/plan', planIpRateLimit, requireDeviceAuth, planDeviceRateLimit, route(async (req, res) => {
    const invalidPlan = error => res.status(400).json({ error, code: 'VALIDATION_ERROR', source: 'planner' });
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return invalidPlan('A journey plan request object is required.');
    const allowedFields = new Set(['stops', 'date', 'maxTransfers', 'minTransfers', 'minTransferMinutes', 'maxItineraries', 'onlyUpcoming', 'minDepartureMinutes']);
    if (Object.keys(body).some(key => !allowedFields.has(key))) return invalidPlan('Journey plan request contains an unsupported field.');
    if (!Array.isArray(body.stops) || body.stops.length < 2 || body.stops.length > 6) {
      return invalidPlan('A journey plan requires between 2 and 6 station stops.');
    }
    const normalizedStops = [];
    for (const stop of body.stops) {
      const code = normalizeStationCode(stop);
      if (!code) return invalidStationCode(res);
      normalizedStops.push(code);
    }
    const maxTransfers = body.maxTransfers === undefined ? 1 : body.maxTransfers;
    if (!Number.isInteger(maxTransfers) || maxTransfers < 0 || maxTransfers > 2) {
      return invalidPlan('maxTransfers must be an integer from 0 to 2.');
    }
    if (body.minTransfers !== undefined && (!Number.isInteger(body.minTransfers) || body.minTransfers < 0 || body.minTransfers > 2)) {
      return invalidPlan('minTransfers must be an integer from 0 to 2.');
    }
    if (body.minTransfers !== undefined && body.minTransfers > maxTransfers) {
      return invalidPlan('minTransfers cannot exceed maxTransfers.');
    }
    if (body.minTransferMinutes !== undefined && (!Number.isInteger(body.minTransferMinutes) || body.minTransferMinutes < 0 || body.minTransferMinutes > 180)) {
      return invalidPlan('minTransferMinutes must be an integer from 0 to 180.');
    }
    if (body.maxItineraries !== undefined && (!Number.isInteger(body.maxItineraries) || body.maxItineraries < 4 || body.maxItineraries > 20)) {
      return invalidPlan('maxItineraries must be an integer from 4 to 20.');
    }
    if (body.onlyUpcoming !== undefined && typeof body.onlyUpcoming !== 'boolean' && !['true', 'false', '1', '0'].includes(body.onlyUpcoming)) {
      return invalidPlan('onlyUpcoming must be a boolean value.');
    }
    if (body.minDepartureMinutes !== undefined && (!Number.isInteger(body.minDepartureMinutes) || body.minDepartureMinutes < 0 || body.minDepartureMinutes > 1439)) {
      return invalidPlan('minDepartureMinutes must be an integer from 0 to 1439.');
    }
    if (body.date !== undefined) {
      const validDate = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date);
      const parsedDate = validDate ? new Date(`${body.date}T00:00:00.000Z`) : null;
      if (!parsedDate || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== body.date) {
        return invalidPlan('date must be a valid calendar date in YYYY-MM-DD format.');
      }
    }
    const planPayload = { ...body, stops: normalizedStops };
    let response = null, planError = null;
    try {
      response = await rail('/journeys/plan', { method: 'POST', body: planPayload });
    } catch (err) {
      if ([401, 403, 429, 503].includes(Number(err?.status))) throw err;
      planError = err;
    }
    const stops = normalizedStops || [];
    const limit = Math.min(20, Math.max(4, Number(body.maxItineraries || 12)));
    const planDate = body.date || getIstNow().date;
    const onlyUpcoming = body.onlyUpcoming === true || body.onlyUpcoming === 'true' || body.onlyUpcoming === '1';
    const cutoffMins = resolveMinDepartureMinutes({ date: planDate, onlyUpcoming, minDepartureMinutes: body.minDepartureMinutes });
    const segment = response?.data?.segments?.[0];
    const plan = segment?.plan;
    const rawDirect = (Array.isArray(plan?.direct) ? plan.direct : []).filter(t =>
      serviceOnDate(t, planDate) && (!t.from?.code || t.from.code === stops[0]) &&
      (!t.to?.code || t.to.code === stops.at(-1)));
    const direct = cutoffMins !== null ? filterUpcomingTrains(rawDirect, cutoffMins, planDate) : rawDirect;
    const hasDirect = direct.length > 0;
    const rawRailItineraries = Array.isArray(plan?.itineraries) ? plan.itineraries : [];
    const railItineraries = cutoffMins !== null ? filterUpcomingItineraries(rawRailItineraries, cutoffMins, planDate) : rawRailItineraries;
    if (maxTransfers >= 1 && stops.length >= 2 && (!hasDirect || maxTransfers === 1) && shouldRunHubDiscovery(railItineraries)) {
      try {
        const fallback = await findConnectingRoutes({
          rail,
          fromCode: stops[0],
          toCode: stops[stops.length - 1],
          maxTransfers,
          date: planDate,
          minTransferMinutes: Number(body.minTransferMinutes || 10),
          maxItineraries: limit,
          onlyUpcoming,
          minDepartureMinutes: cutoffMins,
        });
        const merged = mergeAndRankConnectingItineraries(railItineraries, fallback.itineraries, limit, { prioritizeEarliestArrival: cutoffMins !== null, keepLongerTransfers: fallback.source === 'sqlite-raptor' });
        if (merged.length > 0 || !planError) {
          const topHub = merged[0]?.hub || merged[0]?.transfers?.[0]?.station || fallback.bestHub || null;
          const nextPlan = {
            ...(plan || { from: fallback.from, to: fallback.to, date: planDate, direct: [] }),
            direct,
            itineraries: merged,
            count: direct.length + merged.length,
            partial: Boolean(fallback.partial),
            bestHub: topHub,
            hubsChecked: fallback.hubsChecked,
            fallbackSource: fallback.source || 'hub-discovery',
            tableVerification: fallback.tableVerification || null,
            onlyUpcoming: cutoffMins !== null,
          };
          const nextSegments = Array.isArray(response?.data?.segments) && response.data.segments.length
            ? [{ ...segment, plan: nextPlan }, ...response.data.segments.slice(1)]
            : [{ from: stops[0], to: stops[stops.length - 1], date: planDate, plan: nextPlan }];
          return res.json({
            ...(response || { success: true }),
            data: { ...(response?.data || {}), segments: nextSegments },
          });
        }
      } catch {
        if (!hasDirect && !railItineraries.length && !planError) {
          return res.status(502).json({
            code: 'CONNECTION_SEARCH_UNAVAILABLE',
            error: 'Could not check connecting trains. Please try again shortly.',
          });
        }
      }
    }
    if (planError) throw planError;
    if (plan && (cutoffMins !== null || rawDirect.length !== plan.direct?.length)) {
      const nextPlan = { ...plan, direct, itineraries: railItineraries, count: direct.length + railItineraries.length, onlyUpcoming: cutoffMins !== null };
      const nextSegments = [{ ...segment, plan: nextPlan }, ...(response?.data?.segments?.slice(1) || [])];
      return res.json({ ...response, data: { ...response.data, segments: nextSegments } });
    }
    return res.json(response);
  }));

  async function resolveStationCode(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (s.includes(' · ')) {
      const code = normalizeStationCode(s.split(' · ')[0]);
      if (code && code.length <= 5) return code;
    }
    const direct = normalizeStationCode(s);
    if (direct && direct.length <= 5 && !s.includes(' ')) return direct;
    const res = await rail('/lookup/search/stations', { query: { q: s.slice(0, 100), limit: 5 }, cacheMsOverride: 1800000 });
    const list = Array.isArray(res.data) ? res.data : [];
    const exact = list.find(x =>
      (typeof x?.code === 'string' && x.code.toUpperCase() === s.toUpperCase()) ||
      (typeof x?.name === 'string' && x.name.toLowerCase() === s.toLowerCase())
    );
    return normalizeStationCode((exact || list[0])?.code) || null;
  }

  appInstance.get('/api/alternatives', limitFreshBypass, route(async (req, res) => {
    const hasRailKey = typeof railClient.hasApiKey === 'function' ? railClient.hasApiKey() : true;
    if (!hasRailKey) return res.json({ available: false, source: 'unconfigured', message: 'Train status client is not configured.', alternatives: [] });
    const rawFrom = String(req.query.from || '').trim(), rawTo = String(req.query.to || '').trim();
    const excludeTrain = String(req.query.excludeTrain || '').trim();
    const hasExplicitFrom = req.query.fromCode !== undefined && req.query.fromCode !== '';
    const hasExplicitTo = req.query.toCode !== undefined && req.query.toCode !== '';
    if (hasExplicitFrom && !normalizeStationCode(req.query.fromCode)) return invalidStationCode(res);
    if (hasExplicitTo && !normalizeStationCode(req.query.toCode)) return invalidStationCode(res);
    const hasExplicitCodes = hasExplicitFrom && hasExplicitTo;
    if (!hasExplicitCodes && excludeTrain && !/^\d{5}$/.test(excludeTrain)) {
      return res.json({ available: false, source: 'demo', message: 'Alternative search works with Indian Railways routes. Plan a route in Find & track trains to see live backups.', alternatives: [] });
    }
    const fromCode = hasExplicitFrom ? normalizeStationCode(req.query.fromCode) : await resolveStationCode(rawFrom);
    const toCode = hasExplicitTo ? normalizeStationCode(req.query.toCode) : await resolveStationCode(rawTo);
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
      source: 'ntes',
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
    const data = await weatherClient.getCurrentWeather({ station: req.query.station, stationCode: req.query.stationCode });
    res.json(data);
  }, 'open-meteo'));

  appInstance.get('/api/weather/forecast', route(async (req, res) => {
    const data = await weatherClient.getForecast({ station: req.query.station, stationCode: req.query.stationCode, date: req.query.date });
    res.json(data);
  }, 'open-meteo'));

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

  appInstance.post('/api/alerts', alertIpRateLimit, requireDeviceAuth, alertNotifyRateLimit, requireBodyJourneyOwner, route(async (req, res) => {
    const { journeyId, status, message, title, kind, notify } = req.body || {};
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
    // Public API callers must never trigger SNS SMS to arbitrary phone numbers or
    // broadcast untrusted content to the shared SNS topic. Outbound SNS delivery
    // is reserved for the trusted server-side monitor cycle (aws/monitor.mjs).
    const sns = notify
      ? {
          sent: false,
          channels: [],
          messageIds: [],
          skippedReason: 'Direct SNS delivery from POST /api/alerts is disabled for security; alerts are saved in-app and outbound SNS alerts are sent only by the server-side monitor.',
        }
      : null;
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

  appInstance.post('/api/assistant', assistantIpRateLimit, requireDeviceAuth, assistantDeviceRateLimit, route(async (req, res) => {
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
      if (cacheKey) assistantCache.set(cacheKey, { time: Date.now(), data: result }, 60000);
      return res.json(result);
    } catch {
      return res.json(local);
    }
  }, 'assistant'));

  appInstance.use((err, req, res, next) => {
    if (res.headersSent) return next(err);

    if (err instanceof URIError || err?.name === 'URIError') {
      return res.status(400).json({
        error: 'Malformed URL or percent-encoding.',
        code: 'INVALID_URL',
      });
    }

    const rawStatus = Number(err?.status ?? err?.statusCode);
    const httpStatus = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;

    if (
      err?.type === 'entity.parse.failed' ||
      (err instanceof SyntaxError && httpStatus === 400 && err !== null && 'body' in err)
    ) {
      return res.status(400).json({
        error: 'Invalid JSON request body.',
        code: 'INVALID_JSON',
      });
    }

    if (err?.type === 'entity.too.large' || httpStatus === 413) {
      return res.status(413).json({
        error: 'Request payload is too large.',
        code: 'PAYLOAD_TOO_LARGE',
      });
    }

    if (httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({
        error: 'Invalid request.',
        code: 'BAD_REQUEST',
      });
    }

    logRouteError(err, req, httpStatus, 'express');
    return res.status(httpStatus).json({
      error: 'Internal server error.',
      code: 'INTERNAL_ERROR',
    });
  });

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
    console.log(`RailRelay API listening on ${port} (NTES: ready (no API key required), Store: ${storeMode}, SNS: ${snsReady ? 'ready' : 'unconfigured'}, FCM: ${fcmReady ? 'ready' : 'unconfigured'})`)
  );
}
