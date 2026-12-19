import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import {
 buildSafeRailRadarUrl,
 createRailRadarClient,
 isValidStationCode,
 isValidTrainIdentifier,
 normalizeStationCode,
} from '../backend/railradar.js';
import { createWeatherClient } from '../backend/weather.js';

const fixedNow = Date.parse('2026-12-18T06:30:00.000Z');

function jsonResponse(body, status = 200, headers = {}) {
 return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function railLiveBody(overrides = {}) {
 return {
  success: true,
  data: {
   trainNumber: '12919',
   trainName: 'Malwa SF Express',
   isLive: true,
   trackingMode: 'real-time',
   status: 'running',
   delayMinutes: 12,
   lastUpdatedAt: '2026-12-18T11:55:00+05:30',
   currentLocation: { stationCode: 'BPL', stationName: 'Bhopal Jn', status: 'running', speedKmh: 72 },
   nextHalt: { stationCode: 'BINA', stationName: 'Bina Jn', distance: 139 },
   route: [
    { stationCode: 'NDLS', stationName: 'New Delhi', scheduledDeparture: '2026-12-18T06:00:00+05:30', platform: '3' },
    { stationCode: 'BINA', stationName: 'Bina Jn', scheduledArrival: '2026-12-18T13:00:00+05:30', expectedArrival: '2026-12-18T13:12:00+05:30', delayArrival: 12, platform: '2' },
   ],
   ...overrides,
  },
  meta: { timestamp: '2026-12-18T12:00:00+05:30', source: 'hybrid', traceId: 'trace-live-1' },
 };
}

function openMeteoBody({ code = 45, humidity = 99, visibility = [400, 3600] } = {}) {
 return {
  latitude: 28.64177,
  longitude: 77.22027,
  utc_offset_seconds: 19800,
  current: {
   time: '2026-12-18T12:00',
   temperature_2m: 13.4,
   relative_humidity_2m: humidity,
   apparent_temperature: 10.8,
   precipitation: 0.8,
   weather_code: code,
   wind_speed_10m: 2.5,
  },
  hourly: {
   time: ['2026-12-18T12:00', '2026-12-18T13:00'],
   temperature_2m: [13.4, 14],
   relative_humidity_2m: [humidity, 80],
   apparent_temperature: [10.8, 12],
   precipitation: [0.8, 0.2],
   weather_code: [code, 2],
   wind_speed_10m: [2.5, 3],
   visibility,
  },
 };
}

describe('RailRadar integration', () => {
 it('expires old cache entries and cleans them before inserting new results', async () => {
  let currentMs = fixedNow;
  let calls = 0;
  const client = createRailRadarClient({
   apiKey: 'test-key',
   cacheMs: 100,
   cacheMaxEntries: 2,
   now: () => currentMs,
   fetchImpl: async () => jsonResponse({ success: true, calls: ++calls }),
  });

  await client.rail('/cache/a');
  await client.rail('/cache/b');
  currentMs += 101;
  await client.rail('/cache/c');
  await client.rail('/cache/d');
  assert.equal((await client.rail('/cache/c'))._cached, true);
  assert.equal((await client.rail('/cache/d'))._cached, true);
  assert.equal(calls, 4, 'expired entries should be removed before fresh entries are added');
 });

 it('bounds cache size and evicts the least recently used entry', async () => {
  let calls = 0;
  const client = createRailRadarClient({
   apiKey: 'test-key',
   cacheMaxEntries: 2,
   fetchImpl: async () => jsonResponse({ success: true, calls: ++calls }),
  });

  await client.rail('/cache/a');
  await client.rail('/cache/b');
  assert.equal((await client.rail('/cache/a'))._cached, true, 'access should refresh A recency');
  await client.rail('/cache/c');
  assert.equal((await client.rail('/cache/a'))._cached, true, 'frequently accessed A should remain cached');
  assert.equal((await client.rail('/cache/c'))._cached, true);
  assert.equal((await client.rail('/cache/b'))._cached, false, 'least recently used B should be evicted');
  assert.equal(calls, 4, 'three unique requests must not grow a two-entry cache');
 });

 it('sends a backend Bearer key and maps live location, delay, next halt ETA, freshness, and quota', async () => {
  let requestedUrl;
  let authorization;
  const client = createRailRadarClient({
   apiKey: 'test-server-key',
   now: () => fixedNow,
   fetchImpl: async (url, options) => {
    requestedUrl = String(url);
    authorization = options.headers.Authorization;
    return jsonResponse(railLiveBody(), 200, {
     'x-ratelimit-limit-month': '500',
     'x-ratelimit-remaining-month': '490',
     'x-ratelimit-limit-min': '30',
     'x-ratelimit-remaining-min': '29',
    });
   },
  });

  const live = await client.fetchTrainLiveStatus({ train: '12919', fromCode: 'NDLS', toCode: 'BINA' });
  assert.match(requestedUrl, /api\.railradar\.in\/v1\/trains\/12919\/live/);
  assert.equal(authorization, 'Bearer test-server-key');
  assert.equal(live.source, 'railradar');
  assert.equal(live.isLive, true);
  assert.equal(live.currentLocation.stationName, 'Bhopal Jn');
  assert.equal(live.delayMinutes, 12);
  assert.equal(live.nextHalt.expectedArrival, '2026-12-18T13:12:00+05:30');
  assert.equal(live.toStop.platform, '2');
  assert.equal(live.lastUpdatedAt, '2026-12-18T11:55:00+05:30');
  assert.equal(live.stale, false);
  assert.equal(live.quota.remainingMonth, 490);
 });

 it('accepts documented train identifiers and rejects invalid input before making a request', async () => {
  assert.equal(isValidTrainIdentifier('12919'), true);
  assert.equal(isValidTrainIdentifier(12919), true);
  assert.equal(isValidTrainIdentifier('  12919  '), true);
  assert.equal(isValidTrainIdentifier('7-SPL 1'), true);
  assert.equal(isValidTrainIdentifier('train/1'), true);
  assert.equal(isValidTrainIdentifier('01234/B'), true);
  for (const badTrain of [
   'bad$number',
   '123456789012345678901',
   '12\n34',
   '12\r34',
   '12\t34',
   '12\v34',
   '12\f34',
   '12919\n',
   '\r12919',
   '12919\t',
   '12919\x00',
   '   ',
   null,
   undefined,
  ]) {
   assert.equal(isValidTrainIdentifier(badTrain), false, `Expected invalid train id: ${JSON.stringify(badTrain)}`);
  }
  let calls = 0;
  const client = createRailRadarClient({ apiKey: 'test-key', fetchImpl: async () => { calls += 1; return jsonResponse(railLiveBody()); } });
  await assert.rejects(client.fetchTrainLiveStatus({ train: 'bad$number' }), error => error.status === 400 && error.code === 'VALIDATION_ERROR');
  assert.equal(calls, 0);
 });

 it('returns a clear unconfigured response when the key is missing', async () => {
  const client = createRailRadarClient({ apiKey: '', fetchImpl: async () => assert.fail('must not call provider without a key') });
  const result = await client.fetchTrainLiveStatus({ train: '12919' });
  assert.equal(result.available, false);
  assert.equal(result.source, 'unconfigured');
  assert.match(result.message, /RAILRADAR_API_KEY/);
 });

 it('preserves provider auth, not-found, quota, and server errors with their status and trace id', async () => {
  for (const [status, code] of [[401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [404, 'TRAIN_NOT_FOUND'], [429, 'TOO_MANY_REQUESTS'], [503, 'SERVICE_UNAVAILABLE']]) {
   const client = createRailRadarClient({
    apiKey: 'test-key',
    fetchImpl: async () => jsonResponse({ success: false, error: { code, message: `provider ${status}` }, meta: { traceId: `trace-${status}` } }, status),
   });
   await assert.rejects(client.fetchTrainLiveStatus({ train: '12919' }), error => error.status === status && error.code === code && error.traceId === `trace-${status}`);
  }
 });

 it('maps provider timeouts to HTTP 504', async () => {
  const client = createRailRadarClient({ apiKey: 'test-key', fetchImpl: async () => { const error = new Error('timeout'); error.name = 'TimeoutError'; throw error; } });
  await assert.rejects(client.fetchTrainLiveStatus({ train: '12919' }), error => error.status === 504 && error.code === 'NETWORK_TIMEOUT');
 });

 it('marks an old live observation as stale', async () => {
  const client = createRailRadarClient({
   apiKey: 'test-key',
   now: () => fixedNow,
   fetchImpl: async () => jsonResponse(railLiveBody({ lastUpdatedAt: '2026-12-18T11:00:00+05:30' })),
  });
  const live = await client.fetchTrainLiveStatus({ train: '12919' });
  assert.equal(live.stale, true);
 });
});

describe('Open-Meteo station weather integration', () => {
 function makeWeatherClient({ body = openMeteoBody(), fetchImpl, station = { code: 'NDLS', name: 'New Delhi', lat: 28.64177, lng: 77.22027 } } = {}) {
  const railCalls = [];
  const client = createWeatherClient({
   now: () => fixedNow,
   rail: async (path, options) => { railCalls.push({ path, options }); return { data: [station] }; },
   fetchImpl: fetchImpl || (async url => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, 'api.open-meteo.com');
    assert.equal(parsed.searchParams.get('latitude'), String(station.lat));
    assert.equal(parsed.searchParams.get('longitude'), String(station.lng));
    return jsonResponse(body);
   }),
  });
  return { client, railCalls };
 }

 it('uses RailRadar station coordinates and returns actual Open-Meteo conditions including fog and visibility', async () => {
  const { client, railCalls } = makeWeatherClient();
  const weather = await client.getCurrentWeather({ station: 'New Delhi', stationCode: 'NDLS' });
  assert.equal(railCalls[0].path, '/lookup/search/stations');
  assert.equal(railCalls[0].options.query.q, 'NDLS');
  assert.equal(weather.source, 'open-meteo');
  assert.equal(weather.stationCode, 'NDLS');
  assert.equal(weather.latitude, 28.64177);
  assert.equal(weather.temperatureC, 13.4);
  assert.equal(weather.feelsLikeC, 10.8);
  assert.equal(weather.humidity, 99);
  assert.equal(weather.visibility, 0.4);
  assert.equal(weather.weatherCode, 45);
  assert.equal(weather.condition, 'Fog');
  assert.equal(weather.isFog, true);
  assert.equal(weather.poorVisibility, true);
  assert.equal(weather.windSpeedMs, 2.5);
  assert.equal(weather.precipitationMm, 0.8);
  assert.equal(weather.updatedAt, new Date(fixedNow).toISOString());
 });

 it('does not infer fog from high humidity without a fog code or low visibility', async () => {
  const { client } = makeWeatherClient({ body: openMeteoBody({ code: 3, humidity: 99, visibility: [5000, 4200] }) });
  const weather = await client.getCurrentWeather({ stationCode: 'NDLS' });
  assert.equal(weather.humidity, 99);
  assert.equal(weather.isFog, false);
  assert.equal(weather.poorVisibility, false);
 });

 it('returns a clear missing-coordinates error and does not call the weather provider', async () => {
  let fetchCalls = 0;
  const { client } = makeWeatherClient({ station: { code: 'NDLS', name: 'New Delhi' }, fetchImpl: async () => { fetchCalls += 1; return jsonResponse({}); } });
  await assert.rejects(client.getCurrentWeather({ stationCode: 'NDLS' }), error => error.status === 422 && error.code === 'STATION_COORDINATES_UNAVAILABLE');
  assert.equal(fetchCalls, 0);
 });

 it('rejects a fuzzy station result instead of using the wrong station coordinates', async () => {
  const client = createWeatherClient({ rail: async () => ({ data: [{ code: 'NDLS', name: 'New Delhi', lat: 28.64, lng: 77.22 }] }), fetchImpl: async () => assert.fail('must not weather-query a non-exact station') });
  await assert.rejects(client.getCurrentWeather({ station: 'New Delhi Junction' }), error => error.status === 404 && error.code === 'STATION_NOT_FOUND');
 });

 it('returns a graceful unavailable error when Open-Meteo fails', async () => {
  const { client } = makeWeatherClient({ fetchImpl: async () => jsonResponse({ error: true, reason: 'bad request' }, 400) });
  await assert.rejects(client.getCurrentWeather({ stationCode: 'NDLS' }), error => error.status === 502 && error.code === 'WEATHER_PROVIDER_ERROR');
 });

 it('maps Open-Meteo timeouts to HTTP 504', async () => {
  const { client } = makeWeatherClient({ fetchImpl: async () => { const error = new Error('timeout'); error.name = 'TimeoutError'; throw error; } });
  await assert.rejects(client.getCurrentWeather({ stationCode: 'NDLS' }), error => error.status === 504 && error.code === 'WEATHER_TIMEOUT');
 });

 it('returns journey-date hourly forecast items with station source and actual precipitation', async () => {
  const { client } = makeWeatherClient();
  const forecast = await client.getForecast({ stationCode: 'NDLS', date: '2026-12-18' });
  assert.equal(forecast.available, true);
  assert.equal(forecast.source, 'open-meteo');
  assert.equal(forecast.items.length, 2);
  assert.equal(forecast.items[0].condition, 'Fog');
  assert.equal(forecast.items[0].precipitationMm, 0.8);
  assert.equal(forecast.items[0].visibility, 0.4);
  assert.equal(forecast.items[0].time, '2026-12-18T12:00:00+05:30');
 });

 it('reuses the shared weather cache when current conditions are requested before forecast', async () => {
  let weatherCalls = 0;
  const { client } = makeWeatherClient({ fetchImpl: async () => { weatherCalls += 1; return jsonResponse(openMeteoBody()); } });
  const current = await client.getCurrentWeather({ stationCode: 'NDLS' });
  const forecast = await client.getForecast({ stationCode: 'NDLS', date: '2026-12-18' });
  assert.equal(current.temperatureC, 13.4);
  assert.equal(forecast.available, true);
  assert.equal(forecast.items.length, 2);
  assert.equal(weatherCalls, 1);
 });

 it('renders provider weather values in the existing dashboard UI', async () => {
  const weather = {
   stations: [{
    available: true, source: 'open-meteo', station: 'New Delhi', key: 'NDLS', temperatureC: 13.4,
    feelsLikeC: 10.8, humidity: 99, visibility: 0.4, weatherCode: 45, condition: 'Fog', summary: 'Fog',
    windSpeedMs: 2.5, precipitationMm: 0.8, isFog: true, poorVisibility: true, severity: 'high',
    updatedAt: '2026-12-18T06:30:00.000Z',
   }],
   forecast: { available: false, source: 'open-meteo', message: 'Forecast data is unavailable.' },
  };
  const vite = await createServer({
   configFile: false,
   appType: 'custom',
   esbuild: { jsx: 'automatic' },
   server: { middlewareMode: true },
  });
  try {
   const { default: WeatherDashboard } = await vite.ssrLoadModule('/ui/components/WeatherDashboard.jsx');
   const html = renderToStaticMarkup(React.createElement(WeatherDashboard, { weather, journey: { date: '2026-12-18' } }));
   for (const value of ['OPEN-METEO', 'New Delhi', '13°', '11°', '99%', '0.4 km visibility', '2.5 m/s', '0.8 mm', 'Fog alert']) {
    assert.ok(html.includes(value), `expected rendered weather UI to include ${value}`);
   }
   assert.match(html, /Forecast data is unavailable/);
  } finally {
   await vite.close();
  }
 });
});

describe('RailRadar station-code validation and URL traversal guard', () => {
 it('normalizes valid station codes and rejects traversal or malformed inputs', () => {
  for (const valid of ['NDLS', 'MMCT', 'PDX', 'BT', 'DDJ', 'SDAH', 'ndls', '  mmct  ', 'A1B2C3D4E5']) {
   assert.equal(isValidStationCode(valid), true, `Expected valid: ${valid}`);
   assert.equal(normalizeStationCode(valid), valid.trim().toUpperCase());
  }
  for (const invalid of [
   '', '   ', '..', '.', '%2e%2e', '%252e%252e', 'a/b', 'a\\b', 'ND LS',
   'ABCDEFGHIJK', '..%5c', '.%2e', 'NDLS\n', 'NDLS?x=1', null, undefined, 12345, ['NDLS'],
  ]) {
   assert.equal(isValidStationCode(invalid), false, `Expected invalid: ${String(invalid)}`);
   assert.equal(normalizeStationCode(invalid), '', `Expected empty normalization for: ${String(invalid)}`);
  }
 });

 it('blocks raw, encoded, malformed, and out-of-prefix paths before invoking fetchImpl', async () => {
  let fetchCalls = 0;
  const client = createRailRadarClient({
   apiKey: 'test-key',
   fetchImpl: async () => {
    fetchCalls += 1;
    return jsonResponse({ success: true, data: {} });
   },
  });

  const unsafePaths = [
   '',
   'stations/NDLS/live',
   '//evil.example/v1/stations/NDLS/live',
   '/stations/../live',
   '/stations/./live',
   '/../v2/admin',
   '/stations/%2e%2e/live',
   '/stations/%2E%2E/trains',
   '/stations/%252e%252e/live',
   '/stations/..%5clive',
   '/stations/a\\b/live',
   '/stations/.%2e/live',
   '/stations/%2e%2f../live',
   '/stations/%ZZ/live',
   '/stations/NDLS/live?foo=bar',
   '/stations/NDLS/live#frag',
   '/stations/NDLS\r\n/live',
   '/stations/NDLS%00/live',
   '/stations/NDLS%0A/live',
   '/stations/NDLS%0D%0A/live',
   '/stations/NDLS%3Ffoo=bar/live',
   '/stations/NDLS%23frag/live',
   '/stations/NDLS%2500/live',
   '/stations/NDLS%250A/live',
   '/stations/NDLS%253F/live',
   '/stations/NDLS%2523/live',
   '/stations/%252525252e%252525252e/live',
   '/stations/%252525255c/live',
   '/stations/%25252525252e%25252525252e/live',
   '/trains/12%0A34/live',
   '/trains/01234%2F../live',
  ];

  for (const badPath of unsafePaths) {
   assert.throws(
    () => buildSafeRailRadarUrl(badPath),
    err => err.status === 400 && err.code === 'VALIDATION_ERROR',
    `buildSafeRailRadarUrl should reject ${JSON.stringify(badPath)}`
   );
   await assert.rejects(
    () => client.rail(badPath),
    err => err.status === 400 && err.code === 'VALIDATION_ERROR',
    `rail() should reject ${JSON.stringify(badPath)}`
   );
  }
  assert.equal(fetchCalls, 0, 'Rejected paths must never call fetchImpl');

  // Legitimate paths (including slash-containing train ID encoded as %2F) continue to work
  const okUrl = buildSafeRailRadarUrl('/trains/01234%2FB/live', { authoritative: 'true' });
  assert.equal(okUrl.origin, 'https://api.railradar.in');
  assert.equal(okUrl.pathname, '/v1/trains/01234%2FB/live');
  assert.equal(okUrl.searchParams.get('authoritative'), 'true');
  await client.rail('/stations/NDLS/live', { query: { hours: 4 } });
  assert.equal(fetchCalls, 1);
 });
});
