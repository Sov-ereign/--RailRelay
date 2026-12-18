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
  matchGpsToRoute,
  projectPointToSegmentKm,
  resolveApiPosition,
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
    assert.equal(extractCoachPositionText({ data: { coachPosition: '' } }), '');
    assert.equal(extractCoachPositionText({ data: { coachPosition: 'Unavailable' } }), '');
    assert.equal(extractCoachPositionText(null), '');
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
        React.createElement(AppShell, { activeTab: 'home', onNavigate: () => {}, menuOpen: true, setMenuOpen: () => {} }, null)
      );
      assert.match(shellHtml, /aria-label="Open menu"/);
      assert.match(shellHtml, /Spot Train/);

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
