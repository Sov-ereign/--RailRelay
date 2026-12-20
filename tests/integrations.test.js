import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { isValidTrainIdentifier } from '../backend/ntes.js';
import { createWeatherClient } from '../backend/weather.js';
import { createApp } from '../backend/server.js';
import { createStore } from '../backend/aws.js';
import { createFcmClient } from '../backend/fcm.js';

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

describe('NTES train identifier validation', () => {
 it('accepts documented train identifiers and rejects invalid input', () => {
  assert.equal(isValidTrainIdentifier('12919'), true);
  assert.equal(isValidTrainIdentifier('7-SPL 1'), true);
  assert.equal(isValidTrainIdentifier('train/1'), true);
  assert.equal(isValidTrainIdentifier('bad$number'), false);
  assert.equal(isValidTrainIdentifier('123456789012345678901'), false);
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
  await assert.rejects(client.getCurrentWeather({ stationCode: 'NDLS' }), error => error.status === 502 && error.code === 'WEATHER_PROVIDER_ERROR' && error.message === 'Open-Meteo weather provider returned an error response.');
 });

 it('maps mocked HTTP 4xx and 5xx responses to stable provider errors', async () => {
  for (const status of [400, 503]) {
   const { client } = makeWeatherClient({ fetchImpl: async () => jsonResponse({ reason: 'private provider detail' }, status) });
   await assert.rejects(client.getCurrentWeather({ stationCode: 'NDLS' }), error =>
    error.status === 502 && error.code === 'WEATHER_PROVIDER_ERROR' && error.message === 'Open-Meteo weather provider returned an error response.'
   );
  }
 });

 it('maps Open-Meteo timeouts to HTTP 504', async () => {
  const { client } = makeWeatherClient({ fetchImpl: async () => { const error = new Error('timeout'); error.name = 'TimeoutError'; throw error; } });
  await assert.rejects(client.getCurrentWeather({ stationCode: 'NDLS' }), error => error.status === 504 && error.code === 'WEATHER_TIMEOUT');
 });

 it('maps network rejection and aborts to stable provider errors', async () => {
  const network = makeWeatherClient({ fetchImpl: async () => { throw new Error('private socket detail'); } });
  await assert.rejects(network.client.getCurrentWeather({ stationCode: 'NDLS' }), error =>
   error.status === 502 && error.code === 'WEATHER_NETWORK_ERROR' && error.message === 'Could not reach Open-Meteo.'
  );
  const aborted = makeWeatherClient({ fetchImpl: async () => { throw Object.assign(new Error('private abort detail'), { name: 'AbortError' }); } });
  await assert.rejects(aborted.client.getCurrentWeather({ stationCode: 'NDLS' }), error =>
   error.status === 504 && error.code === 'WEATHER_TIMEOUT' && error.message === 'Open-Meteo weather request timed out.'
  );
 });

 it('rejects malformed JSON and incomplete or invalid weather observations with a stable code', async () => {
  const body = openMeteoBody();
  const cases = [
   { label: 'malformed JSON', fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('private parser detail'); } }) },
   { label: 'missing current observations', fetchImpl: async () => jsonResponse({}) },
   { label: 'invalid measurement', fetchImpl: async () => jsonResponse({ ...body, current: { ...body.current, relative_humidity_2m: 101 } }) },
   { label: 'invalid timestamp', fetchImpl: async () => jsonResponse({ ...body, current: { ...body.current, time: 'not-a-time' } }) },
  ];
  for (const scenario of cases) {
   const { client } = makeWeatherClient({ fetchImpl: scenario.fetchImpl });
   await assert.rejects(client.getCurrentWeather({ stationCode: 'NDLS' }), error =>
    error.status === 502 && error.code === 'WEATHER_INVALID_RESPONSE' && error.message === 'Open-Meteo returned an invalid weather response.',
    scenario.label
   );
  }
 });

 it('keeps a valid clear-weather response available', async () => {
  const { client } = makeWeatherClient({ body: openMeteoBody({ code: 3, humidity: 99, visibility: [5000, 4200] }) });
  const weather = await client.getCurrentWeather({ stationCode: 'NDLS' });
  assert.equal(weather.available, true);
  assert.equal(weather.weatherCode, 3);
  assert.equal(weather.isFog, false);
  assert.equal(weather.severity, 'clear');
 });

 it('serializes malformed provider responses as safe JSON API errors', async () => {
  const nativeFetch = globalThis.fetch;
  let server;
  try {
   globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('private parser detail'); } });
   const app = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient: { rail: async () => ({ data: [{ code: 'NDLS', name: 'New Delhi', lat: 28.64177, lng: 77.22027 }] }), fetchTrainLiveStatus: async () => ({ available: false }), cacheMs: 0, hasApiKey: () => false, keyCount: () => 0, getQuota: () => null },
   });
   globalThis.fetch = nativeFetch;
   server = await new Promise((resolve, reject) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    listening.once('error', reject);
   });
   const response = await nativeFetch(`http://127.0.0.1:${server.address().port}/api/weather?stationCode=NDLS`);
   const body = await response.json();
   assert.equal(response.status, 502);
   assert.deepEqual(body, {
    error: 'Open-Meteo returned an invalid weather response.', code: 'WEATHER_INVALID_RESPONSE', details: null, traceId: null, source: 'open-meteo',
   });
   assert.doesNotMatch(JSON.stringify(body), /private parser detail/);
  } finally {
   globalThis.fetch = nativeFetch;
   if (server) await new Promise(resolve => server.close(resolve));
  }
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
