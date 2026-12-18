import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as locationService from '../ui/services/location.js';
import {
  LocationServiceError,
  calculateDistanceKm,
  classifyGeolocationError,
  extractStationCode,
  filterPhotonStationFeatures,
  findNearbyStations,
  formatCoordinates,
  formatDistance,
  getCurrentCoordinates,
  getStationSelectionKey,
  isGeolocationSupported,
  mergeAndDeduplicateStations,
  normalizeStationCandidates,
  parseCoordinatePair,
} from '../ui/services/location.js';

describe('location formatting and distance helpers', () => {
  it('calculates accurate Haversine distances and handles invalid coords', () => {
    // New Delhi (NDLS) to Hazrat Nizamuddin (NZM) is ~6-7 km
    const dist = calculateDistanceKm(28.64177, 77.22027, 28.5887, 77.2512);
    assert.ok(dist > 5.5 && dist < 7.5, `expected ~6.6 km, got ${dist}`);
    assert.equal(calculateDistanceKm(28.6, 77.2, 28.6, 77.2), 0);
    assert.equal(calculateDistanceKm('bad', 77.2, 28.6, 77.2), null);
  });

  it('formats distances and coordinates cleanly for mobile display', () => {
    assert.equal(formatDistance(0.42), '420 m');
    assert.equal(formatDistance(2.34), '2.3 km');
    assert.equal(formatDistance(14.7), '15 km');
    assert.equal(formatDistance(Number.NaN), '—');

    assert.equal(formatCoordinates(28.64177, 77.22027), '28.6418° N, 77.2203° E');
    assert.equal(formatCoordinates(-33.8688, -151.2093), '33.8688° S, 151.2093° W');
  });
});

describe('geolocation error classification and support guard', () => {
  it('classifies permission denied, unavailable, timeout, insecure context, and unsupported errors', () => {
    assert.equal(classifyGeolocationError({ code: 1 }, { isInsecureContext: false }).code, 'PERMISSION_DENIED');
    assert.equal(classifyGeolocationError({ code: 2 }, { isInsecureContext: false }).code, 'POSITION_UNAVAILABLE');
    assert.equal(classifyGeolocationError({ code: 3 }, { isInsecureContext: false }).code, 'TIMEOUT');
    assert.equal(
      classifyGeolocationError({ code: 1, message: 'Only secure origins are allowed' }).code,
      'INSECURE_CONTEXT'
    );
    assert.equal(
      classifyGeolocationError({ code: 1, message: 'User denied Geolocation' }, { isInsecureContext: true }).code,
      'INSECURE_CONTEXT'
    );
    assert.equal(
      classifyGeolocationError(new Error('Location services are not enabled'), { isInsecureContext: false }).code,
      'LOCATION_SERVICES_DISABLED'
    );
    assert.equal(
      classifyGeolocationError(new Error('Geolocation API not supported'), { isInsecureContext: false }).code,
      'UNSUPPORTED'
    );
  });

  it('rejects with INSECURE_CONTEXT when browser is on non-HTTPS HTTP origin', async () => {
    let called = false;
    await assert.rejects(
      () =>
        getCurrentCoordinates(
          {},
          {
            isNativePlatform: () => false,
            isInsecureContext: true,
            isSupported: true,
            geolocation: {
              getCurrentPosition: async () => {
                called = true;
                return {};
              },
            },
          }
        ),
      err => err instanceof LocationServiceError && err.code === 'INSECURE_CONTEXT'
    );
    assert.equal(called, false);
  });

  it('rejects cleanly when browser geolocation is unsupported', async () => {
    assert.equal(typeof isGeolocationSupported(), 'boolean');
    if (!isGeolocationSupported()) {
      await assert.rejects(
        () => getCurrentCoordinates(),
        err => err instanceof LocationServiceError && err.code === 'UNSUPPORTED'
      );
    }
  });

  it('distinguishes approximate-only vs fine permission on native and avoids re-prompting', async () => {
    const calls = [];
    const approxGrantedGeolocation = {
      checkPermissions: async () => {
        calls.push('checkPermissions');
        return { location: 'denied', coarseLocation: 'granted' };
      },
      requestPermissions: async () => {
        calls.push('requestPermissions');
        return { location: 'denied', coarseLocation: 'granted' };
      },
      getCurrentPosition: async opts => {
        calls.push({ getCurrentPosition: opts });
        return { timestamp: 1000, coords: { latitude: 28.61, longitude: 77.23, accuracy: 1200 } };
      },
    };

    const approxResult = await getCurrentCoordinates(
      { enableHighAccuracy: true },
      { geolocation: approxGrantedGeolocation, isNativePlatform: () => true }
    );
    assert.equal(approxResult.latitude, 28.61);
    assert.equal(approxResult.accuracy, 1200);
    assert.equal(calls.includes('requestPermissions'), false);
    assert.equal(calls[1].getCurrentPosition.enableHighAccuracy, false);

    const fineCalls = [];
    const fineGrantedGeolocation = {
      checkPermissions: async () => ({ location: 'granted', coarseLocation: 'granted' }),
      requestPermissions: async () => {
        fineCalls.push('requestPermissions');
        return { location: 'granted', coarseLocation: 'granted' };
      },
      getCurrentPosition: async opts => {
        fineCalls.push(opts);
        return { timestamp: 1000, coords: { latitude: 28.64, longitude: 77.22, accuracy: 12 } };
      },
    };

    const fineResult = await getCurrentCoordinates(
      {},
      { geolocation: fineGrantedGeolocation, isNativePlatform: () => true }
    );
    assert.equal(fineResult.accuracy, 12);
    assert.equal(fineCalls.length, 1);
    assert.equal(fineCalls[0].enableHighAccuracy, true);
  });

  it('uses coarse accuracy if user chooses approximate during initial prompt and rejects when denied', async () => {
    let capturedOpts = null;
    const promptToApproxGeolocation = {
      checkPermissions: async () => ({ location: 'prompt', coarseLocation: 'prompt' }),
      requestPermissions: async () => ({ location: 'denied', coarseLocation: 'granted' }),
      getCurrentPosition: async opts => {
        capturedOpts = opts;
        return { timestamp: 2000, coords: { latitude: 22.71, longitude: 75.86, accuracy: 900 } };
      },
    };

    const pos = await getCurrentCoordinates(
      {},
      { geolocation: promptToApproxGeolocation, isNativePlatform: () => true }
    );
    assert.equal(pos.longitude, 75.86);
    assert.equal(capturedOpts.enableHighAccuracy, false);

    let positionCalled = false;
    const bothDeniedGeolocation = {
      checkPermissions: async () => ({ location: 'denied', coarseLocation: 'denied' }),
      requestPermissions: async () => ({ location: 'denied', coarseLocation: 'denied' }),
      getCurrentPosition: async () => {
        positionCalled = true;
        return { timestamp: 0, coords: { latitude: 0, longitude: 0 } };
      },
    };

    await assert.rejects(
      () =>
        getCurrentCoordinates(
          {},
          { geolocation: bothDeniedGeolocation, isNativePlatform: () => true }
        ),
      err => err instanceof LocationServiceError && err.code === 'PERMISSION_DENIED'
    );
    assert.equal(positionCalled, false);
  });
});

describe('station candidate normalization and nearby detection', () => {
  it('normalizes, deduplicates, filters out-of-range, and sorts stations by distance', () => {
    const stations = normalizeStationCandidates(
      [
        { code: 'NZM', name: 'Hazrat Nizamuddin', lat: 28.5887, lng: 77.2512 },
        { code: 'NDLS', name: 'New Delhi', lat: 28.64177, lng: 77.22027 },
        { code: 'ndls', name: 'New Delhi Duplicate', lat: 28.64177, lng: 77.22027 },
        { code: 'MMCT', name: 'Mumbai Central', lat: 18.969, lng: 72.819 }, // >1000 km away
        { code: 'BAD', name: 'Missing Coords' },
      ],
      28.64,
      77.22
    );

    assert.equal(stations.length, 2);
    assert.equal(stations[0].code, 'NDLS');
    assert.equal(stations[1].code, 'NZM');
    assert.ok(stations[0].distanceKm < stations[1].distanceKm);
  });

  it('queries /api/stations/nearby first and enriches uncoded stations via /api/stations', async () => {
    const apiCalls = [];
    const apiFetchImpl = async (url, options) => {
      apiCalls.push({ url, hasSignal: Boolean(options?.signal) });
      if (url.startsWith('/api/stations/nearby?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            available: true,
            source: 'openstreetmap',
            locationLabel: 'New Delhi',
            radiusKm: 25,
            stations: [
              { code: '', name: 'Old Delhi', city: 'Delhi', lat: 28.6619, lng: 77.2279, distanceKm: 3.3, source: 'openstreetmap' },
              { code: '', name: 'New Delhi', city: 'New Delhi', lat: 28.64177, lng: 77.22027, distanceKm: 1.0, source: 'openstreetmap' },
            ],
            notice: null,
          }),
        };
      }
      if (url.startsWith('/api/stations?q=')) {
        const q = decodeURIComponent(new URL(`http://localhost${url}`).searchParams.get('q') || '');
        if (q === 'New Delhi') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [{ code: 'NDLS', name: 'New Delhi', city: 'New Delhi', lat: 28.64177, lng: 77.22027 }],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ code: 'DLI', name: 'Old Delhi', city: 'Delhi', lat: 28.6619, lng: 77.2279 }],
          }),
        };
      }
      throw new Error(`Unexpected API URL: ${url}`);
    };

    const result = await findNearbyStations({
      latitude: 28.6328,
      longitude: 77.2197,
      radiusKm: 50, // should be clamped to 25 km
      apiFetchImpl,
    });

    assert.equal(result.source, 'railradar');
    assert.equal(result.locationLabel, 'New Delhi');
    assert.equal(result.radiusKm, 25);
    assert.equal(result.stations.length, 2);
    assert.equal(result.stations[0].code, 'NDLS');
    assert.equal(result.stations[1].code, 'DLI');
    assert.ok(apiCalls[0].url.startsWith('/api/stations/nearby?'));
    assert.ok(apiCalls[0].url.includes('radiusKm=25'));
    assert.equal(apiCalls[0].hasSignal, true);
    assert.ok(apiCalls.some(c => c.url.startsWith('/api/stations?q=')));
  });

  it('deduplicates backend /api/stations/nearby stations with enriched RailRadar matches and sorts nearest-first', async () => {
    const userLat = 28.562;
    const userLon = 77.275;

    const apiFetchImpl = async url => {
      if (url.startsWith('/api/stations/nearby?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            available: true,
            source: 'openstreetmap',
            locationLabel: 'New Delhi',
            radiusKm: 25,
            stations: [
              { code: '', name: 'Okhla Railway Station', lat: 28.5612, lng: 77.2768, source: 'openstreetmap' },
              { code: 'NZM', name: 'Hazrat Nizamuddin', lat: 28.5887, lng: 77.2512, source: 'openstreetmap' },
              { code: '', name: 'New Delhi Railway Station', lat: 28.6417, lng: 77.2202, source: 'openstreetmap' },
            ],
            notice: null,
          }),
        };
      }
      if (url.includes('New%20Delhi')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ code: 'NDLS', name: 'New Delhi', city: 'New Delhi', lat: 28.64177, lng: 77.22027 }],
          }),
        };
      }
      if (url.includes('Okhla')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ code: 'OKA', name: 'Okhla', city: 'New Delhi', lat: 28.5612, lng: 77.2768 }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ data: [] }) };
    };

    const result = await findNearbyStations({
      latitude: userLat,
      longitude: userLon,
      apiFetchImpl,
    });

    assert.equal(result.source, 'railradar');
    assert.deepEqual(
      result.stations.map(s => s.code),
      ['OKA', 'NZM', 'NDLS']
    );
    assert.ok(result.stations[0].distanceKm < result.stations[1].distanceKm);
    assert.ok(result.stations[1].distanceKm < result.stations[2].distanceKm);
  });

  it('mergeAndDeduplicateStations preserves station codes across name variants and recalculates distance', () => {
    const merged = mergeAndDeduplicateStations(
      [
        [{ name: 'New Delhi Railway Station', latitude: 28.6418, longitude: 77.2203, source: 'openstreetmap' }],
        [{ code: 'NDLS', name: 'New Delhi', latitude: 28.64177, longitude: 77.22027, source: 'railradar' }],
      ],
      28.64,
      77.22
    );

    assert.equal(merged.length, 1);
    assert.equal(merged[0].code, 'NDLS');
    assert.equal(merged[0].source, 'railradar');
    assert.ok(merged[0].distanceKm >= 0 && merged[0].distanceKm < 1);
  });

  it('keeps /api/stations/nearby OpenStreetMap stations when /api/stations enrichment is unconfigured (503)', async () => {
    const apiFetchImpl = async url => {
      if (url.startsWith('/api/stations/nearby?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            available: true,
            source: 'openstreetmap',
            locationLabel: 'Indore',
            radiusKm: 25,
            stations: [
              { code: 'LMNR', name: 'Laxmibai Nagar', lat: 22.7521, lng: 75.8937, source: 'openstreetmap' },
              { code: 'INDB', name: 'Indore Junction', lat: 22.7173, lng: 75.8679, source: 'openstreetmap' },
            ],
            notice: null,
          }),
        };
      }
      return { ok: false, status: 503, json: async () => ({}) };
    };

    const result = await findNearbyStations({
      latitude: 22.72,
      longitude: 75.87,
      apiFetchImpl,
    });

    assert.equal(result.source, 'openstreetmap');
    assert.equal(result.locationLabel, 'Indore');
    assert.equal(result.stations.length, 2);
    assert.equal(result.stations[0].code, 'INDB');
    assert.equal(result.stations[0].name, 'Indore Junction');
    assert.ok(result.stations[0].distanceKm < result.stations[1].distanceKm);
  });

  it('returns empty results with notice cleanly when /api/stations/nearby finds none and throws LOOKUP_FAILED on errors', async () => {
    const emptyResult = await findNearbyStations({
      latitude: 26.2183,
      longitude: 78.1828,
      apiFetchImpl: async url => {
        assert.ok(url.startsWith('/api/stations/nearby?'));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            available: false,
            source: 'openstreetmap',
            locationLabel: '',
            radiusKm: 25,
            stations: [],
            notice: 'No railway stations were found within 25 km of your location.',
          }),
        };
      },
    });
    assert.equal(emptyResult.source, 'openstreetmap');
    assert.deepEqual(emptyResult.stations, []);
    assert.match(emptyResult.notice, /No railway stations/);

    await assert.rejects(
      () =>
        findNearbyStations({
          latitude: 26.2183,
          longitude: 78.1828,
          apiFetchImpl: async () => ({
            ok: false,
            status: 503,
            json: async () => ({ error: 'Nearby railway station lookup failed (503).' }),
          }),
        }),
      err => err instanceof LocationServiceError && err.code === 'LOOKUP_FAILED' && /503/.test(err.message)
    );
  });

  it('excludes numeric refs and out-of-range stations, enforces limit, and sorts >25 stations by proximity', async () => {
    const distantStations = Array.from({ length: 30 }, (_, idx) => ({
      code: String(idx + 1),
      name: `Far Station ${idx + 1}`,
      lat: 28.75 + idx * 0.002,
      lng: 77.22,
      source: 'openstreetmap',
    }));
    const nearestStation = {
      code: 'NDLS',
      name: 'New Delhi',
      lat: 28.6418,
      lng: 77.2203,
      source: 'openstreetmap',
    };
    const outOfRangeStation = {
      code: 'FAR',
      name: 'Way Too Far',
      lat: 29.2,
      lng: 77.22,
      source: 'openstreetmap',
    };

    const result = await findNearbyStations({
      latitude: 28.6417,
      longitude: 77.2202,
      radiusKm: 25,
      limit: 5,
      apiFetchImpl: async url => {
        if (url.startsWith('/api/stations/nearby?')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              available: true,
              source: 'openstreetmap',
              locationLabel: 'New Delhi',
              stations: [...distantStations, outOfRangeStation, nearestStation],
            }),
          };
        }
        return { ok: false, status: 503, json: async () => ({}) };
      },
    });

    assert.equal(result.stations.length, 5);
    assert.equal(result.stations[0].code, 'NDLS');
    assert.equal(result.stations[0].name, 'New Delhi');
    assert.ok(!result.stations.some(s => s.code === 'FAR'));
    assert.ok(result.stations.every(s => !/^\d+$/.test(s.code)));
  });

  it('filters out metro/airport-express/non-railway Photon features while keeping genuine railway stations', () => {
    const filtered = filterPhotonStationFeatures([
      {
        properties: { name: 'New Delhi', osm_key: 'railway', osm_value: 'station', city: 'New Delhi' },
        geometry: { coordinates: [77.22027, 28.64177] },
      },
      {
        properties: { name: 'New Delhi Airport Express Terminal', osm_key: 'railway', osm_value: 'station' },
        geometry: { coordinates: [77.2231, 28.6424] },
      },
      {
        properties: { name: 'Rajiv Chowk', osm_key: 'railway', osm_value: 'subway_entrance' },
        geometry: { coordinates: [77.2195, 28.6328] },
      },
      {
        properties: { name: '1234', osm_key: 'railway', osm_value: 'station' },
        geometry: { coordinates: [77.22, 28.64] },
      },
      {
        properties: { name: 'Delhi Metro Gate 2', osm_key: 'railway', osm_value: 'station' },
        geometry: { coordinates: [77.22, 28.64] },
      },
    ]);

    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].name, 'New Delhi');
  });

  it('extractStationCode requires supported codes and rejects raw OSM station names', () => {
    assert.equal(extractStationCode('NDLS · New Delhi'), 'NDLS');
    assert.equal(extractStationCode('NDLS'), 'NDLS');
    assert.equal(extractStationCode('ndls', { allowLowercase: true }), 'NDLS');
    assert.equal(extractStationCode('ndls'), '');
    assert.equal(extractStationCode('Alwar'), '');
    assert.equal(extractStationCode('New Delhi Railway Station'), '');
    assert.equal(extractStationCode('12345'), '');
    assert.equal(extractStationCode(''), '');
  });

  it('generates consistent selection keys for stations with and without codes', () => {
    assert.equal(getStationSelectionKey({ code: 'ndls', name: 'New Delhi', latitude: 28.64, longitude: 77.22 }), 'NDLS');
    assert.equal(getStationSelectionKey({ code: '123', name: 'Alpha Halt', latitude: 28.6412, longitude: 77.2212 }), 'alpha halt@28.6412,77.2212');
    const keyA = getStationSelectionKey({ code: '', name: 'Central Halt', latitude: 28.6412, longitude: 77.2212 });
    const keyB = getStationSelectionKey({ code: '', name: 'Central Halt', latitude: 28.6412, longitude: 77.2212 });
    const keyC = getStationSelectionKey({ code: '', name: 'Central Halt', latitude: 28.7001, longitude: 77.3001 });
    assert.equal(keyA, keyB);
    assert.notEqual(keyA, keyC);
  });

  it('rejects numeric-only OSM refs across normalizeStationCandidates and mergeAndDeduplicateStations', () => {
    const normalized = normalizeStationCandidates(
      [
        { code: '42', name: 'Numeric Ref Station', lat: 28.641, longitude: 77.221 },
        { code: 'NDLS', name: 'New Delhi', lat: 28.6417, longitude: 77.2202 },
      ],
      28.64,
      77.22
    );
    assert.equal(normalized[0].code, '');
    assert.equal(normalized[1].code, 'NDLS');

    const merged = mergeAndDeduplicateStations(
      [[{ code: '99', name: 'Alpha Halt', latitude: 28.641, longitude: 77.221 }]],
      28.64,
      77.22
    );
    assert.equal(merged[0].code, '');
  });

  it('stops backend enrichment on 429/502 and passes timeout signals to /api/stations', async () => {
    const apiCalls = [];
    const apiFetchImpl = async (url, options) => {
      apiCalls.push({ url, hasSignal: Boolean(options?.signal) });
      if (url.startsWith('/api/stations/nearby?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            available: true,
            source: 'openstreetmap',
            locationLabel: 'New Delhi',
            stations: [
              { code: '', name: 'Station One', lat: 28.641, lng: 77.221, source: 'openstreetmap' },
              { code: '', name: 'Station Two', lat: 28.645, lng: 77.225, source: 'openstreetmap' },
              { code: '', name: 'Station Three', lat: 28.649, lng: 77.229, source: 'openstreetmap' },
            ],
          }),
        };
      }
      return { ok: false, status: 429, json: async () => ({ error: 'Rate limited' }) };
    };

    const result = await findNearbyStations({
      latitude: 28.64,
      longitude: 77.22,
      apiFetchImpl,
    });

    const enrichmentCalls = apiCalls.filter(c => c.url.startsWith('/api/stations?q='));
    assert.equal(enrichmentCalls.length, 1);
    assert.equal(enrichmentCalls[0].hasSignal, true);
    assert.equal(apiCalls[0].hasSignal, true);
    assert.equal(result.stations.length, 3);
    assert.equal(result.source, 'openstreetmap');
  });

  it('does not export unused getLocationPermissionState helper', () => {
    assert.equal('getLocationPermissionState' in locationService, false);
  });

  it('rejects null, empty, boolean, and out-of-range coordinates without coercing to (0,0)', async () => {
    assert.equal(parseCoordinatePair(null, 77.2), null);
    assert.equal(parseCoordinatePair('', 77.2), null);
    assert.equal(parseCoordinatePair(true, 77.2), null);
    assert.equal(parseCoordinatePair(91, 77.2), null);
    assert.equal(parseCoordinatePair(28.6, 181), null);
    assert.deepEqual(parseCoordinatePair('28.64', '77.22'), { latitude: 28.64, longitude: 77.22 });

    assert.equal(calculateDistanceKm(null, 77.2, 0, 77.2), null);
    assert.equal(calculateDistanceKm(28.6, '', 28.6, 0), null);
    assert.equal(calculateDistanceKm(-95, 77.2, 28.6, 77.2), null);
    assert.equal(formatCoordinates(null, null), '—');
    assert.equal(formatCoordinates(95, 200), '—');

    const normalized = normalizeStationCandidates(
      [
        { code: 'ZERO', name: 'Null Coords', lat: null, lng: null },
        { code: 'OOB', name: 'Out of Bounds', lat: 95, lng: 190 },
        { code: 'VALID', name: 'Origin Match', lat: 0.001, lng: 0.001 },
      ],
      0,
      0
    );
    assert.deepEqual(normalized.map(s => s.code), ['VALID']);

    await assert.rejects(
      () =>
        getCurrentCoordinates(
          {},
          {
            isNativePlatform: () => false,
            isInsecureContext: false,
            isSupported: true,
            geolocation: {
              getCurrentPosition: async () => ({ coords: { latitude: null, longitude: '' } }),
            },
          }
        ),
      err => err instanceof LocationServiceError && err.code === 'POSITION_UNAVAILABLE'
    );

    let networkCalled = false;
    await assert.rejects(
      () =>
        findNearbyStations({
          latitude: 95,
          longitude: 77.2,
          apiFetchImpl: async () => {
            networkCalled = true;
            return { ok: true, json: async () => ({}) };
          },
        }),
      err => err instanceof LocationServiceError && err.code === 'POSITION_UNAVAILABLE'
    );
    assert.equal(networkCalled, false);
  });

  it('enriches multiple uncoded stations concurrently within budget and preserves nearest-first order', async () => {
    const stations = [
      { code: '', name: 'Alpha Station', lat: 28.641, lng: 77.221, source: 'openstreetmap' },
      { code: '', name: 'Beta Station', lat: 28.645, lng: 77.225, source: 'openstreetmap' },
      { code: '', name: 'Gamma Station', lat: 28.649, lng: 77.229, source: 'openstreetmap' },
      { code: '', name: 'Delta Station', lat: 28.653, lng: 77.233, source: 'openstreetmap' },
    ];

    const codeByQuery = {
      'Alpha Station': { code: 'ALP', name: 'Alpha Station', lat: 28.641, lng: 77.221 },
      'Beta Station': { code: 'BET', name: 'Beta Station', lat: 28.645, lng: 77.225 },
      'Gamma Station': { code: 'GAM', name: 'Gamma Station', lat: 28.649, lng: 77.229 },
      'Delta Station': { code: 'DEL', name: 'Delta Station', lat: 28.653, lng: 77.233 },
    };
    const apiFetchImpl = async url => {
      if (url.startsWith('/api/stations/nearby?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            available: true,
            source: 'openstreetmap',
            locationLabel: 'New Delhi',
            stations,
          }),
        };
      }
      const q = decodeURIComponent(new URL(`http://localhost${url}`).searchParams.get('q') || '');
      const hit = codeByQuery[q];
      return { ok: true, status: 200, json: async () => ({ data: hit ? [hit] : [] }) };
    };

    const result = await findNearbyStations({
      latitude: 28.64,
      longitude: 77.22,
      apiFetchImpl,
    });
    assert.deepEqual(result.stations.map(s => s.code), ['ALP', 'BET', 'GAM', 'DEL']);
  });

  it('does not misclassify arbitrary position mentions as POSITION_UNAVAILABLE', () => {
    assert.equal(
      classifyGeolocationError(new Error('Invalid array position'), { isInsecureContext: false }).code,
      'UNKNOWN'
    );
    assert.equal(
      classifyGeolocationError(new Error('Position unavailable'), { isInsecureContext: false }).code,
      'POSITION_UNAVAILABLE'
    );
  });
});
