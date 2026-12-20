import test from 'node:test';
import assert from 'node:assert/strict';
import { createNtesClient, createNtesCrypto, formatIrctcDate, formatNtesDate } from '../backend/ntes.js';
import { createApp } from '../backend/server.js';
import { createStore } from '../backend/aws.js';
import { createFcmClient } from '../backend/fcm.js';

async function startTestServer(app) {
  const server = await new Promise((resolve, reject) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    listening.once('error', reject);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

test('NTESCrypto encrypts, signs, and decodes payloads matching ntes-client format', () => {
  const crypto = createNtesCrypto();
  const payload = 'service=TrainRunningMob&subService=FindTrainJson&trainNo=12951';
  const built = crypto.build(payload);
  assert.match(built, /^[0-9A-F]{32}#[0-9A-F]+$/);

  const [sig, cipherHex] = built.split('#');
  assert.equal(sig.length, 32);
  assert.equal(crypto.hash(payload), sig);
  assert.equal(crypto.decode(built), payload);
  assert.equal(crypto.decode(cipherHex), payload);

  const sampleJson = JSON.stringify({ TrainNo: '12301', TrainName: 'KOLKATA RAJDHANI' });
  const wrapped = crypto.build(sampleJson);
  assert.deepEqual(crypto.decode(wrapped), { TrainNo: '12301', TrainName: 'KOLKATA RAJDHANI' });
});

test('date format helpers convert between ISO, DD-MM-YYYY, and NTES DD-MMM-YYYY', () => {
  assert.equal(formatNtesDate('2026-05-02'), '02-May-2026');
  assert.equal(formatNtesDate('02-05-2026'), '02-May-2026');
  assert.equal(formatNtesDate('02-May-2026'), '02-May-2026');

  assert.equal(formatIrctcDate('02-May-2026'), '2026-05-02');
  assert.equal(formatIrctcDate('02-05-2026'), '2026-05-02');
  assert.equal(formatIrctcDate('2026-05-02'), '2026-05-02');
});

test('createNtesClient adapts NTES, IRCTC, and Nominatim responses to RailRelay format', async () => {
  const crypto = createNtesCrypto();
  const calls = [];
  const mockPost = async (url, body) => {
    const decodedPayload = crypto.decode(body.jsonIn);
    calls.push({ url, payload: decodedPayload });

    let responseObj = {};
    if (decodedPayload.includes('subService=GetTrainInstance')) {
      responseObj = { TrainNo: '12301', vInstanceList: [{ startDate: '02-May-2026', trainPosition: 'Running' }] };
    } else if (decodedPayload.includes('subService=ShowFullRunJson')) {
      responseObj = {
        TrainNo: '12301',
        TrainName: 'KOLKATA RAJDHANI',
        CurrentStation: 'CNB',
        CurrentStationName: 'KANPUR CENTRAL',
        LastUpdate: 'Train has departed from KANPUR CENTRAL',
        DelayDep: '15 min',
        Platform: '4',
        NextStationCode: 'PRYJ',
        NextStationName: 'PRAYAGRAJ JN',
        stations: [
          { StationCode: 'NDLS', StationName: 'NEW DELHI', STD: '16:35', DelayDep: 'On Time', Platform: '16' },
          { StationCode: 'CNB', StationName: 'KANPUR CENTRAL', STA: '22:00', STD: '22:05', DelayArr: '15 min', Platform: '4' },
        ],
      };
    } else if (decodedPayload.includes('subService=GetTrainSchedule')) {
      responseObj = {
        TrainNumber: '12301',
        TravelTime: '17:30',
        DaysOfRun: 'Daily',
        stations: [
          { StationCode: 'NDLS', StationName: 'NEW DELHI', STA: 'Source', STD: '16:35', Distance: '0', Day: '1' },
          { StationCode: 'CNB', StationName: 'KANPUR CENTRAL', STA: '22:00', STD: '22:05', Distance: '441', Day: '2' },
        ],
      };
    } else if (decodedPayload.includes('subService=TrainBtwStnJson')) {
      responseObj = {
        StationFrom: 'LUCKNOW JN.',
        StationFromCode: 'LKO',
        StationTo: 'GHAZIABAD',
        StationToCode: 'GZB',
        TotalTrains: 1,
        Trains: [
          {
            TrainNumber: '12419',
            TrainName: 'GOMTI EXPRESS',
            Source: 'LKO',
            Destination: 'NDLS',
            FromStation: 'LKO',
            toStation: 'GZB',
            FromStationName: 'LUCKNOW JN.',
            ToStationName: 'GHAZIABAD',
            DepTimeFrom: '05:45',
            ArrTimeTo: '14:13',
            TravelTime: '08:28',
            DayOfRun: 'Daily',
            TrainType: 'SUF',
            TrainTypeDesc: 'Superfast',
          },
        ],
      };
    } else if (decodedPayload.includes('subService=TrainsAtStationJson')) {
      responseObj = {
        TrainsAtStation: [
          { TrainNumber: '12301', TrainName: 'KOLKATA RAJDHANI', ETA: '16:30', ETD: '16:35', Platform: '16', DelayArr: 'On Time', DelayDep: '10 min' },
        ],
      };
    } else if (decodedPayload.includes('subService=TrainExcpInfo')) {
      responseObj = { AlertMsg: 'No Exceptional Details found for train 12301 !!!' };
    }

    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ jsonIn: crypto.build(JSON.stringify(responseObj)) }),
    };
  };

  const mockFetch = async url => {
    const s = String(url);
    if (s.includes('irctc.co.in/online-charts/api/trainComposition')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          trainNo: '12301',
          trainName: 'KOLKATA RAJDHANI',
          from: 'NDLS',
          to: 'HWH',
          remote: 'NDLS',
          cdd: [{ coachName: 'A1', classCode: '2A' }],
        }),
      };
    }
    if (s.includes('nominatim.openstreetmap.org')) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { name: 'New Delhi Railway Station', lat: '28.6429', lon: '77.2191', extratags: { 'IR:stn_code': 'NDLS' }, address: { city: 'New Delhi' } },
        ],
      };
    }
    throw new Error(`Unexpected fetch URL: ${s}`);
  };

  const client = createNtesClient({ postImpl: mockPost, fetchImpl: mockFetch, retries: 1 });

  // Live status auto-resolves startDate via GetTrainInstance
  const live = await client.fetchTrainLiveStatus({ train: '12301', fromCode: 'NDLS', toCode: 'CNB' });
  assert.equal(live.available, true);
  assert.equal(live.source, 'ntes');
  assert.equal(live.startDate, '02-May-2026');
  assert.equal(live.delayMinutes, 15);
  assert.equal(live.platform, '4');
  assert.equal(live.toStop.stationCode, 'CNB');
  assert.equal(live.fromStop.stationCode, 'NDLS');

  // Schedule / route
  const sched = await client.rail('/trains/12301');
  assert.equal(sched.data.route.length, 2);
  assert.equal(sched.data.route[0].scheduledArrival, null);
  assert.equal(sched.data.route[1].distance, 441);

  await client.fetchTrainLiveStatus({train:'12301',fromCode:'CNB',boardingDate:'2026-01-01'});
  assert.ok(calls.some(c => c.payload.includes('startDate=31-Dec-2025') && c.payload.includes('ShowFullRunJson')));

  // Trains between
  const between = await client.rail('/trains/between/LKO/GZB');
  assert.equal(between.data.trains.length, 1);
  assert.equal(between.data.trains[0].train.number, '12419');
  assert.equal(between.data.trains[0].from.departure, '05:45');

  // Station live board
  const board = await client.rail('/stations/NDLS/live', { query: { hours: 4 } });
  assert.equal(board.data.trains.length, 1);
  assert.equal(board.data.trains[0].live.delayDeparture, 10);

  // Hub discovery uses a supported station window, even for all-day searches.
  const discovery = await client.rail('/stations/NDLS/trains');
  assert.match(calls.at(-1).payload, /[&]nHr=8&/);
  assert.equal(discovery.data.trains[0].train.number, '12301');

  // IRCTC coaches
  const coaches = await client.rail('/trains/12301/coaches', { query: { boardingStation: 'NDLS', date: '2026-05-02' } });
  assert.equal(coaches.data.coaches[0].coachName, 'A1');

  // Station search (instant local 8,989-station directory)
  const stns = await client.rail('/lookup/search/stations', { query: { q: 'NDLS' } });
  assert.equal(stns.data[0].code, 'NDLS');
  assert.ok(Math.abs(stns.data[0].lat - 28.642) < 0.01);

  // Explicit AlertMsg throws NTES_ALERT without retrying
  const beforeExc = calls.length;
  await assert.rejects(() => client.rail('/trains/12301/exceptions'), err => err.code === 'NTES_ALERT');
  assert.equal(calls.length - beforeExc, 1);
});

test('NTES rejects HTTP 400 and 503 responses with a stable safe provider error', async () => {
  for (const status of [400, 503]) {
    let calls = 0;
    const client = createNtesClient({
      retries: 1,
      postImpl: async () => {
        calls += 1;
        return { ok: false, status, text: async () => JSON.stringify({ AlertMsg: 'private provider body' }) };
      },
    });
    await assert.rejects(client.rail('/stations/NDLS/live'), error =>
      error.status === 502 && error.code === 'NTES_PROVIDER_ERROR' && error.message === 'NTES provider returned an error response.'
    );
    assert.equal(calls, 2, 'existing retry count should apply to provider failures');
  }
});

test('NTES rejects unexpected response structures while preserving valid object formats', async () => {
  for (const payload of ['{}', '[]', '"unexpected"', '{"unrelated":true}']) {
    const client = createNtesClient({ retries: 0, postImpl: async () => ({ ok: true, status: 200, text: async () => payload }) });
    await assert.rejects(client.rail('/stations/NDLS/live'), error =>
      error.status === 502 && error.code === 'INVALID_RESPONSE' && error.message === 'NTES returned an invalid response.'
    );
  }

  const validClient = createNtesClient({
    retries: 0,
    postImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ TrainsAtStation: [] }) }),
  });
  const valid = await validClient.rail('/stations/NDLS/live');
  assert.equal(valid.success, true);
  assert.deepEqual(valid.data.trains, []);
});

test('NTES transport errors retain timeout and retry behavior without exposing exception messages', async () => {
  for (const [name, error, expected] of [
    ['network', new Error('private socket detail'), { status: 502, code: 'NTES_ERROR', message: 'Could not reach NTES.' }],
    ['timeout', Object.assign(new Error('private timeout detail'), { name: 'TimeoutError' }), { status: 504, code: 'NETWORK_TIMEOUT', message: 'NTES request timed out.' }],
  ]) {
    let calls = 0;
    const client = createNtesClient({ retries: 1, postImpl: async () => { calls += 1; throw error; } });
    await assert.rejects(client.rail('/stations/NDLS/live'), actual =>
      actual.status === expected.status && actual.code === expected.code && actual.message === expected.message
    , name);
    assert.equal(calls, 2);
  }
});

test('NTES provider failures serialize as safe JSON API errors', async () => {
  const client = createNtesClient({
    retries: 0,
    postImpl: async () => ({ ok: false, status: 503, text: async () => '{"detail":"private provider body"}' }),
  });
  const app = createApp({ store: createStore(), fcm: createFcmClient({ credentials: null }), railClient: client });
  const server = await startTestServer(app);
  try {
    const response = await fetch(`${server.baseUrl}/api/stations/NDLS/live`);
    const body = await response.json();
    assert.equal(response.status, 502);
    assert.deepEqual(body, {
      error: 'NTES provider returned an error response.', code: 'NTES_PROVIDER_ERROR', details: null, traceId: null, source: 'ntes',
    });
    assert.doesNotMatch(JSON.stringify(body), /private provider body/);
  } finally {
    await server.close();
  }
});

test('IRCTC coach composition validates boardingStation and maps upstream 403/5xx/errors safely', async () => {
  let fetchCalls = 0;
  const noCallClient = createNtesClient({
    retries: 0,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('should not be called');
    },
  });

  // Missing / whitespace boardingStation
  for (const blank of ['', '   ']) {
    await assert.rejects(
      () => noCallClient.rail('/trains/12951/coaches', { query: { boardingStation: blank, date: '2026-12-20' } }),
      err => err.status === 400 && err.code === 'BOARDING_STATION_REQUIRED'
    );
  }
  // Malformed boardingStation rejected before calling IRCTC
  for (const bad of ['NDLS/../BAD', 'NDLS!', 'ABCDEFGHIJK']) {
    await assert.rejects(
      () => noCallClient.rail('/trains/12951/coaches', { query: { boardingStation: bad, date: '2026-12-20' } }),
      err => err.status === 400 && err.code === 'VALIDATION_ERROR'
    );
  }
  assert.equal(fetchCalls, 0);

  // Upstream 403 and 5xx map to safe 502 IRCTC_ERROR (never expose 403 as client auth error or raw body)
  for (const [status, expectedMsg] of [
    [403, 'IRCTC coach composition is currently unavailable.'],
    [500, 'IRCTC coach composition provider returned an error.'],
    [503, 'IRCTC coach composition provider returned an error.'],
  ]) {
    const client = createNtesClient({
      retries: 0,
      fetchImpl: async () => ({ ok: false, status, json: async () => ({ error: 'secret WAF rule detail' }) }),
    });
    await assert.rejects(
      () => client.rail('/trains/12951/coaches', { query: { boardingStation: 'ndls', date: '2026-12-20' } }),
      err => err.status === 502 && err.code === 'IRCTC_ERROR' && err.message === expectedMsg && !err.message.includes('WAF')
    );
  }

  // Upstream error payload does not leak raw comp.error message
  const errPayloadClient = createNtesClient({
    retries: 0,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ error: 'internal-irctc-stack-detail' }) }),
  });
  await assert.rejects(
    () => errPayloadClient.rail('/trains/12951/coaches', { query: { boardingStation: 'NDLS', date: '2026-12-20' } }),
    err => err.status === 404 && err.code === 'CHART_UNAVAILABLE' && !err.message.includes('internal-irctc-stack-detail')
  );
});

test('IRCTC coach composition maps timeouts and network failures safely and preserves successful responses', async () => {
  for (const [name, thrown, expected] of [
    ['timeout', Object.assign(new Error('raw timeout socket'), { name: 'TimeoutError' }), { status: 504, code: 'IRCTC_TIMEOUT', message: 'IRCTC coach composition request timed out.' }],
    ['network', new Error('connect ECONNREFUSED 10.0.0.1'), { status: 502, code: 'IRCTC_UNAVAILABLE', message: 'IRCTC coach composition service is unavailable.' }],
  ]) {
    const client = createNtesClient({
      retries: 0,
      fetchImpl: async () => { throw thrown; },
    });
    await assert.rejects(
      () => client.rail('/trains/12951/coaches', { query: { boardingStation: 'NDLS', date: '2026-12-20' } }),
      err => err.status === expected.status && err.code === expected.code && err.message === expected.message,
      name
    );
  }

  // Successful response preserves full frontend-compatible shape
  const okClient = createNtesClient({
    retries: 0,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        trainNo: '12951',
        trainName: 'MUMBAI RAJDHANI',
        from: 'NDLS',
        to: 'MMCT',
        cdd: [{ coachName: 'ENG', classCode: 'ENG' }, { coachName: 'A1', classCode: '2A' }],
      }),
    }),
  });
  const res = await okClient.rail('/trains/12951/coaches', { query: { boardingStation: 'ndls', date: '2026-12-20' } });
  assert.equal(res.success, true);
  assert.equal(res.meta.source, 'irctc');
  assert.equal(res.data.trainNumber, '12951');
  assert.equal(res.data.trainName, 'MUMBAI RAJDHANI');
  assert.equal(res.data.boardingStation, 'NDLS');
  assert.equal(res.data.journeyDate, '2026-12-20');
  assert.equal(res.data.coaches.length, 2);
  assert.equal(res.data.coaches[1].coachName, 'A1');
  assert.deepEqual(res.data.composition, res.data.coaches);
});

test('searchStations returns local matches when Nominatim fails and handles fallback failures safely', async () => {
  let fetchCalls = 0;
  const failingClient = createNtesClient({
    retries: 0,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('secret nominatim network error');
    },
  });

  // Local match returns immediately without calling Nominatim
  const local = await failingClient.rail('/lookup/search/stations', { query: { q: 'NDLS' } });
  assert.equal(local.success, true);
  assert.equal(local.meta.source, 'local');
  assert.equal(local.data[0].code, 'NDLS');
  assert.equal(fetchCalls, 0);

  // Local miss + Nominatim network failure returns safe 503 without leaking exception text
  await assert.rejects(
    () => failingClient.rail('/lookup/search/stations', { query: { q: 'ZzzUnlistedHalt999' } }),
    err => err.status === 503 && err.code === 'STATION_LOOKUP_ERROR' && err.message === 'Station lookup is temporarily unavailable.'
  );
  assert.equal(fetchCalls, 1);

  // Local miss + Nominatim timeout returns safe 504 without leaking exception text
  const timeoutClient = createNtesClient({
    retries: 0,
    fetchImpl: async () => {
      throw Object.assign(new Error('secret nominatim timeout'), { name: 'TimeoutError' });
    },
  });
  await assert.rejects(
    () => timeoutClient.rail('/lookup/search/stations', { query: { q: 'ZzzUnlistedHalt998' } }),
    err => err.status === 504 && err.code === 'STATION_LOOKUP_TIMEOUT' && err.message === 'Station lookup request timed out.'
  );

  // Successful Nominatim fallback preserves existing behavior
  const okClient = createNtesClient({
    retries: 0,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ([
        { name: 'Unlisted Halt', lat: '28.5', lon: '77.1', address: { city: 'Delhi' }, extratags: { 'IR:stn_code': 'ULH' } },
      ]),
    }),
  });
  const remote = await okClient.rail('/lookup/search/stations', { query: { q: 'ZzzUnlistedHalt997' } });
  assert.equal(remote.success, true);
  assert.equal(remote.data[0].code, 'ULH');
  assert.equal(remote.data[0].name, 'Unlisted Halt');
  assert.equal(remote.data[0].lat, 28.5);
  assert.equal(remote.data[0].lng, 77.1);
});
