import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FOG_BUFFER_MIN,
  DEFAULT_FOG_DELAY_THRESHOLD_MIN,
  classifyTrainTags,
  estimateRealisticDelay,
  findFogReroute,
  selectCandidateStations,
} from '../backend/fogReroute.js';

function createMockNtes({ liveByTrain = {}, routeByTrain = {}, betweenByPair = {}, exceptionsByTrain = {} } = {}) {
  return {
    async fetchTrainLiveStatus({ train }) {
      return liveByTrain[train] || { available: false, trainNumber: train, delayMinutes: 0 };
    },
    async rail(path) {
      let m = path.match(/^\/trains\/([^/]+)$/);
      if (m) {
        const t = decodeURIComponent(m[1]);
        return { success: true, data: { trainNumber: t, route: routeByTrain[t] || [] } };
      }
      m = path.match(/^\/trains\/between\/([^/]+)\/([^/]+)$/);
      if (m) {
        const key = `${decodeURIComponent(m[1])}-${decodeURIComponent(m[2])}`;
        return { success: true, data: { trains: betweenByPair[key] || [] } };
      }
      return { success: true, data: {} };
    },
    async exceptions(train) {
      return { data: exceptionsByTrain[train] || {} };
    },
  };
}

test('selectCandidateStations returns all upcoming stations before destination', () => {
  const route = [
    { stationCode: 'PURI', stationName: 'Puri' },
    { stationCode: 'LKR', stationName: 'Luckeesarai' },
    { stationCode: 'KIUL', stationName: 'Kiul Jn' },
    { stationCode: 'MKA', stationName: 'Mokama Jn' },
    { stationCode: 'PNBE', stationName: 'Patna Jn' },
  ];
  const picked = selectCandidateStations({
    route,
    currentStation: 'LKR',
    destination: 'PNBE',
  });
  assert.deepEqual(picked.map(s => s.code), ['LKR', 'KIUL', 'MKA']);
});

test('does not trigger reroute when delay is below 10 min threshold', async () => {
  const ntesClient = createMockNtes({
    liveByTrain: {
      '12801': { available: true, trainNumber: '12801', delayMinutes: 6, currentLocation: { stationCode: 'KIUL' }, isLive: true },
    },
  });
  const res = await findFogReroute({ ntesClient, currentTrain: '12801', destination: 'PNBE' });
  assert.equal(res.delayThresholdMin, DEFAULT_FOG_DELAY_THRESHOLD_MIN);
  assert.equal(res.triggered, false);
  assert.equal(res.options.length, 0);
});

test('Fog Mode applies exact, below and above delay thresholds, including custom zero', async () => {
  const check = delay => findFogReroute({
    ntesClient: createMockNtes({ liveByTrain: { '12801': { available: true, trainNumber: '12801', delayMinutes: delay, currentLocation: { stationCode: 'KIUL' }, isLive: true } } }),
    currentTrain: '12801',
    destination: 'PNBE',
  });
  assert.equal((await check(9)).triggered, false);
  assert.equal((await check(10)).triggered, true);
  assert.equal((await check(11)).triggered, true);

  const custom = delay => findFogReroute({
    ntesClient: createMockNtes({ liveByTrain: { '12801': { available: true, trainNumber: '12801', delayMinutes: delay, currentLocation: { stationCode: 'KIUL' }, isLive: true } } }),
    currentTrain: '12801', destination: 'PNBE', delayThresholdMin: 15,
  });
  assert.equal((await custom(14)).triggered, false);
  assert.equal((await custom(15)).triggered, true);

  const zeroThreshold = await findFogReroute({
    ntesClient: createMockNtes({ liveByTrain: { '12801': { available: true, trainNumber: '12801', delayMinutes: 0, currentLocation: { stationCode: 'KIUL' }, isLive: true } } }),
    currentTrain: '12801', destination: 'PNBE', delayThresholdMin: 0,
  });
  assert.equal(zeroThreshold.delayThresholdMin, 0);
  assert.equal(zeroThreshold.triggered, true);
});

test('missing status and incomplete route data fail closed without recommending a reroute', async () => {
  const missingStatus = await findFogReroute({
    ntesClient: createMockNtes(), currentTrain: '12801', destination: 'PNBE',
  });
  assert.equal(missingStatus.triggered, false);
  assert.equal(missingStatus.options.length, 0);

  const incompleteRoute = await findFogReroute({
    ntesClient: createMockNtes({
      liveByTrain: { '12801': { available: true, trainNumber: '12801', delayMinutes: 20, isLive: true } },
    }),
    currentTrain: '12801', destination: 'PNBE',
  });
  assert.equal(incompleteRoute.triggered, true);
  assert.equal(incompleteRoute.bestOption, null);
  assert.match(incompleteRoute.reason, /Could not verify PNBE/);
});

test('individual live, schedule, candidate and backup provider failures do not create false recommendations', async () => {
  const route = [
    { stationCode: 'KIUL', stationName: 'Kiul Jn', scheduledArrival: '12:00', day: 1 },
    { stationCode: 'PNBE', stationName: 'Patna Jn', scheduledArrival: '14:00', day: 1 },
  ];
  const current = { available: true, trainNumber: '18184', delayMinutes: 60, isLive: true, currentLocation: { stationCode: 'KIUL' } };

  const currentRouteFailure = {
    async rail(path) {
      if (path.endsWith('/live')) throw new Error('live route unavailable');
      if (path === '/trains/18184') return { success: true, data: { route } };
      if (path === '/trains/between/KIUL/PNBE') throw new Error('candidate lookup unavailable');
      return { success: true, data: { trains: [] } };
    },
    async fetchTrainLiveStatus() { return current; },
  };
  const candidateFailure = await findFogReroute({ ntesClient: currentRouteFailure, currentTrain: '18184', destination: 'PNBE' });
  assert.equal(candidateFailure.triggered, true);
  assert.equal(candidateFailure.bestOption, null);

  const scheduleFailure = {
    async rail(path) {
      if (path.endsWith('/live')) return { success: true, data: { trainNumber: '18184', route, delayMinutes: 60, currentLocation: { stationCode: 'KIUL' }, isLive: true } };
      if (path === '/trains/18184') throw new Error('schedule unavailable');
      return { success: true, data: { trains: [{ train: { number: '12333', name: 'Backup' }, from: { code: 'KIUL', departure: '13:20' }, to: { code: 'PNBE', arrival: '14:40' }, travelTime: '01:20', daysOfRun: 'Daily' }] } };
    },
    async fetchTrainLiveStatus({ train }) {
      if (train === '18184') return current;
      throw new Error('backup live status unavailable');
    },
    async exceptions() { throw new Error('backup exception status unavailable'); },
  };
  const backupFailure = await findFogReroute({ ntesClient: scheduleFailure, currentTrain: '18184', destination: 'PNBE' });
  assert.equal(backupFailure.triggered, true);
  assert.equal(backupFailure.options.length, 0);
  assert.equal(backupFailure.bestOption, null);
});

test('strictly requires earlier same-day arrival than current train ETA and drops late/cancelled/next-day trains', async () => {
  // Current train 18184 is 60 min late:
  // Scheduled KIUL 12:00 -> PNBE 14:00
  // Expected with delay: KIUL 13:00 (+10m buffer = 13:10) -> PNBE 15:00
  const ntesClient = createMockNtes({
    liveByTrain: {
      '18184': {
        available: true,
        trainNumber: '18184',
        trainName: 'Tata Buxar Exp',
        delayMinutes: 60,
        isLive: true,
        currentLocation: { stationCode: 'KIUL', stationName: 'Kiul Jn' },
      },
      // Scheduled 13:20 -> 14:40 (faster!), on time -> SHOULD WIN (saves 20m)
      '12333': { available: true, trainNumber: '12333', delayMinutes: 0, isLive: true, platform: '4' },
      // Scheduled 13:15 -> 14:35, BUT 40 min late -> actual ETA 15:15 > 15:00 -> MUST DROP!
      '13005': { available: true, trainNumber: '13005', delayMinutes: 40, isLive: true, platform: '2' },
    },
    routeByTrain: {
      '18184': [
        { stationCode: 'KIUL', stationName: 'Kiul Jn', scheduledArrival: '12:00', scheduledDeparture: '12:05', day: 1 },
        { stationCode: 'PNBE', stationName: 'Patna Jn', scheduledArrival: '14:00', day: 1 },
      ],
    },
    betweenByPair: {
      'KIUL-PNBE': [
        { train: { number: '12333', name: 'Vibhuti Exp' }, from: { code: 'KIUL', departure: '13:20' }, to: { code: 'PNBE', arrival: '14:40' }, travelTime: '01:20' },
        { train: { number: '13005', name: 'Delayed Mail' }, from: { code: 'KIUL', departure: '13:15' }, to: { code: 'PNBE', arrival: '14:35' }, travelTime: '01:20' },
        // Arrives 15:20 > 15:00 -> MUST DROP
        { train: { number: '15000', name: 'Slow Passenger' }, from: { code: 'KIUL', departure: '13:20' }, to: { code: 'PNBE', arrival: '15:20' }, travelTime: '02:00' },
        // Departs 01:00 (next day!) -> MUST DROP even though 01:00 < 15:00 clock
        { train: { number: '16000', name: 'Next Day Exp' }, from: { code: 'KIUL', departure: '01:00' }, to: { code: 'PNBE', arrival: '02:10' }, travelTime: '01:10' },
        // Cancelled -> MUST DROP
        { train: { number: '99999', name: 'Cancelled Spl' }, from: { code: 'KIUL', departure: '13:15' }, to: { code: 'PNBE', arrival: '14:20' }, travelTime: '01:05' },
      ],
    },
    exceptionsByTrain: {
      '99999': { Exceptions: [{ ExceptionType: 'CANCELLED' }] },
    },
  });

  const res = await findFogReroute({ ntesClient, currentTrain: '18184', destination: 'PNBE' });
  assert.equal(res.triggered, true);
  assert.equal(res.currentTrain.expectedDestArrival, '15:00');
  assert.equal(res.options.length, 1);
  assert.equal(res.bestOption.trainNumber, '12333');
  assert.equal(res.bestOption.timeSavedMinutes, 20);
  assert.deepEqual(res.bestOption.commonStations, ['KIUL', 'PNBE']);
});

test('reports clearly when no faster backup trains exist', async () => {
  const ntesClient = createMockNtes({
    liveByTrain: {
      '18184': {
        available: true,
        trainNumber: '18184',
        delayMinutes: 60,
        isLive: true,
        currentLocation: { stationCode: 'KIUL', stationName: 'Kiul Jn' },
      },
    },
    routeByTrain: {
      '18184': [
        { stationCode: 'KIUL', stationName: 'Kiul Jn', scheduledArrival: '12:00', day: 1 },
        { stationCode: 'PNBE', stationName: 'Patna Jn', scheduledArrival: '14:00', day: 1 },
      ],
    },
    betweenByPair: {
      'KIUL-PNBE': [
        { train: { number: '15000', name: 'Slow Train' }, from: { code: 'KIUL', departure: '13:20' }, to: { code: 'PNBE', arrival: '15:30' }, travelTime: '02:10' },
      ],
    },
  });

  const res = await findFogReroute({ ntesClient, currentTrain: '18184', destination: 'PNBE' });
  assert.equal(res.triggered, true);
  assert.equal(res.options.length, 0);
  assert.equal(res.bestOption, null);
  assert.match(res.reason, /No backup trains found/i);
});

test('estimateRealisticDelay prevents fake full recovery and classifyTrainTags flags Rajdhani and fast trains', () => {
  // 60 min late overall train with optimistic 0m stop delay -> floored to 30m late
  assert.equal(estimateRealisticDelay({ overallDelayMinutes: 60, stopDelayMinutes: 0 }), 30);
  // 60 min late overall with 45m stop delay -> keeps 45m
  assert.equal(estimateRealisticDelay({ overallDelayMinutes: 60, stopDelayMinutes: 45 }), 45);
  // On-time overall -> 0
  assert.equal(estimateRealisticDelay({ overallDelayMinutes: 0, stopDelayMinutes: 0 }), 0);

  const raj = classifyTrainTags({ trainName: 'Kolkata Rajdhani', trainType: 'RAJ', durationMinutes: 90, currentSegmentDuration: 120 });
  assert.ok(raj.tags.some(t => t.label === 'RAJDHANI'));
  assert.ok(raj.tags.some(t => t.label === 'FAST'));
  assert.ok(raj.priorityScore >= 5);
});

test('findFogReroute guards bufferMinutes against NaN/invalid inputs and preserves defaults', async () => {
  const ntesClient = createMockNtes({
    liveByTrain: {
      '12301': { available: true, trainNumber: '12301', delayMinutes: 0, isLive: true },
    },
    routeByTrain: {
      '12301': [
        { stationCode: 'NDLS', stationName: 'New Delhi', scheduledDeparture: '16:55', day: 1 },
        { stationCode: 'CNB', stationName: 'Kanpur Central', scheduledArrival: '21:30', day: 1 },
      ],
    },
  });

  const cases = [
    ['valid positive number', 12, 12],
    ['valid numeric string', '8', 8],
    ['valid zero', 0, 0],
    ['valid zero string', '0', 0],
    ['negative clamped to zero', -5, 0],
    ['missing undefined', undefined, DEFAULT_FOG_BUFFER_MIN],
    ['null', null, DEFAULT_FOG_BUFFER_MIN],
    ['empty string', '', DEFAULT_FOG_BUFFER_MIN],
    ['whitespace string', '   ', DEFAULT_FOG_BUFFER_MIN],
    ['boolean false', false, DEFAULT_FOG_BUFFER_MIN],
    ['non-numeric string', 'abc', DEFAULT_FOG_BUFFER_MIN],
    ['NaN', Number.NaN, DEFAULT_FOG_BUFFER_MIN],
    ['Infinity', Number.POSITIVE_INFINITY, DEFAULT_FOG_BUFFER_MIN],
  ];

  for (const [label, bufferMinutes, expected] of cases) {
    const res = await findFogReroute({
      ntesClient,
      currentTrain: '12301',
      destination: 'CNB',
      bufferMinutes,
    });
    assert.equal(res.bufferMinutes, expected, label);
    assert.ok(Number.isFinite(res.bufferMinutes), `bufferMinutes must be finite for ${label}`);
  }
});
