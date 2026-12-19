import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStationSearchUrl,
  getSelectedStationCode,
  normalizeStationSearchResponse,
  stationSearchErrorMessage,
} from '../ui/services/stationSearch.js';

const railRadarStations = {
  success: true,
  data: [
    { code: 'RNC', name: 'Ranchi Junction', city: 'Ranchi', aliases: ['Ranchi'] },
    { code: 'TATA', name: 'Tatanagar Junction', city: 'Jamshedpur', aliases: ['Tata Nagar'] },
    { code: 'NDLS', name: 'New Delhi', city: 'Delhi', aliases: ['Delhi'] },
  ],
};

test('station search sends partial names and codes to the existing RailRadar endpoint', () => {
  for (const query of ['Rnc', 'Ranchi', 'Ranchi Junction', 'TATA', 'Tata Nagar', 'DEL']) {
    assert.equal(buildStationSearchUrl(query), `/api/stations?q=${encodeURIComponent(query)}`);
  }
});

test('maps the RailRadar data envelope to canonical station names, codes and aliases', () => {
  const stations = normalizeStationSearchResponse(railRadarStations);
  assert.deepEqual(stations.map(({ name, code }) => [name, code]), [
    ['Ranchi Junction', 'RNC'],
    ['Tatanagar Junction', 'TATA'],
    ['New Delhi', 'NDLS'],
  ]);
  assert.deepEqual(stations[1].aliases, ['Tata Nagar']);
});

test('supports wrapped station arrays and rejects malformed or duplicate rows', () => {
  const stations = normalizeStationSearchResponse({ data: { stations: [
    { stationName: 'Ranchi Junction', stationCode: 'rnc' },
    { station: { name: 'Ranchi Junction duplicate', code: 'RNC' } },
    { name: 'No verified code' },
    { name: 'Bad code', code: '!!!' },
  ] } });
  assert.deepEqual(stations.map(({ name, code }) => [name, code]), [['Ranchi Junction', 'RNC']]);
});

test('only an explicitly selected station object can supply a verified code', () => {
  assert.equal(getSelectedStationCode('RNC'), '');
  assert.equal(getSelectedStationCode('Ranchi Junction'), '');
  assert.equal(getSelectedStationCode({ name: 'Ranchi Junction', code: 'rnc' }), 'RNC');
});

test('reports the provider quota/network state clearly', () => {
  assert.match(stationSearchErrorMessage({ error: 'Monthly quota exceeded', code: 'TOO_MANY_REQUESTS' }, 429), /monthly quota/i);
  assert.match(stationSearchErrorMessage({}, 0), /connection/i);
});
