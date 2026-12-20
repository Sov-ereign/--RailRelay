import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateJourneyAlerts,
  isFogRerouteAlertKind,
  normalizeConnectionRiskAlert,
} from '../ui/domain/journeyAlerts.js';
import {
  resolveNotificationNavigation,
  resolveRiskNotificationChannel,
} from '../ui/platform/native.js';
import { runMonitorCycle } from '../aws/monitor.mjs';

function baseJourney(overrides = {}) {
  return {
    id: 'trip-1',
    date: '2026-12-20',
    source: 'NDLS',
    destination: 'HWH',
    buffer: 20,
    legs: [
      {
        id: 'leg-1',
        train: '12302',
        from: 'New Delhi',
        fromCode: 'NDLS',
        stationFromCode: 'NDLS',
        to: 'Kanpur Central',
        toCode: 'CNB',
        stationToCode: 'CNB',
        boardingDate: '2026-12-20',
        arrivalDate: '2026-12-20',
        departure: '10:00',
        arrival: '14:00',
        delay: 0,
        platform: '3',
      },
      {
        id: 'leg-2',
        train: '12304',
        from: 'Kanpur Central',
        fromCode: 'CNB',
        stationFromCode: 'CNB',
        to: 'Howrah',
        toCode: 'HWH',
        stationToCode: 'HWH',
        boardingDate: '2026-12-20',
        arrivalDate: '2026-12-20',
        departure: '15:00',
        arrival: '22:00',
        delay: 0,
        platform: '1',
      },
    ],
    ...overrides,
  };
}

describe('journeyAlerts evaluator', () => {
  it('emits delay >= 20 min fog-reroute alert and delay-surge alert without duplicates', () => {
    const now = Date.UTC(2026, 11, 20, 6, 30); // 12:00 IST
    const journey = baseJourney();
    const leg1Status = { legId: 'leg-1', train: '12302', available: true, isLive: true, delayMinutes: 25, platform: '3' };

    const first = evaluateJourneyAlerts({ journey, legStatuses: [leg1Status], now });
    const delayAlert = first.alerts.find(a => a.kind === 'delay-threshold');
    assert.ok(delayAlert, 'expected delay-threshold alert');
    assert.equal(delayAlert.action, 'fog-reroute');
    assert.equal(delayAlert.level, 'HIGH RISK');
    assert.match(delayAlert.body, /Fog Mode/i);

    // Repeating with same state does not re-emit delay-threshold
    const second = evaluateJourneyAlerts({
      journey,
      legStatuses: [leg1Status],
      previousState: first.nextAlertState,
      existingAlerts: first.alerts,
      now: now + 5 * 60000,
    });
    assert.equal(second.alerts.some(a => a.kind === 'delay-threshold'), false);

    // Jumping by +20 min triggers delay-surge
    const surgeStatus = { ...leg1Status, delayMinutes: 45 };
    const third = evaluateJourneyAlerts({
      journey,
      legStatuses: [surgeStatus],
      previousState: second.nextAlertState,
      existingAlerts: first.alerts,
      now: now + 10 * 60000,
    });
    const surge = third.alerts.find(a => a.kind === 'delay-surge');
    assert.ok(surge, 'expected delay-surge alert');
    assert.equal(surge.action, 'fog-reroute');
  });

  it('emits approaching-station (1 station away) and arriving-soon (<= 10 min) alerts', () => {
    // 13:52 IST = 08:22 UTC (8 minutes before 14:00 IST arrival)
    const now = Date.UTC(2026, 11, 20, 8, 22);
    const journey = baseJourney();
    const status = {
      legId: 'leg-1',
      train: '12302',
      available: true,
      isLive: true,
      delayMinutes: 0,
      platform: '3',
      currentLocation: { stationCode: 'ETW' },
      nextStoppage: { stationCode: 'CNB', stationName: 'Kanpur Central' },
      toStop: { stationCode: 'CNB', expectedArrival: '14:00' },
      route: [{ stationCode: 'NDLS' }, { stationCode: 'ETW' }, { stationCode: 'CNB' }],
    };

    const res = evaluateJourneyAlerts({ journey, legStatuses: [status], now });
    assert.ok(res.alerts.some(a => a.kind === 'approaching-station' && a.targetTab === 'spot'));
    assert.ok(res.alerts.some(a => a.kind === 'arriving-soon' && a.targetTab === 'spot'));
  });

  it('emits cancelled, rescheduled, platform-change, leg-handoff, boarding-reminder, and fog-advisory alerts', () => {
    // 09:15 IST = 03:45 UTC (45 min before 10:00 IST departure)
    const now = Date.UTC(2026, 11, 20, 3, 45);
    const journey = baseJourney();
    const initial = evaluateJourneyAlerts({ journey, legStatuses: [], now });
    // Boarding reminder fires when leg 1 is 45 min from departure
    assert.ok(initial.alerts.some(a => a.kind === 'boarding-reminder'));

    const res = evaluateJourneyAlerts({
      journey,
      previousState: initial.nextAlertState,
      legStatuses: [
        { legId: 'leg-1', train: '12302', available: true, isLive: true, arrivedDestination: true, platform: '7', delayMinutes: 0 },
        { legId: 'leg-2', train: '12304', available: true, isLive: true, cancelled: true, platform: '4', delayMinutes: 0 },
      ],
      weather: { isFog: true, visibility: 0.6, stationName: 'Kanpur Central', summary: 'Dense fog' },
      now,
    });

    assert.ok(res.alerts.some(a => a.kind === 'platform-change' && a.train === '12302'));
    assert.ok(res.alerts.some(a => a.kind === 'leg-handoff' && a.train === '12304'));
    assert.ok(res.alerts.some(a => a.kind === 'leg-cancelled' && a.action === 'fog-reroute'));
    assert.ok(res.alerts.some(a => a.kind === 'fog-advisory' && a.action === 'fog-reroute'));

    // Also verify rescheduled detection
    const resch = evaluateJourneyAlerts({
      journey,
      previousState: initial.nextAlertState,
      legStatuses: [
        { legId: 'leg-2', train: '12304', available: true, isLive: true, rescheduled: true, delayMinutes: 0 },
      ],
      now,
    });
    assert.ok(resch.alerts.some(a => a.kind === 'leg-rescheduled' && a.action === 'fog-reroute'));
  });

  it('never emits stale/missing live report alerts and normalizes connection-saved alerts', () => {
    const journey = baseJourney();
    const res = evaluateJourneyAlerts({
      journey,
      legStatuses: [{ legId: 'leg-1', train: '12302', available: false, stale: true }],
      now: Date.UTC(2026, 11, 20, 6, 0),
    });
    assert.equal(res.alerts.some(a => /stale|missing|no-report/i.test(a.kind)), false);

    const saved = normalizeConnectionRiskAlert({
      kind: 'recovered',
      previousLevel: 'HIGH RISK',
      title: 'Connection improved at CNB',
    });
    assert.equal(saved.kind, 'connection-saved');
    assert.match(saved.title, /Connection saved/i);
    assert.equal(isFogRerouteAlertKind('delay-threshold'), true);
  });
});

describe('notification tap routing and channels', () => {
  it('routes fog-reroute alerts to My Journey Fog Mode with refreshAlternatives=true', () => {
    const nav = resolveNotificationNavigation({
      kind: 'delay-threshold',
      action: 'fog-reroute',
      journeyId: 'trip-1',
      legIndex: '1',
    });
    assert.equal(nav.tab, 'journey');
    assert.equal(nav.openFogMode, true);
    assert.equal(nav.refreshAlternatives, true);
    assert.equal(nav.openNotifications, false);
    assert.equal(nav.legIndex, 1);

    assert.equal(resolveRiskNotificationChannel('HIGH RISK', 'delay-threshold'), 'railrelay_risk_critical');
    assert.equal(resolveRiskNotificationChannel('MODERATE', 'arriving-soon'), 'railrelay_risk_critical');
  });

  it('routes destination approach alerts straight to Spot Train', () => {
    const nav = resolveNotificationNavigation({
      kind: 'approaching-station',
      train: '12302',
    });
    assert.equal(nav.tab, 'spot');
    assert.equal(nav.train, '12302');
    assert.equal(nav.openFogMode, false);
  });
});

describe('monitor background dispatch', () => {
  it('dispatches delay-threshold alert via SNS and FCM with fog deepLink', async () => {
    const savedAlerts = [];
    const fcmPayloads = [];
    const snsPayloads = [];
    const storedJourney = baseJourney();
    const store = {
      mode: 'memory',
      async listActiveJourneys() { return [storedJourney]; },
      async listAlerts() { return savedAlerts; },
      async listJourneyDevices() { return [{ deviceId: 'dev-1', fcmToken: 'tok-123' }]; },
      async saveTrainStatus() {},
      async saveJourney(j) { Object.assign(storedJourney, j); },
      async saveAlert(_id, alert) { savedAlerts.push(alert); },
      async claimAlertDedupe() { return true; },
    };
    const notifier = {
      async sendNotification(p) { snsPayloads.push(p); return { sent: true, channels: ['topic'], messageIds: ['m1'] }; },
    };
    const fcm = {
      configured: true,
      async sendToToken(p) { fcmPayloads.push(p); return { ok: true, messageId: 'f1' }; },
    };

    const summary = await runMonitorCycle({
      store,
      notifier,
      fcm,
      fetchStatus: async ({ train }) => ({
        available: true,
        source: 'ntes',
        isLive: true,
        delayMinutes: train === '12302' ? 28 : 0,
        platform: train === '12302' ? '3' : '1',
      }),
      now: Date.UTC(2026, 11, 20, 6, 0),
      forceAll: true,
    });

    assert.ok(summary.alertsEmitted >= 1);
    assert.ok(snsPayloads.length >= 1);
    const delayFcm = fcmPayloads.find(p => p.data.kind === 'delay-threshold');
    assert.ok(delayFcm, 'expected delay-threshold FCM push');
    assert.equal(delayFcm.priority, 'high');
    assert.equal(delayFcm.data.action, 'fog-reroute');
    assert.equal(delayFcm.data.deepLink, 'railrelay://journey?fog=1');
  });
});
