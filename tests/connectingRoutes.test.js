import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConnectingItineraries,
  filterUpcomingTrains,
  findConnectingRoutes,
  findInterchangeStopsFromRoutes,
  findSharedTerminalHubs,
  getIstNow,
  isDepartingAtOrAfter,
  mergeAndRankConnectingItineraries,
  resolveMinDepartureMinutes,
  shouldRunHubDiscovery,
} from '../backend/connectingRoutes.js';

describe('connectingRoutes hub discovery', () => {
  it('finds shared terminal hubs ranked by combined train frequency', () => {
    const origin = [
      { train: { number: '31541', source: { code: 'SDAH', name: 'Sealdah' }, destination: { code: 'STB', name: 'Shantipur' } } },
      { train: { number: '31612', source: { code: 'RHA', name: 'Ranaghat Jn' }, destination: { code: 'SDAH', name: 'Sealdah' } } },
      { train: { number: '31614', source: { code: 'RHA', name: 'Ranaghat Jn' }, destination: { code: 'SDAH', name: 'Sealdah' } } },
    ];
    const dest = [
      { train: { number: '33863', source: { code: 'SDAH', name: 'Sealdah' }, destination: { code: 'BNJ', name: 'Bangaon Jn' } } },
      { train: { number: '33812', source: { code: 'BNJ', name: 'Bangaon Jn' }, destination: { code: 'SDAH', name: 'Sealdah' } } },
      { train: { number: '33361', source: { code: 'BT', name: 'Barasat' }, destination: { code: 'RHA', name: 'Ranaghat Jn' } } },
    ];

    const hubs = findSharedTerminalHubs(origin, dest, 'PDX', 'BT');
    assert.equal(hubs[0].code, 'SDAH');
    assert.ok(hubs.some(h => h.code === 'RHA'));
    assert.ok(!hubs.some(h => h.code === 'PDX' || h.code === 'BT'));
  });

  it('discovers shorter intermediate junctions like DDJ ahead of terminal SDAH', () => {
    const routePdxToSdah = [
      { stationCode: 'RHA', stationName: 'Ranaghat Jn', distance: 0 },
      { stationCode: 'PDX', stationName: 'Payradanga', distance: 7 },
      { stationCode: 'DDJ', stationName: 'Dum Dum', distance: 68 },
      { stationCode: 'SDAH', stationName: 'Sealdah', distance: 75 },
    ];
    const routeSdahToBt = [
      { stationCode: 'SDAH', stationName: 'Sealdah', distance: 0 },
      { stationCode: 'DDJ', stationName: 'Dum Dum', distance: 7 },
      { stationCode: 'BT', stationName: 'Barasat', distance: 22 },
      { stationCode: 'BNJ', stationName: 'Bangaon Jn', distance: 77 },
    ];

    const interchanges = findInterchangeStopsFromRoutes(routePdxToSdah, routeSdahToBt, 'PDX', 'BT');
    assert.equal(interchanges[0].code, 'DDJ');
    assert.equal(interchanges[0].estimatedDistanceKm, 76); // (68-7) + (22-7) = 61 + 15 = 76 km
    assert.equal(interchanges[1].code, 'SDAH');
    assert.equal(interchanges[1].estimatedDistanceKm, 90); // (75-7) + (22-0) = 68 + 22 = 90 km
  });

  it('pairs X->Y and Y->Z trains and ranks the fastest total duration first', () => {
    const leg1 = [
      { train: { number: '31512', name: 'Shantipur - Sealdah Local', type: 'Suburban' }, from: { code: 'PDX', name: 'Payradanga', departure: '08:00' }, to: { code: 'DDJ', name: 'Dum Dum', arrival: '09:15' }, duration: 75 },
      { train: { number: '31514', name: 'Shantipur - Sealdah Local', type: 'Suburban' }, from: { code: 'PDX', name: 'Payradanga', departure: '09:00' }, to: { code: 'DDJ', name: 'Dum Dum', arrival: '10:25' }, duration: 85 },
    ];
    const leg2 = [
      { train: { number: '33817', name: 'Sealdah - Bangaon Local', type: 'Suburban' }, from: { code: 'DDJ', name: 'Dum Dum', departure: '09:27' }, to: { code: 'BT', name: 'Barasat', arrival: '09:57' }, duration: 30 },
      { train: { number: '33819', name: 'Sealdah - Bangaon Local', type: 'Suburban' }, from: { code: 'DDJ', name: 'Dum Dum', departure: '11:00' }, to: { code: 'BT', name: 'Barasat', arrival: '11:32' }, duration: 32 },
    ];

    const list = buildConnectingItineraries({
      leg1Trains: leg1,
      leg2Trains: leg2,
      hub: { code: 'DDJ', name: 'Dum Dum', estimatedDistanceKm: 76 },
      fromStation: { code: 'PDX', name: 'Payradanga' },
      toStation: { code: 'BT', name: 'Barasat' },
      date: '2026-12-18',
      minTransferMinutes: 8,
    });

    assert.equal(list.length, 2);
    assert.equal(list[0].legs[0].train.number, '31512');
    assert.equal(list[0].legs[1].train.number, '33817');
    assert.equal(list[0].transfers[0].waitMinutes, 12);
    assert.equal(list[0].totalDurationMinutes, 117); // 75 + 12 + 30
    assert.equal(list[0].hub.code, 'DDJ');
  });

  it('chooses the fastest hub Y across multiple candidate junctions', async () => {
    const rail = async path => {
      if (path === '/stations/PDX/trains') {
        return { data: { station: { code: 'PDX', name: 'Payradanga' }, trains: [{ train: { number: '31512', source: { code: 'RHA', name: 'Ranaghat Jn' }, destination: { code: 'SDAH', name: 'Sealdah' } } }] } };
      }
      if (path === '/stations/BT/trains') {
        return { data: { station: { code: 'BT', name: 'Barasat' }, trains: [{ train: { number: '33817', source: { code: 'SDAH', name: 'Sealdah' }, destination: { code: 'BNJ', name: 'Bangaon Jn' } } }] } };
      }
      if (path === '/trains/31512') {
        return { data: { route: [{ stationCode: 'PDX', stationName: 'Payradanga', distance: 7 }, { stationCode: 'DDJ', stationName: 'Dum Dum', distance: 68 }, { stationCode: 'SDAH', stationName: 'Sealdah', distance: 75 }] } };
      }
      if (path === '/trains/33817') {
        return { data: { route: [{ stationCode: 'SDAH', stationName: 'Sealdah', distance: 0 }, { stationCode: 'DDJ', stationName: 'Dum Dum', distance: 7 }, { stationCode: 'BT', stationName: 'Barasat', distance: 22 }] } };
      }
      if (path === '/trains/between/PDX/DDJ') {
        return { data: { trains: [{ train: { number: '31512', name: 'Local', type: 'Suburban' }, from: { code: 'PDX', name: 'Payradanga', departure: '08:00' }, to: { code: 'DDJ', name: 'Dum Dum', arrival: '09:15' }, duration: 75 }] } };
      }
      if (path === '/trains/between/DDJ/BT') {
        return { data: { trains: [{ train: { number: '33817', name: 'Local', type: 'Suburban' }, from: { code: 'DDJ', name: 'Dum Dum', departure: '09:27' }, to: { code: 'BT', name: 'Barasat', arrival: '09:57' }, duration: 30 }] } };
      }
      if (path === '/trains/between/PDX/SDAH') {
        return { data: { trains: [{ train: { number: '31512', name: 'Local', type: 'Suburban' }, from: { code: 'PDX', name: 'Payradanga', departure: '08:00' }, to: { code: 'SDAH', name: 'Sealdah', arrival: '09:35' }, duration: 95 }] } };
      }
      if (path === '/trains/between/SDAH/BT') {
        return { data: { trains: [{ train: { number: '33819', name: 'Local', type: 'Suburban' }, from: { code: 'SDAH', name: 'Sealdah', departure: '09:55' }, to: { code: 'BT', name: 'Barasat', arrival: '10:40' }, duration: 45 }] } };
      }
      return { data: { trains: [] } };
    };

    const result = await findConnectingRoutes({ rail, fromCode: 'PDX', toCode: 'BT', date: '2026-12-18', minTransferMinutes: 15 });
    assert.equal(result.bestHub.code, 'DDJ');
    assert.equal(result.itineraries[0].totalDurationMinutes, 117);
    assert.equal(result.itineraries[1].hub.code, 'SDAH');
    assert.equal(result.itineraries[1].totalDurationMinutes, 160);
  });

  it('rejects NTES cross-station road hops and long overnight waits when fast same-station hubs exist', () => {
    const railCrossStation = [
      {
        kind: 'connection',
        totalDurationMinutes: 447,
        legs: [
          { train: { number: '33761' }, from: { code: 'BT', departure: '18:57' }, to: { code: 'RHA', arrival: '20:41' } },
          { train: { number: '53172' }, from: { code: 'BDZ', departure: '01:39' }, to: { code: 'PDX', arrival: '02:24' } },
        ],
        transfers: [
          {
            station: { code: 'RHA', name: 'Ranaghat Jn' },
            waitMinutes: 298,
            changeStations: { from: { code: 'RHA' }, to: { code: 'BDZ' }, transitMinutes: 180 },
          },
        ],
      },
      {
        kind: 'connection',
        totalDurationMinutes: 1405,
        legs: [
          { train: { number: '33761' }, from: { code: 'BT', departure: '18:57' }, to: { code: 'RHA', arrival: '20:41' } },
          { train: { number: '53180' }, from: { code: 'BDZ', departure: '17:42' }, to: { code: 'PDX', arrival: '18:22' } },
        ],
        transfers: [{ station: { code: 'RHA', name: 'Ranaghat Jn' }, waitMinutes: 1261, longWait: true }],
      },
    ];

    assert.equal(shouldRunHubDiscovery(railCrossStation), true);

    const discovered = [
      {
        kind: 'connection',
        hub: { code: 'DDJ', name: 'Dum Dum' },
        totalDurationMinutes: 112,
        legs: [
          { train: { number: '33842' }, from: { code: 'BT', departure: '17:23' }, to: { code: 'DDJ', arrival: '17:50' } },
          { train: { number: '31531' }, from: { code: 'DDJ', departure: '18:02' }, to: { code: 'PDX', arrival: '19:15' } },
        ],
        transfers: [{ station: { code: 'DDJ', name: 'Dum Dum' }, waitMinutes: 12 }],
      },
    ];

    const merged = mergeAndRankConnectingItineraries(railCrossStation, discovered);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].hub.code, 'DDJ');
    assert.equal(merged[0].totalDurationMinutes, 112);
  });

  it('filters departed trains when onlyUpcoming is enabled for today (IST) and skips filter on future dates', () => {
    const nowUtc = Date.UTC(2026, 11, 18, 17, 26, 0); // 22:56 IST on 2026-12-18
    const ist = getIstNow(nowUtc);
    assert.equal(ist.date, '2026-12-18');
    assert.equal(ist.clock, '22:56');

    const todayCutoff = resolveMinDepartureMinutes({ date: '2026-12-18', onlyUpcoming: true, nowMs: nowUtc });
    const futureCutoff = resolveMinDepartureMinutes({ date: '2026-12-19', onlyUpcoming: true, nowMs: nowUtc });
    assert.equal(todayCutoff, 22 * 60 + 56);
    assert.equal(futureCutoff, null);

    const trains = [
      { train: { number: '1' }, from: { departure: '09:08' } },
      { train: { number: '2' }, from: { departure: '22:45' }, live: { delayMinutes: 20 } }, // effective 23:05 -> catchable
      { train: { number: '3' }, from: { departure: '23:15' } },
    ];
    const upcoming = filterUpcomingTrains(trains, todayCutoff, '2026-12-18');
    assert.deepEqual(upcoming.map(t => t.train.number), ['2', '3']);
    assert.equal(isDepartingAtOrAfter({ from: { date: '2026-12-19', departure: '01:00' } }, todayCutoff, '2026-12-18'), true);

    const builtUpcoming = buildConnectingItineraries({
      leg1Trains: [
        { train: { number: '101', name: 'Past' }, from: { code: 'BT', departure: '17:23' }, to: { code: 'DDJ', arrival: '17:50' }, duration: 27 },
        { train: { number: '102', name: 'Night' }, from: { code: 'BT', departure: '23:10' }, to: { code: 'DDJ', arrival: '23:36' }, duration: 26 },
      ],
      leg2Trains: [
        { train: { number: '201', name: 'Past2' }, from: { code: 'DDJ', departure: '18:02' }, to: { code: 'PDX', arrival: '19:15' }, duration: 73 },
        { train: { number: '202', name: 'Night2' }, from: { code: 'DDJ', departure: '23:55' }, to: { code: 'PDX', arrival: '01:10' }, duration: 75 },
      ],
      hub: { code: 'DDJ', name: 'Dum Dum' },
      fromStation: { code: 'BT', name: 'Barasat' },
      toStation: { code: 'PDX', name: 'Payradanga' },
      date: '2026-12-18',
      minTransferMinutes: 8,
      minDepartureMinutes: todayCutoff,
    });
    assert.equal(builtUpcoming.length, 1);
    assert.equal(builtUpcoming[0].legs[0].train.number, '102');
    assert.equal(builtUpcoming[0].legs[1].train.number, '202');
  });

  it('chooses non-backtracking hub DDJ over terminus SDAH when both carry the same train pair with equal total time', () => {
    const viaSdah = {
      kind: 'connection',
      hub: { code: 'SDAH', name: 'Sealdah', estimatedDistanceKm: 90 },
      totalDurationMinutes: 308,
      legs: [
        { train: { number: '33860' }, from: { code: 'BT', departure: '23:46' }, to: { code: 'SDAH', arrival: '00:30' }, durationMinutes: 44 },
        { train: { number: '31811' }, from: { code: 'SDAH', departure: '03:20' }, to: { code: 'PDX', arrival: '04:54' }, durationMinutes: 94 },
      ],
      transfers: [{ station: { code: 'SDAH', name: 'Sealdah' }, waitMinutes: 170 }],
    };
    const viaDdj = {
      kind: 'connection',
      hub: { code: 'DDJ', name: 'Dum Dum', estimatedDistanceKm: 76.2 },
      totalDurationMinutes: 308,
      legs: [
        { train: { number: '33860' }, from: { code: 'BT', departure: '23:46' }, to: { code: 'DDJ', arrival: '00:13' }, durationMinutes: 27 },
        { train: { number: '31811' }, from: { code: 'DDJ', departure: '03:32' }, to: { code: 'PDX', arrival: '04:54' }, durationMinutes: 82 },
      ],
      transfers: [{ station: { code: 'DDJ', name: 'Dum Dum' }, waitMinutes: 199 }],
    };

    const merged = mergeAndRankConnectingItineraries([], [viaSdah, viaDdj]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].hub.code, 'DDJ');
    assert.equal(merged[0].transfers[0].waitMinutes, 199);
    assert.equal(merged[0].totalDurationMinutes, 308);
  });

  it('prefers backtracking terminus SDAH when its express train reaches Z earliest on the physical clock, and returns multiple delay-aware choices', () => {
    const viaSdahExpress = {
      kind: 'connection',
      hub: { code: 'SDAH', name: 'Sealdah', estimatedDistanceKm: 90 },
      totalDurationMinutes: 284,
      arrivalSortMinutes: 23 * 60 + 46 + 284, // arrives 04:30
      effectiveArrivalClock: '04:30',
      legs: [
        { train: { number: '33860' }, from: { code: 'BT', departure: '23:46' }, to: { code: 'SDAH', arrival: '00:30' }, durationMinutes: 44 },
        { train: { number: '13105' }, from: { code: 'SDAH', departure: '03:10' }, to: { code: 'PDX', arrival: '04:30' }, durationMinutes: 80 },
      ],
      transfers: [{ station: { code: 'SDAH', name: 'Sealdah' }, waitMinutes: 160, risk: 'low' }],
    };
    const viaDdjLocal = {
      kind: 'connection',
      hub: { code: 'DDJ', name: 'Dum Dum', estimatedDistanceKm: 76.2 },
      totalDurationMinutes: 308,
      arrivalSortMinutes: 23 * 60 + 46 + 308, // arrives 04:54
      effectiveArrivalClock: '04:54',
      legs: [
        { train: { number: '33860' }, from: { code: 'BT', departure: '23:46' }, to: { code: 'DDJ', arrival: '00:13' }, durationMinutes: 27 },
        { train: { number: '31811' }, from: { code: 'DDJ', departure: '03:32' }, to: { code: 'PDX', arrival: '04:54' }, durationMinutes: 82 },
      ],
      transfers: [{ station: { code: 'DDJ', name: 'Dum Dum' }, waitMinutes: 199, risk: 'low' }],
    };

    const ranked = mergeAndRankConnectingItineraries([], [viaDdjLocal, viaSdahExpress], 12, { prioritizeEarliestArrival: true });
    assert.equal(ranked.length, 2);
    assert.equal(ranked[0].hub.code, 'SDAH');
    assert.equal(ranked[0].effectiveArrivalClock, '04:30');
    assert.equal(ranked[1].hub.code, 'DDJ');

    // Delay accounting: leg1 delay misses on-time leg2, while delayed leg2 opens a delay-dependent connection alongside safe choices
    const built = buildConnectingItineraries({
      leg1Trains: [
        { train: { number: '33860', name: 'Late Night' }, from: { code: 'BT', departure: '23:46' }, to: { code: 'DDJ', arrival: '00:13' }, duration: 27, live: { delayMinutes: 0 } },
      ],
      leg2Trains: [
        { train: { number: '63110', name: 'On-time Missed' }, from: { code: 'DDJ', departure: '00:15' }, to: { code: 'PDX', arrival: '01:30' }, duration: 75, live: { delayMinutes: 0 } },
        { train: { number: '63111', name: 'Delayed Catchable' }, from: { code: 'DDJ', departure: '00:10' }, to: { code: 'PDX', arrival: '01:29' }, duration: 79, live: { delayMinutes: 18 } },
        { train: { number: '31811', name: 'Safe First Morning' }, from: { code: 'DDJ', departure: '03:32' }, to: { code: 'PDX', arrival: '04:54' }, duration: 82, live: { delayMinutes: 12 } },
        { train: { number: '53171', name: 'Safe Backup' }, from: { code: 'DDJ', departure: '03:59' }, to: { code: 'PDX', arrival: '05:22' }, duration: 83, live: { delayMinutes: 3 } },
      ],
      hub: { code: 'DDJ', name: 'Dum Dum' },
      fromStation: { code: 'BT', name: 'Barasat' },
      toStation: { code: 'PDX', name: 'Payradanga' },
      date: '2026-12-18',
      minTransferMinutes: 8,
      prioritizeEarliestArrival: true,
    });

    assert.equal(built.length, 3);
    assert.equal(built[0].legs[1].train.number, '31811');
    assert.equal(built[0].effectiveArrivalClock, '05:06');
    assert.equal(built[0].transfers[0].waitMinutes, 211);
    assert.equal(built[1].legs[1].train.number, '53171');
    assert.equal(built[2].legs[1].train.number, '63111');
    assert.equal(built[2].transfers[0].delayDependent, true);
    assert.equal(built[2].effectiveArrivalClock, '01:47');
  });

  it('rejects invalid origin/destination, upstream hub codes, and upstream train identifiers before calling rail()', async () => {
    const calledPaths = [];
    const trackingRail = async path => {
      calledPaths.push(path);
      if (path === '/stations/PDX/trains') {
        return {
          data: {
            station: { code: 'PDX', name: 'Payradanga' },
            trains: [
              {
                train: {
                  number: '../evil',
                  source: { code: '..', name: 'Bad Traversal Hub' },
                  destination: { code: '%2e%2e', name: 'Encoded Bad Hub' },
                },
              },
              {
                train: {
                  number: '31912',
                  source: { code: 'SDAH', name: 'Sealdah' },
                  destination: { code: 'PDX', name: 'Payradanga' },
                },
              },
            ],
          },
        };
      }
      if (path === '/stations/BT/trains') {
        return {
          data: {
            station: { code: 'BT', name: 'Barasat' },
            trains: [
              {
                train: {
                  number: '33812%2e%2e',
                  source: { code: '..', name: 'Bad Traversal Hub' },
                  destination: { code: '%2e%2e', name: 'Encoded Bad Hub' },
                },
              },
              {
                train: {
                  number: '33812',
                  source: { code: 'SDAH', name: 'Sealdah' },
                  destination: { code: 'BT', name: 'Barasat' },
                },
              },
            ],
          },
        };
      }
      return { data: { trains: [], route: [] } };
    };

    // 1. Invalid origin / destination produce zero rail() calls
    for (const [fromCode, toCode] of [
      ['..', 'BT'],
      ['PDX', '%2e%2e'],
      ['%252e%252e', 'BT'],
      ['PDX', 'a\\b'],
      ['PDX', 'TOOLONGCODE1'],
    ]) {
      const res = await findConnectingRoutes({ rail: trackingRail, fromCode, toCode, date: '2026-12-18' });
      assert.deepEqual(res.itineraries, []);
      assert.equal(calledPaths.length, 0, `Expected zero rail calls for ${fromCode} -> ${toCode}`);
    }

    // 2. Valid origin/destination with malicious upstream hub codes & train IDs:
    //    only safe station/train paths are requested.
    await findConnectingRoutes({ rail: trackingRail, fromCode: 'pdx', toCode: 'bt', date: '2026-12-18' });
    assert.ok(calledPaths.length > 0);
    for (const p of calledPaths) {
      assert.doesNotMatch(p, /\.\.|%2e|%252e|\\|evil/i, `Unsafe upstream path requested: ${p}`);
    }
    assert.ok(calledPaths.includes('/stations/PDX/trains'));
    assert.ok(calledPaths.includes('/stations/BT/trains'));
    assert.ok(calledPaths.includes('/trains/between/PDX/SDAH'));
    assert.ok(calledPaths.includes('/trains/between/SDAH/BT'));
  });
});

it('keeps a one-sided junction in limited results and respects its running days', async () => {
  const leg = (number, departure, arrival, daysOfRun) => ({
    train: { number }, from: { departure }, to: { arrival }, daysOfRun,
  });
  const fixtures = {
    '/stations/BT/trains': [{ train: { destination: { code: 'DDJ' } } }],
    '/stations/PDX/trains': [{ train: { source: { code: 'DDJ' }, destination: { code: 'RHA', name: 'Ranaghat Jn' } } }],
    '/trains/between/BT/DDJ': [leg('1','09:00','09:30'),leg('2','09:05','09:35')],
    '/trains/between/DDJ/PDX': [leg('3','10:00','11:00')],
    '/trains/between/BT/RHA': [leg('33761','18:57','20:41','Mon,tue,wed,thu,fri,sat')],
    '/trains/between/RHA/PDX': [leg('31840','21:08','21:12','Daily')],
  };
  const search = date => findConnectingRoutes({
    date, fromCode: 'BT', toCode: 'PDX', maxItineraries: 2,
    rail: async path => ({data: { trains: fixtures[path] || [] }}),
  });
  const sat = await search('2026-12-19');
  assert.deepEqual(sat.itineraries.map(x => x.hub.code), ['DDJ','RHA']);
  assert.equal(sat.itineraries[1].transfers[0].waitMinutes, 27);
  assert.ok((await search('2026-12-20')).itineraries.every(x => x.hub.code !== 'RHA'));
});

it('joins three services only when allowed and checks the final weekday after midnight', async () => {
  const leg = (number, departure, arrival, daysOfRun) => ({
    train: { number }, from: { departure }, to: { arrival }, daysOfRun,
  });
  const data = {
    '/stations/AAA/trains': [{ train: { destination: { code: 'BBB' } } }],
    '/stations/DDD/trains': [{ train: { source: { code: 'CCC' } } }],
    '/trains/between/AAA/BBB': [leg('10001','21:00','22:00')],
    '/trains/between/BBB/CCC': [leg('10002','22:20','23:50')],
    '/trains/between/CCC/DDD': [leg('10003','00:10','01:00','Mon')],
  };
  const search = async (maxTransfers, date) => (await findConnectingRoutes({
    fromCode: 'AAA', toCode: 'DDD', date, maxTransfers, minTransferMinutes: 15,
    rail: async path => ({ data: { trains: data[path] || [] } }),
  })).itineraries;
  assert.deepEqual(await search(1, '2026-12-20'), []);
  assert.deepEqual(await search(2, '2026-12-21'), []);
  const [trip] = await search(2, '2026-12-20');
  assert.deepEqual(trip.transfers.map(t => t.waitMinutes), [20,20]);
  assert.equal(trip.legs[2].from.date, '2026-12-21');
  assert.equal(trip.totalDurationMinutes, 240);
});

it('discovers BT to PDR without station boards and labels the road transfer', async () => {
  const service = (number, from, departure, to, arrival, travelTime, daysOfRun='Daily') => ({
    train:{number}, from:{code:from,departure}, to:{code:to,arrival}, travelTime, daysOfRun,
  });
  const trains = [
    service('33534','BT','18:51','SDAH','19:35','00:44'),
    service('33535','BT','19:01','SDAH','19:45','00:44'),
    service('13019','HWH','21:40','GD','21:20','23:40'),
    service('75109','GD','05:00','PDR','05:39','00:39','Tue'),
  ];
  const paths = [];
  const rail = async path => {
    paths.push(path);
    return {data:{trains:trains.filter(t=>path==='/trains/between/'+t.from.code+'/'+t.to.code)}};
  };
  const {itineraries} = await findConnectingRoutes({
    rail,fromCode:'BT',toCode:'PDR',date:'2026-12-20',maxTransfers:2,minTransferMinutes:15,
  });
  assert.ok(paths.every(p=>p.startsWith('/trains/between/')));
  assert.equal(itineraries.length,1);
  const [trip] = itineraries;
  assert.deepEqual(trip.legs.map(l=>l.train.number),['33534','13019','75109']);
  assert.deepEqual(trip.transfers.map(t=>t.waitMinutes),[125,460]);
  assert.equal(trip.transfers[0].changeStations.to.code,'HWH');
  assert.equal(trip.legs[2].to.date,'2026-12-22');
  assert.equal(trip.totalDurationMinutes,2088);
});

it('checks nearby interchanges beyond the first six and enforces two hours for a road transfer', async () => {
  const services = {
    '/trains/between/BT/SDAH': ['19:41','19:40'].map((arrival,i)=>({
      train:{number:String(10001+i)}, from:{code:'BT',departure:'18:50'},to:{code:'SDAH',arrival},
    })),
    '/trains/between/KOAA/PDX': [{
      train:{number:'10003'},from:{code:'KOAA',departure:'21:40'},to:{code:'PDX',arrival:'23:20'},
    }],
  };
  const rail = async path=>({data:{trains:services[path]||[]}});
  const result = await findConnectingRoutes({rail, fromCode:'BT',toCode:'PDX',date:'2026-12-20',maxTransfers:1});
  assert.equal(result.itineraries.length,1);
  const trip = result.itineraries[0];
  assert.equal(trip.legs.length,2);
  assert.equal(trip.transfers[0].waitMinutes,120);
  assert.equal(trip.transfers[0].changeStations.from.code,'SDAH');
  assert.equal(trip.transfers[0].changeStations.to.code,'KOAA');
});
