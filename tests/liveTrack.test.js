import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import {
  buildStationDirectionsUrl,
  extractCoachPositionText,
  formatClock12,
  formatJourneyDateChip,
  formatRelativeTime,
  isMobileSpotViewport,
  matchGpsToRoute,
  projectPointToSegmentKm,
  resolveApiPosition,
  resolveCoachBoardingStation,
} from '../ui/domain/liveTrack.js';
import { watchCoordinates } from '../ui/services/location.js';

const sampleRoute = [
  { stationCode: 'BT', stationName: 'Barasat Junction', lat: 22.7219, lng: 88.4811, distance: 0, scheduledDeparture: '18:01', expectedDeparture: '18:06', delayDeparture: 5, platform: '3', status: 'departed' },
  { stationCode: 'HDP', stationName: 'Hridaypur', lat: 22.7052, lng: 88.4694, distance: 2, scheduledArrival: '18:03', expectedArrival: '18:07', delayArrival: 4, scheduledDeparture: '18:04', expectedDeparture: '18:09', delayDeparture: 5, platform: '1', status: 'departed' },
  { stationCode: 'MMG', stationName: 'Madhyamgram', lat: 22.6879, lng: 88.4581, distance: 4, scheduledArrival: '18:06', expectedArrival: '18:10', delayArrival: 4, scheduledDeparture: '18:07', expectedDeparture: '18:11', delayDeparture: 4, platform: '1', status: 'upcoming' },
  { stationCode: 'SDAH', stationName: 'Sealdah', lat: 22.5675, lng: 88.3709, distance: 22, scheduledArrival: '18:54', expectedArrival: '18:58', delayArrival: 4, platform: '9', status: 'upcoming' },
];

describe('liveTrack GPS matching', () => {
  it('locks onto a station when user is within the station threshold', () => {
    const result = matchGpsToRoute({
      position: { latitude: 22.7222, longitude: 88.4813, accuracy: 20, speedKmh: 0 },
      route: sampleRoute,
    });
    assert.equal(result.source, 'gps');
    assert.equal(result.onRoute, true);
    assert.equal(result.status, 'at-station');
    assert.equal(result.stopIndex, 0);
    assert.equal(result.label, 'At Barasat Junction');
  });

  it('interpolates between two stations when user is traveling along the track corridor', () => {
    const midLat = (22.7052 + 22.6879) / 2;
    const midLng = (88.4694 + 88.4581) / 2;
    const result = matchGpsToRoute({
      position: { latitude: midLat, longitude: midLng, accuracy: 15, speedKmh: 48 },
      route: sampleRoute,
    });
    assert.equal(result.source, 'gps');
    assert.equal(result.onRoute, true);
    assert.equal(result.status, 'between-stations');
    assert.equal(result.fromIndex, 1);
    assert.equal(result.toIndex, 2);
    assert.ok(result.progress > 0.4 && result.progress < 0.6);
    assert.equal(result.speedKmh, 48);
    assert.equal(result.label, 'Between Hridaypur & Madhyamgram');
  });

  it('falls back to API mode when user is not on the train or near any station', () => {
    const result = matchGpsToRoute({
      position: { latitude: 28.6417, longitude: 77.2202, accuracy: 25 },
      route: sampleRoute,
    });
    assert.equal(result.source, 'api');
    assert.equal(result.onRoute, false);
    assert.equal(result.status, 'off-route');
    assert.match(result.reason, /Showing live API status/);
  });

  it('uses external coordsByCode map when route stops omit inline coordinates', () => {
    const routeWithoutCoords = sampleRoute.map(({ lat, lng, ...rest }) => rest);
    const coordsByCode = {
      HDP: { lat: 22.7052, lng: 88.4694 },
      MMG: { lat: 22.6879, lng: 88.4581 },
    };
    const result = matchGpsToRoute({
      position: { latitude: 22.7054, longitude: 88.4695 },
      route: routeWithoutCoords,
      coordsByCode,
    });
    assert.equal(result.source, 'gps');
    assert.equal(result.onRoute, true);
    assert.equal(result.stopIndex, 1);
    assert.equal(result.label, 'At Hridaypur');
  });

  it('returns no-coords fallback cleanly when no station coordinates exist', () => {
    const routeWithoutCoords = sampleRoute.map(({ lat, lng, ...rest }) => rest);
    const result = matchGpsToRoute({
      position: { latitude: 22.7052, longitude: 88.4694 },
      route: routeWithoutCoords,
    });
    assert.equal(result.source, 'api');
    assert.equal(result.onRoute, false);
    assert.equal(result.status, 'no-coords');
  });

  it('projects a point orthogonally onto a segment', () => {
    const proj = projectPointToSegmentKm(
      { lat: 22.70, lng: 88.47 },
      { lat: 22.70, lng: 88.46 },
      { lat: 22.70, lng: 88.48 }
    );
    assert.ok(Math.abs(proj.progress - 0.5) < 0.01);
    assert.ok(proj.distanceToSegmentKm < 0.05);
  });
});

describe('liveTrack API position resolution', () => {
  it('places train between previousHalt and nextHalt using remaining distance', () => {
    const pos = resolveApiPosition({
      live: {
        isLive: true,
        status: 'running',
        previousHalt: { stationCode: 'MMG' },
        nextHalt: { stationCode: 'SDAH', distance: 9 },
        currentLocation: { speedKmh: 62 },
      },
      route: sampleRoute,
    });
    assert.equal(pos.source, 'api');
    assert.equal(pos.status, 'between-stations');
    assert.equal(pos.fromIndex, 2);
    assert.equal(pos.toIndex, 3);
    assert.equal(pos.progress, 0.5);
    assert.equal(pos.speedKmh, 62);
    assert.equal(pos.label, 'Between Madhyamgram & Sealdah');
  });

  it('handles arrived, not-started, and schedule-only states', () => {
    const arrived = resolveApiPosition({ live: { status: 'arrived' }, route: sampleRoute });
    assert.equal(arrived.status, 'arrived');
    assert.equal(arrived.stopIndex, 3);
    assert.equal(arrived.label, 'Arrived Sealdah');

    const notStarted = resolveApiPosition({ live: { status: 'not-started' }, route: sampleRoute });
    assert.equal(notStarted.status, 'not-started');
    assert.equal(notStarted.stopIndex, 0);

    const scheduleOnly = resolveApiPosition({ live: null, route: sampleRoute });
    assert.equal(scheduleOnly.source, 'schedule');
    assert.equal(scheduleOnly.stopIndex, -1);
  });

  it('infers position from route stop statuses when currentLocation is absent', () => {
    const pos = resolveApiPosition({ live: { isLive: true, status: 'running' }, route: sampleRoute });
    assert.equal(pos.status, 'between-stations');
    assert.equal(pos.fromIndex, 1);
    assert.equal(pos.toIndex, 2);
  });
});

describe('liveTrack formatters and directions URL', () => {
  it('formats 12-hour clock, relative time, date chip, and directions URL', () => {
    assert.equal(formatClock12('18:03'), '6:03 PM');
    assert.equal(formatClock12('00:05'), '12:05 AM');
    assert.equal(formatClock12('2026-12-18T18:54:00+05:30'), '6:54 PM');
    assert.equal(formatClock12(''), '---');

    const baseNow = Date.parse('2026-12-18T15:00:00Z');
    assert.equal(formatRelativeTime(baseNow - 20_000, baseNow), 'just now');
    assert.equal(formatRelativeTime(baseNow - 5 * 60_000, baseNow), '5 min ago');
    assert.equal(formatRelativeTime(baseNow - 2 * 3600_000, baseNow), '2 hours ago');

    assert.equal(formatJourneyDateChip('2026-12-18'), 'Dec 18, Fri');

    const url = buildStationDirectionsUrl(sampleRoute[0]);
    assert.match(url, /google\.com\/maps\/dir\/\?api=1&destination=22\.7219%2C88\.4811/);

    assert.equal(extractCoachPositionText({ data: { coachPosition: 'ENG-GEN-S1-S2-B1-A1' } }), 'ENG-GEN-S1-S2-B1-A1');
    assert.equal(extractCoachPositionText({ data: { coaches: [{ code: 'ENG' }, { code: 'S1' }] } }), 'ENG · S1');
    assert.equal(extractCoachPositionText({ data: { coaches: [{ coachName: 'ENG' }, { coachName: 'A1' }, { coachName: 'B2' }] } }), 'ENG · A1 · B2');
    assert.equal(extractCoachPositionText({ data: { composition: [{ coachName: 'S1' }, { code: 'S2' }, { label: 'S3' }, { name: 'GEN' }] } }), 'S1 · S2 · S3 · GEN');
    assert.equal(extractCoachPositionText({ data: { coaches: [{ coachName: '' }, {}] } }), '');
    assert.equal(extractCoachPositionText({ data: { coachPosition: '' } }), '');
    assert.equal(extractCoachPositionText({ data: { coachPosition: 'Unavailable' } }), '');
    assert.equal(extractCoachPositionText(null), '');
  });

  it('resolves coach boarding station from matching journey leg or route origin without guessing', () => {
    assert.equal(
      resolveCoachBoardingStation({
        train: '12951',
        activeJourney: { legs: [{ train: '12301', stationFromCode: 'HWH' }, { train: '12951', stationFromCode: 'ndls' }] },
        liveData: { route: [{ stationCode: 'MMCT' }] },
      }),
      'NDLS'
    );
    assert.equal(
      resolveCoachBoardingStation({
        train: '12951',
        activeJourney: { legs: [{ train: '12301', stationFromCode: 'HWH' }] },
        liveData: { route: [{ stationCode: 'bct' }] },
        schedData: { route: [{ stationCode: 'NDLS' }] },
      }),
      'BCT'
    );
    assert.equal(
      resolveCoachBoardingStation({
        train: '12951',
        liveData: { route: [] },
        schedData: { route: [{ station: { code: 'PNBE' } }] },
      }),
      'PNBE'
    );
    assert.equal(
      resolveCoachBoardingStation({
        train: '12951',
        liveData: { fromCode: 'NDLS' },
      }),
      'NDLS'
    );
    // Rejects invalid / missing codes rather than guessing
    assert.equal(
      resolveCoachBoardingStation({
        train: '12951',
        activeJourney: { legs: [{ train: '12951', stationFromCode: 'NDLS/../BAD' }] },
        liveData: { route: [{ stationCode: '' }] },
        schedData: { route: [{ stationName: 'New Delhi' }] },
      }),
      ''
    );
    assert.equal(resolveCoachBoardingStation({ train: '12951' }), '');
  });
});

describe('watchCoordinates', () => {
  it('streams native watch positions and converts m/s speed to km/h', async () => {
    let callbackRef = null;
    let clearedId = null;
    const positions = [];
    const stop = await watchCoordinates(
      pos => positions.push(pos),
      () => {},
      {},
      {
        isNativePlatform: () => true,
        isInsecureContext: false,
        isSupported: true,
        geolocation: {
          checkPermissions: async () => ({ location: 'granted', coarseLocation: 'granted' }),
          watchPosition: async (_opts, cb) => {
            callbackRef = cb;
            return 'watch-1';
          },
          clearWatch: async ({ id }) => {
            clearedId = id;
          },
        },
      }
    );

    callbackRef({ coords: { latitude: 22.72, longitude: 88.48, accuracy: 12, speed: 10 }, timestamp: 1234 });
    assert.equal(positions.length, 1);
    assert.equal(positions[0].speedKmh, 36);
    assert.equal(positions[0].accuracy, 12);

    stop();
    await Promise.resolve();
    assert.equal(clearedId, 'watch-1');
  });
});

describe('LiveTrackView markup', () => {
  it('renders full-screen anchored layout, hides Coaches when unavailable, and shows Coaches when available', async () => {
    const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
    try {
      const { default: LiveTrackView } = await server.ssrLoadModule('/ui/components/LiveTrackView.jsx');
      const { default: AppShell } = await server.ssrLoadModule('/ui/components/AppShell.jsx');
      const baseProps = {
        fullScreen: true,
        selected: '33812',
        live: {
          trainNumber: '33812',
          trainName: 'Bangaon - Sealdah Local',
          isLive: true,
          status: 'not-started',
          delayMinutes: 0,
          startDate: '2026-12-19',
          lastUpdatedAt: new Date(Date.now() - 120_000).toISOString(),
          route: sampleRoute,
        },
        schedule: null,
        date: '2026-12-19',
        alarmStop: 'SDAH',
        setAlarmStop: () => {},
        alarmMinutes: 15,
        setAlarmMinutes: () => {},
        alarmArmed: false,
        onBack: () => {},
        onChangeTrain: () => {},
        onOpenMenu: () => {},
      };

      const yardRoute = [
        { stationCode: 'BEH', stationName: 'Bagdihi', intermediateStations: [{ code: 'JSRY', name: 'Jharsuguda R - Yard' }] },
        { stationCode: 'JSG', stationName: 'Jharsuguda Jn' },
        { stationCode: 'PURI', stationName: 'Puri' },
      ];
      for (const status of ['Arrived at Jharsuguda R - Yard', 'terminated', 'Departed from Jharsuguda R - Yard']) {
        const live = { isLive: true, route: yardRoute, status, arrivedDestination: status === 'terminated',
          currentLocation: { stationCode: 'JSRY' }, nextHalt: { stationCode: 'JSG' } };
        const html = renderToStaticMarkup(React.createElement(LiveTrackView, { ...baseProps, selected: '18451', live }));
        assert.equal(html.match(/>LIVE<\/span>/g)?.length, 1);
        assert.equal(html.match(/class="wimt-train-marker /g)?.length, 1);
        assert.match(html, /Last reported at Jharsuguda R - Yard/);
        assert.doesNotMatch(html, /Arrived Puri/i);
      }

      const htmlNoCoach = renderToStaticMarkup(React.createElement(LiveTrackView, { ...baseProps, coachText: '' }));
      assert.match(htmlNoCoach, /wimt-shell is-fullscreen/);
      assert.match(htmlNoCoach, /wimt-top-anchor/);
      assert.match(htmlNoCoach, /wimt-scroll-area/);
      assert.match(htmlNoCoach, /wimt-bottom-dock/);
      assert.match(htmlNoCoach, /Bangaon - Sealdah Local/);
      assert.match(htmlNoCoach, /NOT STARTED/);
      assert.match(htmlNoCoach, /Inside this train\?/);
      assert.match(htmlNoCoach, /role="switch"/);
      assert.match(htmlNoCoach, /Get directions/);
      assert.match(htmlNoCoach, /Refresh live train status/);
      assert.doesNotMatch(htmlNoCoach, />Coaches</);

      const htmlWithCoach = renderToStaticMarkup(React.createElement(LiveTrackView, { ...baseProps, coachText: 'ENG-GEN-D1' }));
      assert.match(htmlWithCoach, /Coaches/);

      const shellHtml = renderToStaticMarkup(
        React.createElement(AppShell, { activeTab: 'home', onNavigate: () => {} }, null)
      );
      assert.doesNotMatch(shellHtml, /aria-label="Open menu"/);
      assert.match(shellHtml, /Journey Planner/);

      const { default: SpotTrainView } = await server.ssrLoadModule('/ui/components/SpotTrainView.jsx');
      const spotLoadingHtml = renderToStaticMarkup(
        React.createElement(SpotTrainView, { initialTrain: '33432', onBack: () => {}, onOpenMenu: () => {} })
      );
      assert.match(spotLoadingHtml, /Train 33432/);
      assert.match(spotLoadingHtml, /Fetching live running status/);
      assert.doesNotMatch(spotLoadingHtml, /Where is your/);

      const spotPickerHtml = renderToStaticMarkup(
        React.createElement(SpotTrainView, { initialTrain: '', onBack: () => {}, onOpenMenu: () => {} })
      );
      assert.match(spotPickerHtml, /Where is your/);
    } finally {
      await server.close();
    }
  });
});

describe('SpotTrainView recent history helpers', () => {
  it('deduplicates, moves re-spotted trains to the front, caps at 5, and removes items', async () => {
    const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
    try {
      const { MAX_SPOT_HISTORY, recordSpotHistory, removeSpotHistoryItem } = await server.ssrLoadModule('/ui/components/SpotTrainView.jsx');
      assert.equal(MAX_SPOT_HISTORY, 5);

      let list = [];
      for (const n of ['12301', '12302', '12303', '12304', '12305', '12306']) {
        list = recordSpotHistory(list, { train: n, trainName: `Express ${n}`, from: 'NDLS', to: 'HWH' });
      }
      assert.equal(list.length, 5);
      assert.deepEqual(list.map(i => i.train), ['12306', '12305', '12304', '12303', '12302']);

      // Re-spotting an existing train promotes it to the top without duplicating
      list = recordSpotHistory(list, { train: '12303', trainName: 'Updated 12303', from: 'NDLS', to: 'HWH' });
      assert.equal(list.length, 5);
      assert.deepEqual(list.map(i => i.train), ['12303', '12306', '12305', '12304', '12302']);
      assert.equal(list[0].trainName, 'Updated 12303');

      // Empty train number is ignored
      assert.equal(recordSpotHistory(list, { train: '  ' }).length, 5);

      // Removing an item drops only that train
      list = removeSpotHistoryItem(list, '12305');
      assert.deepEqual(list.map(i => i.train), ['12303', '12306', '12304', '12302']);
    } finally {
      await server.close();
    }
  });
});

describe('isMobileSpotViewport responsive routing threshold', () => {
  it('uses separate Spot Train screen at <= 760px and keeps desktop inline above 760px', () => {
    assert.equal(isMobileSpotViewport(null), false);
    assert.equal(isMobileSpotViewport({ matchMedia: q => ({ matches: q === '(max-width: 760px)' }) }), true);
    assert.equal(isMobileSpotViewport({ matchMedia: () => ({ matches: false }) }), false);
    assert.equal(isMobileSpotViewport({ innerWidth: 760 }), true);
    assert.equal(isMobileSpotViewport({ innerWidth: 761 }), false);
  });
});

describe('SpotTrainView coach composition probe', () => {
  it('includes boardingStation when valid, handles coachName/403 cleanly, and skips when station code is missing or invalid', async () => {
    const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
    try {
      const { probeCoachComposition } = await server.ssrLoadModule('/ui/components/SpotTrainView.jsx');

      // 1. Valid matching journey leg station code -> included in coaches API query and parses coachName
      const calls = [];
      const coachOutputs = [];
      const okPromise = probeCoachComposition({
        train: '12951',
        date: '2026-12-20',
        activeJourney: { legs: [{ train: '12951', stationFromCode: 'ndls' }] },
        liveData: { route: [{ stationCode: 'MMCT' }] },
        fetchImpl: async url => {
          calls.push(url);
          return {
            ok: true,
            json: async () => ({ data: { coaches: [{ coachName: 'ENG' }, { coachName: 'A1' }] } }),
          };
        },
        onCoachText: text => coachOutputs.push(text),
      });
      assert.ok(okPromise);
      await okPromise;
      assert.equal(calls.length, 1);
      const parsedUrl = new URL(calls[0], 'http://localhost');
      assert.equal(parsedUrl.pathname, '/api/trains/12951/coaches');
      assert.equal(parsedUrl.searchParams.get('date'), '2026-12-20');
      assert.equal(parsedUrl.searchParams.get('boardingStation'), 'NDLS');
      assert.deepEqual(coachOutputs, ['ENG · A1']);

      // 2. Falls back to route origin code and clears coach text cleanly on upstream 403
      calls.length = 0;
      coachOutputs.length = 0;
      const fallbackPromise = probeCoachComposition({
        train: '12951',
        date: '2026-12-20',
        liveData: { route: [{ stationCode: 'bct' }] },
        fetchImpl: async url => {
          calls.push(url);
          return { ok: false, status: 403, json: async () => ({ code: 'IRCTC_ERROR' }) };
        },
        onCoachText: text => coachOutputs.push(text),
      });
      assert.ok(fallbackPromise);
      await fallbackPromise;
      assert.equal(calls.length, 1);
      assert.equal(new URL(calls[0], 'http://localhost').searchParams.get('boardingStation'), 'BCT');
      assert.deepEqual(coachOutputs, ['']);

      // 3. Skips request entirely when no valid station code exists
      calls.length = 0;
      coachOutputs.length = 0;
      const skipped = probeCoachComposition({
        train: '12951',
        date: '2026-12-20',
        activeJourney: { legs: [{ train: '12951', stationFromCode: 'BAD/CODE' }] },
        liveData: { route: [{ stationName: 'New Delhi' }] },
        schedData: { route: [{ stationCode: '' }] },
        fetchImpl: async url => {
          calls.push(url);
          throw new Error('Should not call coaches API without valid boardingStation');
        },
        onCoachText: text => coachOutputs.push(text),
      });
      assert.equal(skipped, null);
      assert.equal(calls.length, 0);
      assert.deepEqual(coachOutputs, []);
    } finally {
      await server.close();
    }
  });
});

describe('LiveTrackView station coordinate loader', () => {
  it('retries after 401, 429, and network failures, caches successes, and prevents duplicate concurrent requests', async () => {
    const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
    try {
      const { createStationCoordsState, loadMissingStationCoords } = await server.ssrLoadModule('/ui/components/LiveTrackView.jsx');
      const state = createStationCoordsState();
      const stations = [{ code: 'NDLS', name: 'New Delhi' }];
      const fetchedCoords = [];
      let finishCount = 0;

      // 1. 401 failure does not cache fetchedFor and allows retry
      const r401 = await loadMissingStationCoords({
        train: '12919',
        stations,
        state,
        fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
        onSuccess: c => fetchedCoords.push(c),
        onFinish: () => { finishCount += 1; },
      });
      assert.equal(r401.status, 'error');
      assert.equal(r401.httpStatus, 401);
      assert.equal(state.fetchedFor, '');
      assert.equal(state.inFlightFor, '');

      // 2. 429 failure does not cache fetchedFor and allows retry
      const r429 = await loadMissingStationCoords({
        train: '12919',
        stations,
        state,
        fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }),
        onSuccess: c => fetchedCoords.push(c),
        onFinish: () => { finishCount += 1; },
      });
      assert.equal(r429.status, 'error');
      assert.equal(r429.httpStatus, 429);
      assert.equal(state.fetchedFor, '');
      assert.equal(state.inFlightFor, '');

      // 3. Network error does not cache fetchedFor and allows retry
      const rNet = await loadMissingStationCoords({
        train: '12919',
        stations,
        state,
        fetchImpl: async () => { throw new Error('Network down'); },
        onSuccess: c => fetchedCoords.push(c),
        onFinish: () => { finishCount += 1; },
      });
      assert.equal(rNet.status, 'error');
      assert.equal(rNet.httpStatus, 0);
      assert.equal(state.fetchedFor, '');
      assert.equal(state.inFlightFor, '');

      // 3.5. Invalid JSON payload does not cache fetchedFor, resets loading, and allows retry
      const rBadJson = await loadMissingStationCoords({
        train: '12919',
        stations,
        state,
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Bad JSON'); } }),
        onSuccess: c => fetchedCoords.push(c),
        onFinish: () => { finishCount += 1; },
      });
      assert.equal(rBadJson.status, 'error');
      assert.equal(state.fetchedFor, '');
      assert.equal(state.inFlightFor, '');

      // 4. Duplicate concurrent call is suppressed while first call is in flight
      let resolveFetch;
      let fetchCalls = 0;
      const pendingFetch = () => new Promise(resolve => {
        fetchCalls += 1;
        resolveFetch = resolve;
      });
      const p1 = loadMissingStationCoords({
        train: '12919',
        stations,
        state,
        fetchImpl: pendingFetch,
        onSuccess: c => fetchedCoords.push(c),
        onFinish: () => { finishCount += 1; },
      });
      const p2 = await loadMissingStationCoords({
        train: '12919',
        stations,
        state,
        fetchImpl: pendingFetch,
        onSuccess: c => fetchedCoords.push(c),
        onFinish: () => { finishCount += 1; },
      });
      assert.equal(p2.status, 'in-flight');
      assert.equal(fetchCalls, 1);

      resolveFetch({
        ok: true,
        status: 200,
        json: async () => ({ coords: { NDLS: { lat: 28.6417, lng: 77.2202 } } }),
      });
      const rOk = await p1;
      assert.equal(rOk.status, 'success');
      assert.equal(state.fetchedFor, '12919');
      assert.equal(state.inFlightFor, '');
      assert.equal(fetchedCoords.length, 1);
      assert.deepEqual(fetchedCoords[0], { NDLS: { lat: 28.6417, lng: 77.2202 } });

      // 5. Subsequent call for the same train hits cache without refetching
      const rCached = await loadMissingStationCoords({
        train: '12919',
        stations,
        state,
        fetchImpl: async () => { throw new Error('Should not refetch cached train'); },
        onSuccess: c => fetchedCoords.push(c),
      });
      assert.equal(rCached.status, 'cached');
      assert.equal(finishCount, 5);
    } finally {
      await server.close();
    }
  });

  it('completes cleanly across StrictMode re-invocation and route.length changes without dropping response or sticking loading', async () => {
    const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
    try {
      const { createStationCoordsState, loadMissingStationCoords } = await server.ssrLoadModule('/ui/components/LiveTrackView.jsx');

      // Scenario A: React StrictMode mount -> cleanup -> remount while request is active
      const strictState = createStationCoordsState('33812');
      let strictLoading = false;
      let strictFetchCalls = 0;
      let resolveStrict;
      const appliedStrict = [];

      const firstRun = loadMissingStationCoords({
        train: '33812',
        stations: [{ code: 'BNJ', name: 'Bangaon' }],
        state: strictState,
        fetchImpl: () => new Promise(resolve => {
          strictFetchCalls += 1;
          resolveStrict = resolve;
        }),
        onStart: () => { strictLoading = true; },
        onSuccess: c => appliedStrict.push(c),
        onFinish: () => { strictLoading = false; },
      });
      assert.equal(strictLoading, true);
      assert.equal(strictState.inFlightFor, '33812');

      // Simulated StrictMode unmount then immediate remount
      strictState.mounted = false;
      strictState.mounted = true;

      // Second effect run sees active in-flight request (no duplicate fetch)
      const secondRun = await loadMissingStationCoords({
        train: '33812',
        stations: [{ code: 'BNJ', name: 'Bangaon' }, { code: 'SDAH', name: 'Sealdah' }],
        state: strictState,
        fetchImpl: async () => {
          strictFetchCalls += 1;
          throw new Error('Must not duplicate in-flight request');
        },
        onStart: () => { strictLoading = true; },
        onSuccess: c => appliedStrict.push(c),
        onFinish: () => { strictLoading = false; },
      });
      assert.equal(secondRun.status, 'in-flight');
      assert.equal(strictFetchCalls, 1);

      resolveStrict({
        ok: true,
        status: 200,
        json: async () => ({ coords: { BNJ: { lat: 23.043, lng: 88.831 } } }),
      });
      const firstResult = await firstRun;
      assert.equal(firstResult.status, 'success');
      assert.equal(strictLoading, false);
      assert.equal(strictState.inFlightFor, '');
      assert.equal(strictState.fetchedFor, '33812');
      assert.deepEqual(appliedStrict, [{ BNJ: { lat: 23.043, lng: 88.831 } }]);

      // Scenario B: route.length changes while request is in flight (no unmount)
      const routeState = createStationCoordsState('12952');
      let routeLoading = false;
      let routeFetchCalls = 0;
      let resolveRoute;
      const appliedRoute = [];

      const routeRun1 = loadMissingStationCoords({
        train: '12952',
        stations: [{ code: 'MMCT', name: 'Mumbai Central' }],
        state: routeState,
        fetchImpl: () => new Promise(resolve => {
          routeFetchCalls += 1;
          resolveRoute = resolve;
        }),
        onStart: () => { routeLoading = true; },
        onSuccess: c => appliedRoute.push(c),
        onFinish: () => { routeLoading = false; },
      });
      const routeRun2 = await loadMissingStationCoords({
        train: '12952',
        stations: [{ code: 'MMCT', name: 'Mumbai Central' }, { code: 'NDLS', name: 'New Delhi' }],
        state: routeState,
        fetchImpl: async () => {
          routeFetchCalls += 1;
          throw new Error('Must not duplicate during route.length update');
        },
        onStart: () => { routeLoading = true; },
        onSuccess: c => appliedRoute.push(c),
        onFinish: () => { routeLoading = false; },
      });
      assert.equal(routeRun2.status, 'in-flight');
      assert.equal(routeFetchCalls, 1);

      resolveRoute({
        ok: true,
        status: 200,
        json: async () => ({ coords: { MMCT: { lat: 18.969, lng: 72.819 } } }),
      });
      assert.equal((await routeRun1).status, 'success');
      assert.equal(routeLoading, false);
      assert.equal(routeState.inFlightFor, '');
      assert.equal(routeState.fetchedFor, '12952');
      assert.equal(appliedRoute.length, 1);
    } finally {
      await server.close();
    }
  });

  it('ignores stale responses after train switch or component unmount and resets inFlightFor cleanly', async () => {
    const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
    try {
      const { createStationCoordsState, loadMissingStationCoords } = await server.ssrLoadModule('/ui/components/LiveTrackView.jsx');

      // Scenario A: selected train changes from A -> B while A is in flight
      let stateA = createStationCoordsState('12919');
      let resolveA;
      let finishA = 0;
      const appliedA = [];
      let loading = false;

      const reqA = loadMissingStationCoords({
        train: '12919',
        stations: [{ code: 'NDLS', name: 'New Delhi' }],
        state: stateA,
        fetchImpl: () => new Promise(resolve => { resolveA = resolve; }),
        onStart: () => { loading = true; },
        onSuccess: c => appliedA.push(c),
        onFinish: () => { finishA += 1; loading = false; },
      });

      // Mirror LiveTrackView train-switch effect
      stateA.mounted = false;
      stateA.activeTrain = '';
      const stateB = createStationCoordsState('12952');
      loading = false;

      let resolveB;
      const appliedB = [];
      const reqB = loadMissingStationCoords({
        train: '12952',
        stations: [{ code: 'MMCT', name: 'Mumbai Central' }],
        state: stateB,
        fetchImpl: () => new Promise(resolve => { resolveB = resolve; }),
        onStart: () => { loading = true; },
        onSuccess: c => appliedB.push(c),
        onFinish: () => { loading = false; },
      });

      // Stale A resolves AFTER switch to B
      resolveA({
        ok: true,
        status: 200,
        json: async () => ({ coords: { NDLS: { lat: 28.6417, lng: 77.2202 } } }),
      });
      assert.equal((await reqA).status, 'cancelled');
      assert.equal(stateA.inFlightFor, '');
      assert.equal(stateA.fetchedFor, '');
      assert.equal(appliedA.length, 0);
      assert.equal(finishA, 0);
      assert.equal(loading, true, 'Stale A response must not clear active B loading state');

      resolveB({
        ok: true,
        status: 200,
        json: async () => ({ coords: { MMCT: { lat: 18.969, lng: 72.819 } } }),
      });
      assert.equal((await reqB).status, 'success');
      assert.equal(stateB.inFlightFor, '');
      assert.equal(stateB.fetchedFor, '12952');
      assert.equal(loading, false);
      assert.deepEqual(appliedB, [{ MMCT: { lat: 18.969, lng: 72.819 } }]);

      // Scenario B: actual component unmount while request is in flight
      const unmountState = createStationCoordsState('33432');
      let resolveUnmount;
      let unmountSuccess = 0;
      let unmountFinish = 0;

      const reqUnmount = loadMissingStationCoords({
        train: '33432',
        stations: [{ code: 'BNJ', name: 'Bangaon' }],
        state: unmountState,
        fetchImpl: () => new Promise(resolve => { resolveUnmount = resolve; }),
        onSuccess: () => { unmountSuccess += 1; },
        onFinish: () => { unmountFinish += 1; },
      });
      unmountState.mounted = false;

      resolveUnmount({
        ok: true,
        status: 200,
        json: async () => ({ coords: { BNJ: { lat: 23.043, lng: 88.831 } } }),
      });
      assert.equal((await reqUnmount).status, 'cancelled');
      assert.equal(unmountState.inFlightFor, '');
      assert.equal(unmountState.fetchedFor, '');
      assert.equal(unmountSuccess, 0);
      assert.equal(unmountFinish, 0);
    } finally {
      await server.close();
    }
  });
});

describe('isMobileSpotViewport responsive routing threshold', () => {
  it('uses separate Spot Train screen at <= 760px and keeps desktop inline above 760px', () => {
    assert.equal(isMobileSpotViewport(null), false);
    assert.equal(isMobileSpotViewport({ matchMedia: q => ({ matches: q === '(max-width: 760px)' }) }), true);
    assert.equal(isMobileSpotViewport({ matchMedia: () => ({ matches: false }) }), false);
    assert.equal(isMobileSpotViewport({ innerWidth: 760 }), true);
    assert.equal(isMobileSpotViewport({ innerWidth: 761 }), false);
  });
});
