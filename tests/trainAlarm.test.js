import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => store.set(key, String(val)),
    removeItem: key => store.delete(key),
    clear: () => store.clear(),
  };
}

describe('trainAlarm service', () => {
  const originalStorage = globalThis.localStorage;

  beforeEach(() => {
    globalThis.localStorage = createMemoryStorage();
  });

  afterEach(() => {
    globalThis.localStorage = originalStorage;
  });

  it('resolves the bundled railrelay loud alert wav path', async () => {
    const { resolveAlarmSoundUrl, ALARM_NATIVE_SOUND } = await import('../ui/services/trainAlarm.js');
    assert.equal(ALARM_NATIVE_SOUND, 'railrelay_loud_train_alert.wav');
    assert.equal(resolveAlarmSoundUrl(), '/sounds/railrelay_loud_train_alert.wav');
  });

  it('defaults alarm stop to matching journey leg destination or train terminus', async () => {
    const { pickDefaultAlarmStop } = await import('../ui/services/trainAlarm.js');
    const route = [
      { stationCode: 'HWH', stationName: 'Howrah Jn' },
      { stationCode: 'BWN', stationName: 'Barddhaman Jn' },
      { stationCode: 'ASN', stationName: 'Asansol Jn' },
      { stationCode: 'NDLS', stationName: 'New Delhi' },
    ];

    assert.equal(pickDefaultAlarmStop(route, { train: '12301' }), 'NDLS');
    assert.equal(
      pickDefaultAlarmStop(route, {
        train: '12301',
        activeJourney: { legs: [{ train: '12301', toCode: 'ASN', stationToCode: 'ASN' }] },
      }),
      'ASN'
    );
  });

  it('resolves overnight arrival dates accurately across midnight', async () => {
    const { resolveAlarmEtaDate } = await import('../ui/services/trainAlarm.js');
    const route = [
      { stationCode: 'HWH', scheduledDeparture: '22:30' },
      { stationCode: 'DGR', scheduledArrival: '00:45', scheduledDeparture: '00:47' },
    ];
    const etaDate = resolveAlarmEtaDate({
      eta: '00:45',
      stop: route[1],
      route,
      stopIndex: 1,
      journeyDate: '2026-12-18',
    });

    assert.equal(etaDate.getFullYear(), 2026);
    assert.equal(etaDate.getMonth(), 11);
    assert.equal(etaDate.getDate(), 19);
    assert.equal(etaDate.getHours(), 0);
    assert.equal(etaDate.getMinutes(), 45);
  });

  it('validates passed arrivals, too-close lead windows, and valid future alarms', async () => {
    const { validateAlarmSchedule } = await import('../ui/services/trainAlarm.js');
    const nowMs = new Date(2026, 11, 18, 10, 0, 0).getTime();

    const passed = validateAlarmSchedule({
      etaDate: new Date(nowMs - 5 * 60_000),
      minutesBefore: 15,
      nowMs,
      stopName: 'Kanpur',
    });
    assert.equal(passed.ok, false);
    assert.equal(passed.reason, 'passed');

    const tooClose = validateAlarmSchedule({
      etaDate: new Date(nowMs + 8 * 60_000),
      minutesBefore: 15,
      nowMs,
      stopName: 'Kanpur',
    });
    assert.equal(tooClose.ok, false);
    assert.equal(tooClose.reason, 'too-close');
    assert.match(tooClose.message, /choose 5m/i);

    const valid = validateAlarmSchedule({
      etaDate: new Date(nowMs + 45 * 60_000),
      minutesBefore: 15,
      nowMs,
      stopName: 'Kanpur',
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.triggerAtMs, nowMs + 30 * 60_000);
  });

  it('arms, retrieves, and cancels alarms in browser mode without failing on missing Notification API', async () => {
    const { armTrainAlarm, cancelTrainAlarm, getArmedAlarm } = await import('../ui/services/trainAlarm.js');
    const nowMs = Date.now();
    const stop = {
      stationCode: 'CNB',
      stationName: 'Kanpur Central',
      expectedArrival: new Date(nowMs + 90 * 60_000).toISOString(),
    };

    const armed = await armTrainAlarm({
      train: '12301',
      trainName: 'Rajdhani Express',
      stop,
      route: [{ stationCode: 'HWH', scheduledDeparture: '08:00' }, stop],
      stopIndex: 1,
      journeyDate: new Date(nowMs).toISOString().slice(0, 10),
      minutesBefore: 15,
      nowMs,
    });

    assert.equal(armed.stopCode, 'CNB');
    assert.equal(armed.minutesBefore, 15);
    assert.ok(getArmedAlarm('12301', 'CNB', 15));

    await cancelTrainAlarm({ train: '12301', stopCode: 'CNB' });
    assert.equal(getArmedAlarm('12301', 'CNB'), null);
  });
});
