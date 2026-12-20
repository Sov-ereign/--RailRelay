import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import esbuild from 'esbuild';
import { mergeServerAlerts, DEFAULT_NOTIFY_PREFS } from '../ui/domain/journey.js';
import {
  NOTIFICATION_CHANNELS,
  cancelDeviceNotification,
  ensureNotificationChannels,
  getNotificationPermission,
  registerLocalNotificationActionHandler,
  resolveNotificationNavigation,
  resolveRiskNotificationChannel,
  scheduleDeviceNotification,
} from '../ui/platform/native.js';

test('resolveRiskNotificationChannel maps alert levels and kinds to Android channels', () => {
  assert.equal(resolveRiskNotificationChannel('MISSED', 'missed'), NOTIFICATION_CHANNELS.RISK_CRITICAL);
  assert.equal(resolveRiskNotificationChannel('HIGH RISK', 'high-risk'), NOTIFICATION_CHANNELS.RISK_CRITICAL);
  assert.equal(resolveRiskNotificationChannel('MODERATE', 'delay-surge'), NOTIFICATION_CHANNELS.RISK_CRITICAL);
  assert.equal(resolveRiskNotificationChannel('MODERATE', 'moderate'), NOTIFICATION_CHANNELS.RISK_UPDATES);
  assert.equal(resolveRiskNotificationChannel('LOW', 'recovered'), NOTIFICATION_CHANNELS.RISK_UPDATES);
});

test('scheduleDeviceNotification routes native channels, attaches extra, and handles past timestamps consistently', async () => {
  const scheduledCalls = [];
  const fakeLocal = {
    async checkPermissions() { return { display: 'granted' }; },
    async requestPermissions() { return { display: 'granted' }; },
    async schedule(opts) { scheduledCalls.push(opts); return { notifications: opts.notifications.map(n => ({ id: n.id })) }; },
    async cancel(opts) { scheduledCalls.push({ canceled: opts }); },
  };

  const fixedNow = 1_700_000_000_000;

  // Future station reminder -> routes to railrelay_station_alarms with schedule & inexact flag
  await scheduleDeviceNotification(
    {
      id: 42,
      title: 'Your train is approaching',
      body: 'New Delhi is about 15 minutes away.',
      at: new Date(fixedNow + 120_000),
      channelId: NOTIFICATION_CHANNELS.STATION_ALARMS,
      extra: { kind: 'station-alarm', train: '12919', targetTab: 'explore' },
    },
    { isNativePlatform: () => true, localNotifications: fakeLocal, now: () => fixedNow }
  );

  assert.equal(scheduledCalls.length, 1);
  const futurePayload = scheduledCalls[0].notifications[0];
  assert.equal(futurePayload.id, 42);
  assert.equal(futurePayload.channelId, 'railrelay_station_alarms_v2');
  assert.equal(futurePayload.smallIcon, 'ic_stat_railrelay');
  assert.equal(futurePayload.largeIcon, 'ic_notification_large');
  assert.equal(futurePayload.iconColor, '#1E88FF');
  assert.equal(futurePayload.autoCancel, true);
  assert.deepEqual(futurePayload.extra, { kind: 'station-alarm', train: '12919', targetTab: 'explore' });
  assert.equal(futurePayload.schedule.isExactNotification, false);
  assert.equal(futurePayload.schedule.allowWhileIdle, true);
  assert.equal(futurePayload.schedule.at.getTime(), fixedNow + 120_000);

  // Past timestamp on native -> omits schedule so Android displays immediately
  await scheduleDeviceNotification(
    {
      id: 43,
      title: 'RailRelay: High connection risk',
      body: '5 min left',
      at: new Date(fixedNow - 60_000),
      channelId: NOTIFICATION_CHANNELS.RISK_CRITICAL,
      extra: { kind: 'high-risk', journeyId: 'trip-1', targetTab: 'journey' },
    },
    { isNativePlatform: () => true, localNotifications: fakeLocal, now: () => fixedNow }
  );

  const pastPayload = scheduledCalls[1].notifications[0];
  assert.equal(pastPayload.channelId, 'railrelay_risk_critical');
  assert.equal(pastPayload.schedule, undefined);

  // Cancel preserves numeric ID
  await cancelDeviceNotification(42, { isNativePlatform: () => true, localNotifications: fakeLocal });
  assert.deepEqual(scheduledCalls[2], { canceled: { notifications: [{ id: 42 }] } });

  // Web past-timestamp fires Notification immediately with extra data
  const webFired = [];
  function FakeWebNotification(title, options) {
    webFired.push({ title, options });
  }
  FakeWebNotification.permission = 'granted';
  FakeWebNotification.requestPermission = async () => 'granted';

  await scheduleDeviceNotification(
    {
      id: 44,
      title: 'Immediate web alert',
      body: 'Past ETA',
      at: new Date(fixedNow - 30_000),
      extra: { kind: 'station-alarm', train: '12919' },
    },
    { isNativePlatform: () => false, notificationCtor: FakeWebNotification, now: () => fixedNow }
  );
  assert.equal(webFired.length, 1);
  assert.equal(webFired[0].title, 'Immediate web alert');
  assert.match(webFired[0].options.icon, /railrelay-logo-192\.png$/);
  assert.match(webFired[0].options.badge, /railrelay-logo-192\.png$/);
  assert.deepEqual(webFired[0].options.data, { kind: 'station-alarm', train: '12919' });

  await assert.rejects(
    () => scheduleDeviceNotification({ id: 45, title: 'Bad', body: 'Bad', at: 'invalid-date' }, { isNativePlatform: () => false, notificationCtor: FakeWebNotification }),
    /valid notification timestamp/i
  );
});

test('resolveNotificationNavigation handles station alarms, risk alerts, and missing/outdated metadata safely', () => {
  assert.deepEqual(
    resolveNotificationNavigation({ kind: 'station-alarm', train: '12919', targetTab: 'explore' }),
    { tab: 'explore', openNotifications: false, openFogMode: false, refreshAlternatives: false, train: '12919', journeyId: '', legIndex: 0 }
  );

  assert.deepEqual(
    resolveNotificationNavigation({ kind: 'high-risk', journeyId: 'trip-99', targetTab: 'journey' }),
    { tab: 'journey', openNotifications: false, openFogMode: true, refreshAlternatives: true, train: '', journeyId: 'trip-99', legIndex: 0 }
  );

  // Missing or malformed metadata falls back safely without throwing
  assert.deepEqual(resolveNotificationNavigation(null), { tab: 'journey', openNotifications: true, openFogMode: false, refreshAlternatives: false, train: '', journeyId: '', legIndex: 0 });
  assert.deepEqual(resolveNotificationNavigation(undefined), { tab: 'journey', openNotifications: true, openFogMode: false, refreshAlternatives: false, train: '', journeyId: '', legIndex: 0 });
  assert.deepEqual(
    resolveNotificationNavigation({ kind: 'station-alarm', train: '12919-A', targetTab: 'spot' }),
    { tab: 'spot', openNotifications: false, openFogMode: false, refreshAlternatives: false, train: '12919-A', journeyId: '', legIndex: 0 }
  );

  assert.deepEqual(
    resolveNotificationNavigation({ kind: 'station-alarm', train: '01234/B', targetTab: 'explore' }),
    { tab: 'explore', openNotifications: false, openFogMode: false, refreshAlternatives: false, train: '01234/B', journeyId: '', legIndex: 0 }
  );

  assert.deepEqual(
    resolveNotificationNavigation({ kind: 'station-alarm', train: 'bad train!@#', targetTab: 'explore' }),
    { tab: 'explore', openNotifications: false, openFogMode: false, refreshAlternatives: false, train: '', journeyId: '', legIndex: 0 }
  );
  assert.deepEqual(
    resolveNotificationNavigation({ kind: 'station-alarm', train: 'X'.repeat(21), targetTab: 'spot' }),
    { tab: 'spot', openNotifications: false, openFogMode: false, refreshAlternatives: false, train: '', journeyId: '', legIndex: 0 }
  );
  assert.deepEqual(
    resolveNotificationNavigation({ journeyId: 'x'.repeat(200) }),
    { tab: 'journey', openNotifications: true, openFogMode: false, refreshAlternatives: false, train: '', journeyId: '', legIndex: 0 }
  );
});

test('registerLocalNotificationActionHandler prevents duplicate listeners under StrictMode and dispatches taps', async () => {
  const listeners = new Set();
  let removedCount = 0;

  const fakeLocal = {
    async addListener(eventName, fn) {
      assert.equal(eventName, 'localNotificationActionPerformed');
      listeners.add(fn);
      return {
        remove() {
          listeners.delete(fn);
          removedCount += 1;
        },
      };
    },
  };

  const tapped = [];
  // Simulate React StrictMode double mount / concurrent registration
  const p1 = registerLocalNotificationActionHandler(
    { onAction: payload => tapped.push({ mount: 1, ...payload }) },
    { isNativePlatform: () => true, localNotifications: fakeLocal }
  );
  const p2 = registerLocalNotificationActionHandler(
    { onAction: payload => tapped.push({ mount: 2, ...payload }) },
    { isNativePlatform: () => true, localNotifications: fakeLocal }
  );
  const [reg1, reg2] = await Promise.all([p1, p2]);

  assert.equal(listeners.size, 1);
  assert.ok(removedCount >= 1);

  for (const fn of listeners) {
    fn({
      actionId: 'tap',
      notification: { id: 1, title: 'Approaching', extra: { kind: 'station-alarm', train: '12919' } },
    });
  }
  assert.equal(tapped.length, 1);
  assert.equal(tapped[0].mount, 2);
  assert.equal(tapped[0].extra.train, '12919');

  reg1.cleanup();
  assert.equal(listeners.size, 1);
  reg2.cleanup();
  assert.equal(listeners.size, 0);
});

test('mergeServerAlerts deduplicates alerts, preserves read state, and sorts newest-first', () => {
  const t1 = '2026-12-18T10:00:00.000Z';
  const t2 = '2026-12-18T10:05:00.000Z';
  const t3 = '2026-12-18T10:12:00.000Z';

  const localAlerts = [
    {
      id: 'alert-local-1',
      dedupeKey: 'trip-1::12919->12952@NDLS::high-risk::HIGH RISK',
      kind: 'high-risk',
      level: 'HIGH RISK',
      title: 'High connection risk at New Delhi',
      body: 'Only 5 min left.',
      read: true,
      createdAt: t1,
    },
  ];

  const serverAlerts = [
    // Duplicate by dedupeKey within cooldown -> should NOT create duplicate and must keep read: true
    {
      id: 'alert-server-dup',
      dedupeKey: 'trip-1::12919->12952@NDLS::high-risk::HIGH RISK',
      kind: 'high-risk',
      level: 'HIGH RISK',
      title: 'RailRelay: High connection risk at New Delhi',
      message: 'Only 5 min left.',
      createdAt: t2,
    },
    // Same ID as local alert -> preserves read: true
    {
      id: 'alert-local-1',
      level: 'HIGH RISK',
      title: 'High connection risk at New Delhi',
      body: 'Only 5 min left.',
      createdAt: t1,
    },
    // Brand new server alert -> added as unread with normalized title
    {
      id: 'alert-server-new',
      dedupeKey: 'trip-1::12919->12952@NDLS::missed::MISSED',
      kind: 'missed',
      level: 'MISSED',
      title: 'RailRelay: Missed connection at New Delhi',
      message: '12919 arrives after 12952 departs.',
      createdAt: t3,
    },
  ];

  const merged = mergeServerAlerts(localAlerts, serverAlerts);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 'alert-server-new');
  assert.equal(merged[0].title, 'Missed connection at New Delhi');
  assert.equal(merged[0].read, false);
  assert.equal(merged[1].id, 'alert-local-1');
  assert.equal(merged[1].read, true);
});

test('getNotificationPermission reflects native OS permission changes across resume checks', async () => {
  let state = 'prompt';
  const fakeLocal = {
    async checkPermissions() {
      return { display: state };
    },
  };

  assert.equal(await getNotificationPermission({ isNativePlatform: () => true, localNotifications: fakeLocal }), 'prompt');
  state = 'granted';
  assert.equal(await getNotificationPermission({ isNativePlatform: () => true, localNotifications: fakeLocal }), 'granted');
  state = 'denied';
  assert.equal(await getNotificationPermission({ isNativePlatform: () => true, localNotifications: fakeLocal }), 'denied');
});

test('NotificationCenter renders pushStatus.error and platform-aware denied copy', async () => {
  const requireFromHere = createRequire(import.meta.url);
  async function loadNotificationCenter(nativeValue) {
    const out = await esbuild.build({
      entryPoints: ['ui/components/NotificationCenter.jsx'],
      bundle: true,
      write: false,
      format: 'cjs',
      plugins: [
        {
          name: 'mock-native',
          setup(build) {
            build.onResolve({ filter: /platform\/native\.js$/ }, () => ({
              path: 'mock-native',
              namespace: 'mock-native',
            }));
            build.onLoad({ filter: /.*/, namespace: 'mock-native' }, () => ({
              contents: `export const isNative = () => ${JSON.stringify(nativeValue)};`,
              loader: 'js',
            }));
            build.onResolve({ filter: /^(react|lucide-react)$/ }, args => ({
              path: args.path,
              external: true,
            }));
          },
        },
      ],
    });
    const moduleObj = { exports: {} };
    const fn = new Function('require', 'module', 'exports', out.outputFiles[0].text);
    fn(requireFromHere, moduleObj, moduleObj.exports);
    return moduleObj.exports.default;
  }

  const WebNC = await loadNotificationCenter(false);
  const webHtml = renderToStaticMarkup(
    React.createElement(WebNC, {
      open: true,
      onClose: () => {},
      alerts: [],
      onMarkAllRead: () => {},
      onClear: () => {},
      prefs: DEFAULT_NOTIFY_PREFS,
      onUpdatePrefs: () => {},
      permission: 'denied',
      pushStatus: { supported: false, registered: false, error: '' },
      onEnablePermission: () => {},
      onSendTest: () => {},
      awsInfo: null,
    })
  );
  assert.match(webHtml, /Blocked in browser settings/);
  assert.doesNotMatch(webHtml, /notify-push-error/);

  const NativeNC = await loadNotificationCenter(true);
  const nativeHtml = renderToStaticMarkup(
    React.createElement(NativeNC, {
      open: true,
      onClose: () => {},
      alerts: [],
      onMarkAllRead: () => {},
      onClear: () => {},
      prefs: DEFAULT_NOTIFY_PREFS,
      onUpdatePrefs: () => {},
      permission: 'denied',
      pushStatus: { supported: true, registered: false, error: 'Push registration unavailable on this device.' },
      onEnablePermission: () => {},
      onSendTest: () => {},
      awsInfo: { fcmConfigured: true },
    })
  );
  assert.match(nativeHtml, /Blocked in device settings/);
  assert.match(nativeHtml, /notify-push-error/);
  assert.match(nativeHtml, /Push registration unavailable on this device\./);
});

test('ensureNotificationChannels deletes legacy station channel and creates v2 loud WAV channel', async () => {
  const deleted = [];
  const pushChannels = [];
  const localChannels = [];
  const fakeLocal = {
    async deleteChannel(arg) { deleted.push(arg.id); },
    async createChannel(ch) { localChannels.push(ch); },
  };
  const fakePush = {
    async createChannel(ch) { pushChannels.push(ch); },
  };

  await ensureNotificationChannels({
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    localNotifications: fakeLocal,
    pushNotifications: fakePush,
  });

  assert.deepEqual(deleted, ['railrelay_station_alarms']);
  assert.deepEqual(
    pushChannels.map(c => c.id),
    ['railrelay_risk_critical', 'railrelay_risk_updates', 'railrelay_station_alarms_v2']
  );
  assert.equal(localChannels.length, 1);
  assert.equal(localChannels[0].id, 'railrelay_station_alarms_v2');
  assert.equal(localChannels[0].sound, 'railrelay_loud_train_alert.wav');
  assert.equal(localChannels[0].importance, 4);
});
