import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  generateDeviceId,
  generateDeviceSecret,
  hashDeviceSecret,
  isValidFcmToken,
  isValidPlatform,
  isValidUuid,
  maskSecret,
  verifyDeviceSecret,
} from '../backend/auth.js';
import { createNotifier, createStore } from '../backend/aws.js';
import { classifyFcmError, createFcmClient, loadFirebaseCredentials } from '../backend/fcm.js';
import { createApp } from '../backend/server.js';
import { runMonitorCycle } from '../aws/monitor.mjs';

function makeTestJourney(id = 'trip-1') {
  return {
    id,
    source: 'Gwalior Jn',
    destination: 'Mumbai Central',
    date: new Date().toISOString().slice(0, 10),
    buffer: 8,
    legs: [
      {
        id: 1,
        from: 'Gwalior Jn',
        fromCode: 'GWL',
        stationFromCode: 'GWL',
        to: 'New Delhi',
        toCode: 'NDLS',
        stationToCode: 'NDLS',
        train: '12919',
        departure: '08:00',
        arrival: '12:00',
        delay: 0,
      },
      {
        id: 2,
        from: 'New Delhi',
        fromCode: 'NDLS',
        stationFromCode: 'NDLS',
        to: 'Mumbai Central',
        toCode: 'MMCT',
        stationToCode: 'MMCT',
        train: '12952',
        departure: '12:20',
        arrival: '22:00',
        delay: 0,
      },
    ],
  };
}

async function startTestServer(app) {
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('device secret generation, scrypt hashing, and constant-time verification', async () => {
  const deviceId = generateDeviceId();
  assert.equal(isValidUuid(deviceId), true);
  assert.equal(isValidUuid('not-a-uuid'), false);

  const secret = generateDeviceSecret();
  assert.ok(secret.length >= 43);

  const { secretHash, secretSalt } = await hashDeviceSecret(secret, { pepper: 'test-pepper' });
  assert.ok(secretHash);
  assert.ok(secretSalt);
  assert.notEqual(secretHash, secret);

  assert.equal(await verifyDeviceSecret(secret, secretHash, secretSalt, { pepper: 'test-pepper' }), true);
  assert.equal(await verifyDeviceSecret(`${secret}x`, secretHash, secretSalt, { pepper: 'test-pepper' }), false);
  assert.equal(await verifyDeviceSecret(secret, secretHash, secretSalt, { pepper: 'wrong-pepper' }), false);

  assert.equal(isValidFcmToken('a'.repeat(30)), true);
  assert.equal(isValidFcmToken('short'), false);
  assert.equal(isValidFcmToken('bad token with spaces!'), false);
  assert.equal(isValidPlatform('android'), true);
  assert.equal(isValidPlatform('symbian'), false);
  assert.equal(maskSecret('abcdef123456'), '***123456');
});

test('FCM client handles unconfigured credentials safely and sends HTTP v1 payloads with RSA JWT', async () => {
  const unconfigured = createFcmClient({ credentials: null });
  assert.equal(unconfigured.configured, false);
  const skipRes = await unconfigured.sendToToken({ token: 't'.repeat(30), title: 'Hi', body: 'Test' });
  assert.equal(skipRes.ok, false);
  assert.equal(skipRes.skipped, true);
  assert.equal(skipRes.errorCode, 'FCM_UNCONFIGURED');

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const credsJson = JSON.stringify({
    project_id: 'railrelay-test',
    client_email: 'fcm@railrelay-test.iam.gserviceaccount.com',
    private_key: pem,
  });
  const loaded = loadFirebaseCredentials({ serviceAccountJson: Buffer.from(credsJson).toString('base64') });
  assert.equal(loaded.projectId, 'railrelay-test');

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'oauth-token-123', expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ name: 'projects/railrelay-test/messages/msg-1' }), { status: 200 });
  };

  const fcm = createFcmClient({ credentials: loaded, fetchImpl: fakeFetch });
  assert.equal(fcm.configured, true);

  const res1 = await fcm.sendToToken({
    token: 'fcm_token_'.padEnd(32, 'x'),
    title: 'RailRelay: High risk',
    body: '5 min left',
    channelId: 'railrelay_risk_critical',
    priority: 'high',
    data: { journeyId: 'j1', level: 'HIGH RISK' },
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.messageId, 'projects/railrelay-test/messages/msg-1');

  // Second call reuses cached OAuth token (no second OAuth call)
  await fcm.sendToToken({ token: 'fcm_token_'.padEnd(32, 'y'), title: 'Update', body: 'Recovered' });
  const oauthCalls = calls.filter(c => c.url.includes('oauth2.googleapis.com'));
  const sendCalls = calls.filter(c => c.url.includes('fcm.googleapis.com/v1/projects/railrelay-test'));
  assert.equal(oauthCalls.length, 1);
  assert.equal(sendCalls.length, 2);

  const payload = JSON.parse(sendCalls[0].init.body);
  assert.equal(payload.message.android.priority, 'HIGH');
  assert.equal(payload.message.android.notification.channel_id, 'railrelay_risk_critical');
  assert.equal(payload.message.android.notification.icon, 'ic_stat_railrelay');
  assert.equal(payload.message.android.notification.color, '#1E88FF');
  assert.match(payload.message.notification.image, /^https:\/\/.+\/railrelay-logo\.png$/);
  assert.equal(payload.message.data.journeyId, 'j1');
});

test('classifyFcmError distinguishes permanent invalid tokens from transient errors', () => {
  assert.equal(
    classifyFcmError(404, { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }).permanentInvalidToken,
    true
  );
  assert.equal(
    classifyFcmError(403, { error: { status: 'PERMISSION_DENIED', details: [{ errorCode: 'SENDER_ID_MISMATCH' }] } }).permanentInvalidToken,
    true
  );
  assert.equal(
    classifyFcmError(400, { error: { status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' } }).permanentInvalidToken,
    true
  );
  assert.equal(
    classifyFcmError(503, { error: { status: 'UNAVAILABLE', message: 'Service unavailable' } }).permanentInvalidToken,
    false
  );
});

test('store sanitizes device secrets, supports DynamoDB conditional dedupe, and rate-limits', async () => {
  const store = createStore();
  const deviceId = generateDeviceId();
  const { secretHash, secretSalt } = await hashDeviceSecret(generateDeviceSecret());
  const reg = await store.registerDevice({
    deviceId,
    platform: 'android',
    fcmToken: 'token_abc_'.padEnd(32, '1'),
    secretHash,
    secretSalt,
  });
  assert.equal(reg.secretHash, undefined);
  assert.equal(reg.secretSalt, undefined);
  assert.equal(reg.fcmToken, undefined);
  assert.equal(reg.hasFcmToken, true);

  assert.equal(await store.claimAlertDedupe('j1', 'k1', 600, 1000), true);
  assert.equal(await store.claimAlertDedupe('j1', 'k1', 600, 2000), false);

  // Mock DynamoDB ConditionalCheckFailedException parity + TTL-aware ConditionExpression
  const sentCmds = [];
  const fakeDoc = {
    async send(cmd) {
      sentCmds.push(cmd);
      if (cmd.input?.ConditionExpression?.includes('attribute_not_exists(PK)')) {
        const err = new Error('Conditional check failed');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      }
      return { Attributes: { count: 1 } };
    },
  };
  const ddbStore = createStore({ tableName: 'TestTable', docClient: fakeDoc });
  assert.equal(ddbStore.mode, 'dynamodb');
  assert.equal(await ddbStore.claimAlertDedupe('j1', 'k1', 600, 100000), false);
  assert.match(sentCmds[0].input.ConditionExpression, /#ttl <= :nowEpoch/);
  assert.equal(sentCmds[0].input.ExpressionAttributeValues[':nowEpoch'], 100);
});

test('API enforces device auth, journey ownership, monitor secret, and rate limits', async () => {
  const store = createStore();
  const fcm = createFcmClient({ credentials: null });
  const app = createApp({
    store,
    fcm,
    devicePepper: 'pepper-1',
    getMonitorSecret: () => 'super-monitor-secret',
  });
  const srv = await startTestServer(app);

  try {
    // Health reports fcmConfigured without secrets
    const health = await fetch(`${srv.baseUrl}/api/health`).then(r => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.fcmConfigured, false);

    // Unauthenticated journey access rejected
    const unauthJourneys = await fetch(`${srv.baseUrl}/api/journeys`);
    assert.equal(unauthJourneys.status, 401);

    // Unknown device ID attempting to authenticate rejected
    const fakeId = generateDeviceId();
    const unknownAuth = await fetch(`${srv.baseUrl}/api/journeys`, {
      headers: { 'X-Device-Id': fakeId, Authorization: `Bearer ${generateDeviceSecret()}` },
    });
    assert.equal(unknownAuth.status, 401);

    // Cannot claim explicit deviceId on unauthenticated registration
    const hijackReg = await fetch(`${srv.baseUrl}/api/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: fakeId, platform: 'android', fcmToken: 'a'.repeat(30) }),
    });
    assert.equal(hijackReg.status, 401);

    // Register Device A (Android with valid FCM token)
    const tokenA1 = 'fcm_device_a_token_1_'.padEnd(40, 'a');
    const regA = await fetch(`${srv.baseUrl}/api/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'android', fcmToken: tokenA1 }),
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(regA.status, 201);
    assert.ok(isValidUuid(regA.body.deviceId));
    assert.ok(regA.body.deviceSecret.length >= 43);
    assert.equal(regA.body.device.hasFcmToken, true);
    assert.equal(regA.body.device.secretHash, undefined);

    // Register Device B
    const regB = await fetch(`${srv.baseUrl}/api/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'web' }),
    }).then(r => r.json());

    const headersA = {
      'Content-Type': 'application/json',
      'X-Device-Id': regA.body.deviceId,
      Authorization: `Bearer ${regA.body.deviceSecret}`,
    };
    const headersB = {
      'Content-Type': 'application/json',
      'X-Device-Id': regB.deviceId,
      Authorization: `Bearer ${regB.deviceSecret}`,
    };

    // Device A saves journey and binds push
    const j = makeTestJourney('trip-owner-a');
    const putRes = await fetch(`${srv.baseUrl}/api/journeys/${j.id}`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({ ...j, pushEnabled: true }),
    });
    assert.equal(putRes.status, 200);

    // Device A lists its own journey; Device B sees empty list
    const listA = await fetch(`${srv.baseUrl}/api/journeys`, { headers: headersA }).then(r => r.json());
    const listB = await fetch(`${srv.baseUrl}/api/journeys`, { headers: headersB }).then(r => r.json());
    assert.equal(listA.journeys.length, 1);
    assert.equal(listB.journeys.length, 0);

    // Device A can explicitly subscribe and unsubscribe its journey push binding
    const subRes = await fetch(`${srv.baseUrl}/api/journeys/${j.id}/push`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({ enabled: true }),
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(subRes.status, 200);
    assert.equal(subRes.body.subscribed, true);

    const unsubRes = await fetch(`${srv.baseUrl}/api/journeys/${j.id}/push`, {
      method: 'DELETE',
      headers: headersA,
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(unsubRes.status, 200);
    assert.equal(unsubRes.body.subscribed, false);

    // Device B cannot read, modify (PUT or POST with existing id), bind push, or post alerts on Device A's journey
    assert.equal((await fetch(`${srv.baseUrl}/api/journeys/${j.id}`, { headers: headersB })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/journeys/${j.id}`, { method: 'PUT', headers: headersB, body: JSON.stringify(j) })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/journeys`, { method: 'POST', headers: headersB, body: JSON.stringify(j) })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/journeys/${j.id}/push`, { method: 'PUT', headers: headersB, body: JSON.stringify({ enabled: true }) })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/alerts`, { method: 'POST', headers: headersB, body: JSON.stringify({ journeyId: j.id, status: 'HIGH RISK', notify: true }) })).status, 403);

    // Legacy unowned journey cannot be read, overwritten, or claimed by any device (fail-closed 403)
    await store.saveJourney({ ...makeTestJourney('legacy-unowned'), ownerDeviceId: '' });
    assert.equal((await fetch(`${srv.baseUrl}/api/journeys/legacy-unowned`, { headers: headersA })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/journeys/legacy-unowned`, { method: 'PUT', headers: headersA, body: JSON.stringify(makeTestJourney('legacy-unowned')) })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/journeys`, { method: 'POST', headers: headersA, body: JSON.stringify(makeTestJourney('legacy-unowned')) })).status, 403);

    // Device A refreshes FCM token cleanly
    const tokenA2 = 'fcm_device_a_token_2_'.padEnd(40, 'b');
    const refreshRes = await fetch(`${srv.baseUrl}/api/devices/register`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ platform: 'android', fcmToken: tokenA2 }),
    });
    assert.equal(refreshRes.status, 200);
    const storedDevA = await store.getDevice(regA.body.deviceId, { includeToken: true });
    assert.equal(storedDevA.fcmToken, tokenA2);

    // Monitor endpoint rejects missing/wrong secret, accepts valid secret
    assert.equal((await fetch(`${srv.baseUrl}/api/monitor/run`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/api/monitor/run`, { method: 'POST', headers: { 'X-Monitor-Secret': 'wrong' } })).status, 401);
    const monOk = await fetch(`${srv.baseUrl}/api/monitor/run`, {
      method: 'POST',
      headers: { 'X-Monitor-Secret': 'super-monitor-secret' },
    });
    assert.equal(monOk.status, 200);

    // Rate limiting kicks in after >15 registration calls per minute
    let got429 = false;
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${srv.baseUrl}/api/devices/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'web' }),
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true);
  } finally {
    await srv.close();
  }
});

test('monitor cycle dispatches FCM pushes, deduplicates repeats, cleans UNREGISTERED tokens, and preserves SNS', async () => {
  const store = createStore();
  const snsCalls = [];
  const notifier = {
    configured: true,
    async sendNotification(args) {
      snsCalls.push(args);
      return { sent: true, channels: ['sms'], messageIds: ['sns-1'] };
    },
  };

  const sentTokens = [];
  const fcm = {
    configured: true,
    async sendToToken(args) {
      sentTokens.push(args);
      if (args.token.startsWith('dead_token')) {
        return { ok: false, permanentInvalidToken: true, errorCode: 'UNREGISTERED', error: 'NotRegistered' };
      }
      if (args.token.startsWith('flaky_token')) {
        return { ok: false, permanentInvalidToken: false, errorCode: 'UNAVAILABLE', error: 'Retry later' };
      }
      return { ok: true, messageId: `msg-${sentTokens.length}`, permanentInvalidToken: false };
    },
  };

  const liveToken = 'live_token_'.padEnd(32, 'a');
  const deadToken = 'dead_token_'.padEnd(32, 'b');
  const flakyToken = 'flaky_token_'.padEnd(32, 'c');

  for (const [idx, tok] of [liveToken, deadToken, flakyToken].entries()) {
    const id = generateDeviceId();
    const { secretHash, secretSalt } = await hashDeviceSecret(generateDeviceSecret());
    await store.registerDevice({ deviceId: id, platform: 'android', fcmToken: tok, secretHash, secretSalt });
    await store.bindJourneyDevice('trip-mon', id);
    if (idx === 0) {
      await store.saveJourney({
        ...makeTestJourney('trip-mon'),
        ownerDeviceId: id,
        passengerPhone: '+919876543210',
        notifyPrefs: { enabled: true, mode: 'smart', delaySurge: false, cooldownMinutes: 10 },
      });
    }
  }

  let delayVal = 0;
  const fetchStatus = async ({ train }) => ({
    available: true,
    source: 'ntes',
    isLive: true,
    delayMinutes: train === '12919' ? delayVal : 0,
    platform: '2',
  });

  const baseNow = Date.now();

  // Cycle 1: establish baseline (delay 0)
  const c1 = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: baseNow });
  assert.equal(c1.alertsEmitted, 0);
  assert.equal(sentTokens.length, 0);

  // Cycle 2: delay jumps to 15 min -> HIGH RISK -> dispatches FCM to all 3, SNS to phone
  delayVal = 15;
  const c2 = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: baseNow + 60000 });
  assert.equal(c2.alertsEmitted, 1);
  assert.equal(c2.fcmSent, 1);
  assert.equal(c2.fcmCleaned, 1);
  assert.equal(snsCalls.length, 1);
  assert.equal(sentTokens.length, 3);
  assert.equal(sentTokens[0].channelId, 'railrelay_risk_critical');
  assert.equal(sentTokens[0].priority, 'high');

  // Verify dead token was cleaned up and unbound, while flaky token remains bound
  const remainingDevices = await store.listJourneyDevices('trip-mon');
  assert.deepEqual(remainingDevices.map(d => d.fcmToken).sort(), [flakyToken, liveToken].sort());

  // Cycle 3: simulate overlapping/duplicate alert attempt with reset lastBaseline within cooldown -> dedupe lock prevents duplicate dispatch
  const savedJourney = await store.getJourney('trip-mon');
  await store.saveJourney({
    ...savedJourney,
    legs: savedJourney.legs.map((l, i) => (i === 0 ? { ...l, delay: 0 } : l)),
    lastBaseline: {
      journeyKey: savedJourney.lastBaseline.journeyKey,
      connections: {
        '12919->12952@New Delhi': {
          level: 'LOW',
          actual: 20,
          delay: 0,
          station: 'New Delhi',
          train: '12919',
          nextTrain: '12952',
          nextDeparture: '12:20',
        },
      },
    },
  });
  const c3 = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: baseNow + 80000 });
  assert.equal(c3.alertsEmitted, 0);
  assert.equal(snsCalls.length, 1);
  assert.equal(sentTokens.length, 3);
});

test('monitor refreshes every connection train and notifies LOW to HIGH RISK to MISSED transitions once', async () => {
  const store = createStore();
  const deviceId = generateDeviceId();
  const token = 'risk_transition_token_'.padEnd(40, 'r');
  const { secretHash, secretSalt } = await hashDeviceSecret(generateDeviceSecret());
  await store.registerDevice({ deviceId, platform: 'android', fcmToken: token, secretHash, secretSalt });
  await store.saveJourney({ ...makeTestJourney('trip-risk-transition'), ownerDeviceId: deviceId });
  await store.bindJourneyDevice('trip-risk-transition', deviceId);

  const sent = [];
  const fcm = { configured: true, async sendToToken(args) { sent.push(args); return { ok: true, messageId: `risk-${sent.length}` }; } };
  const notifier = { configured: false, async sendNotification() { return { sent: false, channels: [], messageIds: [] }; } };
  const requests = [];
  let delay = 0;
  let stale = false;
  let unavailableTrain = '';
  let cycleNow = Date.now();
  const fetchStatus = async params => {
    requests.push(params);
    if (params.train === unavailableTrain) return { available: false, source: 'error', isLive: false, stale: true };
    return { available: true, source: 'ntes', isLive: true, stale, delayMinutes: params.train === '12919' ? delay : 0, lastUpdatedAt: new Date(cycleNow - (stale ? 20 * 60000 : 0)).toISOString() };
  };

  const low = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: cycleNow });
  assert.equal(low.results[0].risk, 'LOW');
  assert.equal(low.alertsEmitted, 0, 'a normal journey should not notify');

  delay = 11;
  cycleNow += 60000;
  const high = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: cycleNow });
  assert.equal(high.results[0].risk, 'HIGH RISK');
  assert.equal(high.alertsEmitted, 1);
  assert.equal(sent.at(-1).data.level, 'HIGH RISK');

  delay = 30;
  unavailableTrain = '12952';
  cycleNow += 60000;
  const missingConnectionStatus = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: cycleNow });
  assert.equal(missingConnectionStatus.alertsEmitted, 0, 'do not declare connection risk without a fresh connecting-train status');
  assert.equal(missingConnectionStatus.results[0].risk, 'HIGH RISK');

  unavailableTrain = '';
  stale = true;
  cycleNow += 16 * 60000;
  const staleCycle = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: cycleNow });
  assert.equal(staleCycle.alertsEmitted, 0, 'stale status must not create a false recovery or risk notification');
  assert.equal(staleCycle.results[0].risk, 'HIGH RISK', 'the last verified risk is retained while train status is stale');

  stale = false;
  cycleNow += 60000;
  const missed = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: cycleNow });
  assert.equal(missed.results[0].risk, 'MISSED');
  assert.equal(missed.alertsEmitted, 1);
  assert.equal(sent.at(-1).data.level, 'MISSED');

  cycleNow += 60000;
  const repeated = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: cycleNow });
  assert.equal(repeated.alertsEmitted, 0, 'repeated polling must not resend an already handled risk state');
  assert.ok(requests.every(request => request.bypassCache === true), 'both trains are fetched fresh on every risk pass');
  assert.deepEqual((await store.listAlerts('trip-risk-transition', 10)).map(alert => alert.level), ['MISSED', 'HIGH RISK']);
});

test('monitor sends one upcoming interchange alert with connecting train details and ignores ordinary polls', async () => {
  const store = createStore();
  const deviceId = generateDeviceId();
  const token = 'upcoming_interchange_token_'.padEnd(40, 'u');
  const { secretHash, secretSalt } = await hashDeviceSecret(generateDeviceSecret());
  await store.registerDevice({ deviceId, platform: 'android', fcmToken: token, secretHash, secretSalt });
  const journey = makeTestJourney('trip-upcoming-interchange');
  journey.legs[1].trainName = 'Connecting Express';
  journey.legs.push(
    { ...journey.legs[0], id: 3, from: 'Mumbai Central', fromCode: 'MMCT', stationFromCode: 'MMCT' },
    { ...journey.legs[1], id: 4, to: 'Pune Jn', toCode: 'PUNE', stationToCode: 'PUNE' },
  );
  journey.notifyPrefs = { enabled: true, mode: 'smart', cooldownMinutes: 10 };
  await store.saveJourney({ ...journey, ownerDeviceId: deviceId });
  await store.bindJourneyDevice(journey.id, deviceId);
  const otherJourney = {
    ...journey,
    id: 'trip-upcoming-interchange-other',
    legs: journey.legs.map(leg => ({ ...leg, id: `other-${leg.id}` })),
  };
  await store.saveJourney({ ...otherJourney, ownerDeviceId: deviceId });
  await store.bindJourneyDevice(otherJourney.id, deviceId);

  const sent = [];
  const fcm = { configured: true, async sendToToken(args) { sent.push(args); return { ok: true, messageId: 'upcoming' }; } };
  const notifier = { configured: false, async sendNotification() { return { sent: false, channels: [], messageIds: [] }; } };
  let approaching = false;
  let now = Date.now();
  const fetchStatus = async ({ train }) => ({
    available: true,
    source: 'ntes',
    isLive: true,
    stale: false,
    delayMinutes: 0,
    lastUpdatedAt: new Date(now).toISOString(),
    ...(train === '12919' && approaching ? { nextHalt: { stationCode: 'NDLS', stationName: 'New Delhi' } } : {}),
    ...(train === '12952' ? { fromStop: { expectedDeparture: '12:20' } } : {}),
  });

  const ordinary = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now });
  assert.equal(ordinary.alertsEmitted, 0);
  assert.equal(sent.length, 0, 'normal journey status should not generate an alert');

  approaching = true;
  now += 60000;
  const upcoming = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now });
  assert.equal(upcoming.alertsEmitted, 4, 'both connections on both journeys need distinct dedupe identities');
  assert.equal(sent.length, 4);
  assert.equal(new Set(sent.map(item => item.data.dedupeKey)).size, 4);
  assert.match(sent[0].body, /New Delhi/);
  assert.match(sent[0].body, /12952 \(Connecting Express\)/);
  assert.match(sent[0].body, /12:20/);

  now += 60000;
  const duplicate = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now });
  assert.equal(duplicate.alertsEmitted, 0);
  assert.equal(sent.length, 4, 'repeated polls must not resend handled interchange events');
});

test('monitor cycle validates NTES train identifier formats consistently with backend', async () => {
  const store = createStore({ tableName: '' });
  const notifier = { configured: false, async sendNotification() { return { sent: false, channels: [], messageIds: [] }; } };
  const fcm = createFcmClient({ credentials: null });
  const fetchedTrains = [];
  const fetchStatus = async ({ train }) => {
    fetchedTrains.push(train);
    return { available: true, source: 'ntes', isLive: true, delayMinutes: 0, platform: '1' };
  };

  const today = new Date().toISOString().slice(0, 10);
  await store.saveJourney({
    id: 'trip-id-formats',
    ownerDeviceId: 'dev-1',
    source: 'Alpha',
    destination: 'Beta',
    date: today,
    buffer: 10,
    monitoringEnabled: true,
    legs: [
      { id: 'v1', from: 'A', to: 'B', train: '12919', departure: '08:00', arrival: '10:00', delay: 0 },
      { id: 'v2', from: 'B', to: 'C', train: '12919-A', departure: '10:30', arrival: '12:00', delay: 0 },
      { id: 'v3', from: 'C', to: 'D', train: '01234/B', departure: '12:30', arrival: '14:00', delay: 0 },
      { id: 'v4', from: 'D', to: 'E', train: 'RAJ_1', departure: '14:30', arrival: '16:00', delay: 0 },
      { id: 'v5', from: 'E', to: 'F', train: 'EXP 42', departure: '16:30', arrival: '18:00', delay: 0 },
      { id: 'i1', from: 'F', to: 'G', train: '', departure: '18:30', arrival: '19:00', delay: 0 },
      { id: 'i2', from: 'G', to: 'H', train: '   ', departure: '19:30', arrival: '20:00', delay: 0 },
      { id: 'i3', from: 'H', to: 'I', train: '12919@bad', departure: '20:30', arrival: '21:00', delay: 0 },
      { id: 'i4', from: 'I', to: 'J', train: 'X'.repeat(21), departure: '21:30', arrival: '22:00', delay: 0 },
    ],
  });

  const summary = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: Date.now() });
  assert.equal(summary.checkedJourneys, 1);
  assert.deepEqual(fetchedTrains, ['12919', '12919-A', '01234/B', 'RAJ_1', 'EXP 42']);
});

test('POST /api/alerts blocks caller-triggered SNS SMS and shared topic broadcasts while monitor notifications still work', async () => {
  const store = createStore();
  const published = [];
  const fakeSns = {
    async send(cmd) {
      published.push(cmd.input);
      return { MessageId: `sns-msg-${published.length}` };
    },
  };
  const topicArn = 'arn:aws:sns:ap-south-1:123456789012:RailRelayAlerts';
  const notifier = createNotifier({
    topicArn,
    smsEnabled: true,
    snsClient: fakeSns,
  });
  const fcm = createFcmClient({ credentials: null });

  let delayVal = 0;
  const railClient = {
    cacheMs: 60000,
    hasApiKey: () => true,
    keyCount: () => 1,
    getQuota: () => ({}),
    rail: async () => ({}),
    fetchTrainLiveStatus: async ({ train }) => ({
      available: true,
      source: 'ntes',
      isLive: true,
      delayMinutes: train === '12919' ? delayVal : 0,
      platform: '2',
    }),
  };

  const app = createApp({
    store,
    notifier,
    fcm,
    railClient,
    devicePepper: 'pepper-p01',
    getMonitorSecret: () => 'monitor-secret-p01',
  });
  const srv = await startTestServer(app);

  try {
    const reg = await fetch(`${srv.baseUrl}/api/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'web' }),
    }).then(r => r.json());
    const headers = {
      'Content-Type': 'application/json',
      'X-Device-Id': reg.deviceId,
      Authorization: `Bearer ${reg.deviceSecret}`,
    };

    const j = {
      ...makeTestJourney('trip-p01'),
      passengerPhone: '+919876543210',
      notifyPrefs: { enabled: true, mode: 'smart', delaySurge: false, cooldownMinutes: 10 },
    };
    const putRes = await fetch(`${srv.baseUrl}/api/journeys/${j.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(j),
    });
    assert.equal(putRes.status, 200);

    // 1. Public POST /api/alerts with caller-supplied phoneNumber + notify: true
    //    must NOT invoke SNS SMS or publish untrusted content to the shared topic.
    const alertRes = await fetch(`${srv.baseUrl}/api/alerts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        journeyId: j.id,
        status: 'HIGH RISK',
        kind: 'test',
        title: 'Untrusted phishing title',
        message: 'Untrusted broadcast message https://evil.example',
        notify: true,
        phoneNumber: '+15551234567',
      }),
    }).then(async r => ({ status: r.status, body: await r.json() }));

    assert.equal(alertRes.status, 201);
    assert.equal(alertRes.body.sns.sent, false);
    assert.deepEqual(alertRes.body.sns.channels, []);
    assert.match(alertRes.body.sns.skippedReason, /disabled for security/);
    assert.equal(published.length, 0, 'POST /api/alerts must trigger zero SNS PublishCommand calls');

    // In-app alert persistence still works cleanly
    const alertsList = await fetch(`${srv.baseUrl}/api/alerts/${j.id}`, { headers }).then(r => r.json());
    assert.equal(alertsList.alerts.length, 1);
    assert.equal(alertsList.alerts[0].title, 'Untrusted phishing title');

    // 2. Also verify notify: false with caller-supplied phoneNumber triggers zero SNS calls
    const quietRes = await fetch(`${srv.baseUrl}/api/alerts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        journeyId: j.id,
        status: 'LOW',
        title: 'Quiet alert',
        message: 'Saved only',
        notify: false,
        phoneNumber: '+15559876543',
      }),
    }).then(async r => ({ status: r.status, body: await r.json() }));
    assert.equal(quietRes.status, 201);
    assert.equal(quietRes.body.sns, null);
    assert.equal(published.length, 0);

    // 3. Trusted server-side monitor path (authenticated POST /api/monitor/run)
    //    STILL dispatches legitimate transactional SNS SMS + topic notifications.
    const monHeaders = { 'X-Monitor-Secret': 'monitor-secret-p01' };
    const baselineRes = await fetch(`${srv.baseUrl}/api/monitor/run`, { method: 'POST', headers: monHeaders });
    assert.equal(baselineRes.status, 200);
    assert.equal(published.length, 0);

    delayVal = 15;
    const transitionRes = await fetch(`${srv.baseUrl}/api/monitor/run`, { method: 'POST', headers: monHeaders });
    assert.equal(transitionRes.status, 200);
    const transitionBody = await transitionRes.json();
    assert.equal(transitionBody.notificationsSent, 1);
    assert.equal(published.length, 2);
    assert.equal(published[0].PhoneNumber, '+919876543210');
    assert.equal(published[1].TopicArn, topicArn);
  } finally {
    await srv.close();
  }
});
