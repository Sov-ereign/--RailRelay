import test from 'node:test';
import assert from 'node:assert/strict';
import { createNtesClient, createNtesCrypto, formatIrctcDate, formatNtesDate } from '../backend/ntes.js';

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
