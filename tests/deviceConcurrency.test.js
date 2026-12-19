import test from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import {
  generateDeviceId,
  generateDeviceSecret,
  hashDeviceSecret,
} from '../backend/auth.js';
import { createStore } from '../backend/aws.js';
import { createFcmClient } from '../backend/fcm.js';
import { createApp } from '../backend/server.js';
import { runMonitorCycle } from '../aws/monitor.mjs';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => map.set(key, String(val)),
    removeItem: key => map.delete(key),
    clear: () => map.clear(),
  };
}

async function startTestServer(app) {
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function loadFreshApiModule() {
  return import(`../ui/services/api.js?bust=${Date.now()}-${Math.random()}`);
}

function makeTestJourney(id = 'trip-conc') {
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

function createFakeDynamoDoc() {
  const items = new Map();
  const commands = [];

  const getKey = input => `${input.Key.PK}|${input.Key.SK}`;
  const itemKey = item => `${item.PK}|${item.SK}`;

  const docClient = {
    items,
    commands,
    async send(cmd) {
      commands.push({ name: cmd.constructor?.name || 'Unknown', input: cmd.input });
      const name = cmd.constructor?.name || '';
      const input = cmd.input || {};

      if (name === 'GetCommand') {
        const found = items.get(getKey(input));
        return { Item: found ? structuredClone(found) : undefined };
      }

      if (name === 'PutCommand') {
        const key = itemKey(input.Item);
        const exists = items.has(key);
        if (input.ConditionExpression === 'attribute_not_exists(PK) AND attribute_not_exists(SK)' && exists) {
          const err = new Error('Conditional check failed');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        items.set(key, structuredClone(input.Item));
        return {};
      }

      if (name === 'UpdateCommand') {
        const key = getKey(input);
        const existing = items.get(key);
        const cond = input.ConditionExpression || '';
        const vals = input.ExpressionAttributeValues || {};

        const failCond = () => {
          const err = new Error('Conditional check failed');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        };

        if (cond.includes('attribute_exists(PK)') && !existing) failCond();
        if (
          cond.includes('fcmToken = :expectedToken') &&
          (!Object.hasOwn(existing, 'fcmToken') || existing.fcmToken !== vals[':expectedToken'])
        ) {
          failCond();
        }
        if (cond.includes('fcmToken <> :empty') && (!existing?.fcmToken || existing.fcmToken === '')) {
          failCond();
        }
        if (cond.includes('fcmToken = :empty') && existing?.fcmToken && existing.fcmToken !== '') {
          failCond();
        }
        if (cond.includes('fcmToken <> :fcmToken') && existing?.fcmToken === vals[':fcmToken']) {
          failCond();
        }
        if (cond.includes('AND fcmToken = :fcmToken') && existing?.fcmToken !== vals[':fcmToken']) {
          failCond();
        }

        const next = { ...(existing ? structuredClone(existing) : input.Key) };
        const expr = input.UpdateExpression || '';
        const names = input.ExpressionAttributeNames || {};
        const setMatch = expr.match(/SET\s+(.+?)(?:\s+ADD\s+|$)/);
        if (setMatch) {
          for (const assignment of setMatch[1].split(',')) {
            const [rawAttr, rawVal] = assignment.split('=').map(s => s.trim());
            const attr = names[rawAttr] || rawAttr;
            next[attr] = vals[rawVal];
          }
        }
        const addMatch = expr.match(/ADD\s+(\S+)\s+(\S+)/);
        if (addMatch) {
          const attr = names[addMatch[1]] || addMatch[1];
          next[attr] = Number(next[attr] || 0) + Number(vals[addMatch[2]] || 0);
        }

        items.set(key, next);
        return { Attributes: structuredClone(next) };
      }

      throw new Error(`Unsupported fake DynamoDB command: ${name}`);
    },
  };

  return docClient;
}

test('concurrent 401 responses coalesce into a single re-registration and preserve FCM token', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;
  globalThis.localStorage = createMemoryStorage();

  const store = createStore();
  const app = createApp({ store, fcm: createFcmClient({ credentials: null }), devicePepper: 'pepper-c1' });
  const srv = await startTestServer(app);

  let freshRegCalls = 0;
  const registeredTokens = [];
  const authIdsSeen = new Set();

  try {
    const api = await loadFreshApiModule();
    const staleToken = 'stale_device_fcm_token_'.padEnd(40, 's');
    const staleId = generateDeviceId();
    const staleSecret = generateDeviceSecret();
    globalThis.localStorage.setItem(
      'railrelay-device-auth',
      JSON.stringify({
        deviceId: staleId,
        deviceSecret: staleSecret,
        lastToken: staleToken,
        pushActive: true,
        updatedAt: Date.now(),
      })
    );

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url).startsWith('http') ? String(url) : `${srv.baseUrl}${url}`;
      const headers = new Headers(init.headers || {});
      if (target.endsWith('/api/devices/register') && init.method === 'POST' && !headers.get('X-Device-Id')) {
        freshRegCalls += 1;
        const body = JSON.parse(init.body || '{}');
        registeredTokens.push(body.fcmToken || '');
        // Delay slightly so all concurrent 401 callers overlap the in-flight registration
        await new Promise(r => setTimeout(r, 40));
      }
      const res = await originalFetch(target, init);
      if (res.status === 200 && target.includes('/api/journeys')) {
        authIdsSeen.add(headers.get('X-Device-Id'));
      }
      return res;
    };

    const responses = await Promise.all([
      api.authenticatedApiFetch('/api/journeys'),
      api.authenticatedApiFetch('/api/journeys'),
      api.authenticatedApiFetch('/api/journeys'),
      api.authenticatedApiFetch('/api/journeys'),
    ]);

    for (const r of responses) {
      assert.equal(r.status, 200);
    }
    assert.equal(freshRegCalls, 1, 'Expected exactly one fresh device registration across concurrent 401s');
    assert.equal(authIdsSeen.size, 1, 'All retried requests must reuse the exact same refreshed device ID');
    assert.deepEqual(registeredTokens, [staleToken], 'FCM token must be preserved during re-registration');

    const [newId] = [...authIdsSeen];
    assert.notEqual(newId, staleId);
    const saved = await store.getDevice(newId, { includeToken: true });
    assert.equal(saved.fcmToken, staleToken);
    assert.equal(saved.pushEnabled, true);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.localStorage = originalStorage;
    await srv.close();
  }
});

test('concurrent syncDevicePushToken calls serialize safely and preserve latest token across 401', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;
  globalThis.localStorage = createMemoryStorage();

  const store = createStore();
  const app = createApp({ store, fcm: createFcmClient({ credentials: null }), devicePepper: 'pepper-c2' });
  const srv = await startTestServer(app);

  let freshRegCalls = 0;
  try {
    const api = await loadFreshApiModule();
    const staleId = generateDeviceId();
    const staleSecret = generateDeviceSecret();
    const tok1 = 'fcm_token_sync_one_'.padEnd(40, '1');
    const tok2 = 'fcm_token_sync_two_'.padEnd(40, '2');
    const tok3 = 'fcm_token_sync_three_'.padEnd(40, '3');

    globalThis.localStorage.setItem(
      'railrelay-device-auth',
      JSON.stringify({
        deviceId: staleId,
        deviceSecret: staleSecret,
        lastToken: 'old_token_'.padEnd(40, '0'),
        pushActive: true,
        updatedAt: Date.now(),
      })
    );

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url).startsWith('http') ? String(url) : `${srv.baseUrl}${url}`;
      const headers = new Headers(init.headers || {});
      if (target.endsWith('/api/devices/register') && init.method === 'POST' && !headers.get('X-Device-Id')) {
        freshRegCalls += 1;
        await new Promise(r => setTimeout(r, 25));
      }
      return originalFetch(target, init);
    };

    const results = await Promise.all([
      api.syncDevicePushToken(tok1, true),
      api.syncDevicePushToken(tok2, true),
      api.syncDevicePushToken(tok3, true),
    ]);

    assert.equal(freshRegCalls, 1, 'Concurrent token syncs facing 401 must only register once');
    const ids = new Set(results.map(r => r.deviceId));
    assert.equal(ids.size, 1);

    const storedAuth = await api.loadStoredDeviceAuth();
    assert.equal(storedAuth.lastToken, tok3, 'Latest requested token must win in client storage');
    const serverDevice = await store.getDevice(storedAuth.deviceId, { includeToken: true });
    assert.equal(serverDevice.fcmToken, tok3, 'Latest requested token must win on backend');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.localStorage = originalStorage;
    await srv.close();
  }
});

test('concurrent authenticatedApiFetch 401 and syncDevicePushToken share one registration and apply new token', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;
  globalThis.localStorage = createMemoryStorage();

  const store = createStore();
  const app = createApp({ store, fcm: createFcmClient({ credentials: null }), devicePepper: 'pepper-c3' });
  const srv = await startTestServer(app);

  let freshRegCalls = 0;
  try {
    const api = await loadFreshApiModule();
    const oldToken = 'old_push_token_'.padEnd(40, 'a');
    const newToken = 'new_push_token_'.padEnd(40, 'b');

    globalThis.localStorage.setItem(
      'railrelay-device-auth',
      JSON.stringify({
        deviceId: generateDeviceId(),
        deviceSecret: generateDeviceSecret(),
        lastToken: oldToken,
        pushActive: true,
        updatedAt: Date.now(),
      })
    );

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url).startsWith('http') ? String(url) : `${srv.baseUrl}${url}`;
      const headers = new Headers(init.headers || {});
      if (target.endsWith('/api/devices/register') && init.method === 'POST' && !headers.get('X-Device-Id')) {
        freshRegCalls += 1;
        await new Promise(r => setTimeout(r, 40));
      }
      return originalFetch(target, init);
    };

    const [journeysRes, syncRes] = await Promise.all([
      api.authenticatedApiFetch('/api/journeys'),
      api.syncDevicePushToken(newToken, true),
    ]);

    assert.equal(journeysRes.status, 200);
    assert.equal(syncRes.registered, true);
    assert.equal(freshRegCalls, 1);

    const auth = await api.loadStoredDeviceAuth();
    assert.equal(auth.lastToken, newToken);
    const serverDevice = await store.getDevice(auth.deviceId, { includeToken: true });
    assert.equal(serverDevice.fcmToken, newToken);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.localStorage = originalStorage;
    await srv.close();
  }
});

test('failed registration cleans up in-flight state, preserves token, and succeeds on retry', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;
  globalThis.localStorage = createMemoryStorage();

  const store = createStore();
  const app = createApp({ store, fcm: createFcmClient({ credentials: null }), devicePepper: 'pepper-c4' });
  const srv = await startTestServer(app);

  let failNextFreshReg = true;
  let freshRegCalls = 0;

  try {
    const api = await loadFreshApiModule();
    const savedToken = 'preserved_push_token_'.padEnd(40, 'p');

    globalThis.localStorage.setItem(
      'railrelay-device-auth',
      JSON.stringify({
        deviceId: generateDeviceId(),
        deviceSecret: generateDeviceSecret(),
        lastToken: savedToken,
        pushActive: true,
        updatedAt: Date.now(),
      })
    );

    globalThis.fetch = async (url, init = {}) => {
      const target = String(url).startsWith('http') ? String(url) : `${srv.baseUrl}${url}`;
      const headers = new Headers(init.headers || {});
      if (target.endsWith('/api/devices/register') && init.method === 'POST' && !headers.get('X-Device-Id')) {
        freshRegCalls += 1;
        if (failNextFreshReg) {
          failNextFreshReg = false;
          return new Response(JSON.stringify({ error: 'Temporary outage' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return originalFetch(target, init);
    };

    // First attempt fails cleanly
    await assert.rejects(() => api.authenticatedApiFetch('/api/journeys'), /Temporary outage/);
    assert.equal(freshRegCalls, 1);

    // Preserved token was not lost by the failed registration
    const afterFail = await api.loadStoredDeviceAuth();
    assert.equal(afterFail.lastToken, savedToken);

    // Retry succeeds and registers with the preserved FCM token
    const retryRes = await api.authenticatedApiFetch('/api/journeys');
    assert.equal(retryRes.status, 200);
    assert.equal(freshRegCalls, 2);

    const afterRetry = await api.loadStoredDeviceAuth();
    const serverDevice = await store.getDevice(afterRetry.deviceId, { includeToken: true });
    assert.equal(serverDevice.fcmToken, savedToken);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.localStorage = originalStorage;
    await srv.close();
  }
});

test('DynamoDB device updates use atomic conditional UpdateCommand and reject stale invalidation', async () => {
  const doc = createFakeDynamoDoc();
  const store = createStore({ tableName: 'RailRelayTest', docClient: doc });

  const deviceId = generateDeviceId();
  const { secretHash, secretSalt } = await hashDeviceSecret(generateDeviceSecret());
  const tok1 = 'ddb_token_old_'.padEnd(40, '1');
  const tok2 = 'ddb_token_new_'.padEnd(40, '2');

  // 1. registerDevice sets attribute_not_exists guard
  await store.registerDevice({ deviceId, platform: 'android', fcmToken: tok1, secretHash, secretSalt });
  assert.equal(doc.commands[0].name, 'PutCommand');
  assert.equal(doc.commands[0].input.ConditionExpression, 'attribute_not_exists(PK) AND attribute_not_exists(SK)');

  // Duplicate registerDevice for same deviceId fails closed via ConditionalCheckFailedException
  await assert.rejects(
    () => store.registerDevice({ deviceId, platform: 'android', fcmToken: tok2, secretHash, secretSalt }),
    err => err.name === 'ConditionalCheckFailedException'
  );

  // 2. Transient invalidation increments failureCount atomically without clearing token
  const transient = await store.invalidateDeviceToken(deviceId, 'UNAVAILABLE', { clearToken: false, expectedToken: tok1 });
  assert.equal(transient.failureCount, 1);
  assert.equal(transient.hasFcmToken, true);

  // 3. Metadata-only update (fcmToken undefined) uses UpdateCommand and preserves token + failureCount
  doc.commands.length = 0;
  const metaUpdated = await store.updateDeviceToken({ deviceId, platform: 'ios' });
  assert.equal(metaUpdated.platform, 'ios');
  assert.equal(metaUpdated.failureCount, 1);
  assert.equal(metaUpdated.hasFcmToken, true);
  assert.ok(doc.commands.every(c => c.name === 'UpdateCommand'), 'updateDeviceToken must never overwrite with PutCommand');

  // 4. Token refresh to tok2 resets failureCount and updates tokenUpdatedAt
  const refreshed = await store.updateDeviceToken({ deviceId, platform: 'android', fcmToken: tok2, pushEnabled: true });
  assert.equal(refreshed.failureCount, 0);
  assert.equal(refreshed.invalidReason, '');
  assert.equal(refreshed.hasFcmToken, true);

  // 5. Stale invalidation expecting tok1 does NOT clear tok2 or increment failureCount
  const staleInv = await store.invalidateDeviceToken(deviceId, 'UNREGISTERED', { clearToken: true, expectedToken: tok1 });
  assert.equal(staleInv, null);
  const afterStale = await store.getDevice(deviceId, { includeToken: true });
  assert.equal(afterStale.fcmToken, tok2);
  assert.equal(afterStale.pushEnabled, true);
  assert.equal(afterStale.failureCount, 0);

  // 6. Matching invalidation expecting tok2 clears token and increments failureCount
  const matchedInv = await store.invalidateDeviceToken(deviceId, 'UNREGISTERED', { clearToken: true, expectedToken: tok2 });
  assert.equal(matchedInv.hasFcmToken, false);
  assert.equal(matchedInv.pushEnabled, false);
  assert.equal(matchedInv.failureCount, 1);

  // 7. Missing device returns null instead of resurrecting a record
  const missingId = generateDeviceId();
  assert.equal(await store.updateDeviceToken({ deviceId: missingId, platform: 'android', fcmToken: tok2 }), null);
  assert.equal(await store.invalidateDeviceToken(missingId, 'UNREGISTERED'), null);
  assert.equal(await store.getDevice(missingId), null);

  // 8. Concurrent backend updates (metadata-only vs token refresh) preserve both fields
  const dev2 = generateDeviceId();
  await store.registerDevice({ deviceId: dev2, platform: 'android', fcmToken: tok1, secretHash, secretSalt });
  await Promise.all([
    store.updateDeviceToken({ deviceId: dev2, platform: 'ios' }),
    store.updateDeviceToken({ deviceId: dev2, fcmToken: tok2, pushEnabled: true }),
    store.invalidateDeviceToken(dev2, 'UNAVAILABLE', { clearToken: false, expectedToken: tok1 }),
  ]);
  const dev2Final = await store.getDevice(dev2, { includeToken: true });
  assert.equal(dev2Final.platform, 'ios');
  assert.equal(dev2Final.fcmToken, tok2);
  assert.equal(dev2Final.pushEnabled, true);
});

test('monitor cycle does not clear or unbind a refreshed token when FCM rejects the stale token', async () => {
  const store = createStore();
  const deviceId = generateDeviceId();
  const oldToken = 'monitor_stale_token_'.padEnd(40, 'o');
  const newToken = 'monitor_fresh_token_'.padEnd(40, 'n');
  const { secretHash, secretSalt } = await hashDeviceSecret(generateDeviceSecret());

  await store.registerDevice({ deviceId, platform: 'android', fcmToken: oldToken, secretHash, secretSalt });
  await store.saveJourney({
    ...makeTestJourney('trip-stale-race'),
    ownerDeviceId: deviceId,
    notifyPrefs: { enabled: true, mode: 'smart', delaySurge: false, cooldownMinutes: 10 },
  });
  await store.bindJourneyDevice('trip-stale-race', deviceId);

  const fcm = {
    configured: true,
    async sendToToken({ token }) {
      // Simulate client refreshing token while monitor's FCM request for oldToken is in flight
      if (token === oldToken) {
        await store.updateDeviceToken({ deviceId, platform: 'android', fcmToken: newToken, pushEnabled: true });
        return { ok: false, permanentInvalidToken: true, errorCode: 'UNREGISTERED', error: 'Old token gone' };
      }
      return { ok: true, messageId: 'ok', permanentInvalidToken: false };
    },
  };
  const notifier = { configured: false, async sendNotification() { return { sent: false, channels: [], messageIds: [] }; } };

  let delayVal = 0;
  const fetchStatus = async ({ train }) => ({
    available: true,
    source: 'railradar',
    isLive: true,
    delayMinutes: train === '12919' ? delayVal : 0,
    platform: '2',
  });

  const baseNow = Date.now();
  await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: baseNow });

  delayVal = 15;
  const summary = await runMonitorCycle({ store, notifier, fcm, fetchStatus, now: baseNow + 60000 });
  assert.equal(summary.fcmCleaned, 0, 'Stale UNREGISTERED response must not clean a refreshed token');

  const storedDevice = await store.getDevice(deviceId, { includeToken: true });
  assert.equal(storedDevice.fcmToken, newToken);
  assert.equal(storedDevice.pushEnabled, true);
  assert.equal(storedDevice.failureCount, 0);

  const bound = await store.listJourneyDevices('trip-stale-race');
  assert.equal(bound.length, 1);
  assert.equal(bound[0].fcmToken, newToken);
});

async function loadApiWithMockCapacitor({ isNativePlatform, preferences }) {
  globalThis.__testCapacitorMock = { isNativePlatform, preferences };
  const built = await esbuild.build({
    entryPoints: ['ui/services/api.js'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    plugins: [
      {
        name: 'mock-capacitor',
        setup(build) {
          build.onResolve({ filter: /^@capacitor\/core$/ }, () => ({ path: 'mock-core', namespace: 'mock' }));
          build.onResolve({ filter: /^@capacitor\/preferences$/ }, () => ({ path: 'mock-prefs', namespace: 'mock' }));
          build.onLoad({ filter: /^mock-core$/, namespace: 'mock' }, () => ({
            contents: `export const Capacitor = {
              isNativePlatform: () => globalThis.__testCapacitorMock.isNativePlatform(),
              getPlatform: () => globalThis.__testCapacitorMock.isNativePlatform() ? 'android' : 'web',
            };`,
            loader: 'js',
          }));
          build.onLoad({ filter: /^mock-prefs$/, namespace: 'mock' }, () => ({
            contents: `export const Preferences = {
              get: opts => globalThis.__testCapacitorMock.preferences.get(opts),
              set: opts => globalThis.__testCapacitorMock.preferences.set(opts),
              remove: opts => globalThis.__testCapacitorMock.preferences.remove(opts),
            };`,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const code = built.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(`${code}\n// ${Date.now()}-${Math.random()}`).toString('base64')}`;
  return import(dataUrl);
}

test('loadStoredDeviceAuth never returns stale credentials if authGeneration changes during Preferences.get or localStorage read', async () => {
  const originalStorage = globalThis.localStorage;
  const staleAuth = {
    deviceId: generateDeviceId(),
    deviceSecret: generateDeviceSecret(),
    lastToken: 'stale_native_tok_'.padEnd(36, 's'),
    pushActive: true,
    updatedAt: Date.now(),
  };

  let resolveDelayedGet;
  let getStarted;
  const getStartedPromise = new Promise(resolve => {
    getStarted = resolve;
  });

  const mockPrefs = {
    get: () => {
      getStarted();
      return new Promise(resolve => {
        resolveDelayedGet = resolve;
      });
    },
    set: async () => {},
    remove: async () => {},
  };

  try {
    globalThis.localStorage = createMemoryStorage();
    // Seed localStorage too so we verify a cleared Preferences.get does not fall through to stale localStorage
    globalThis.localStorage.setItem('railrelay-device-auth', JSON.stringify(staleAuth));

    const api = await loadApiWithMockCapacitor({ isNativePlatform: () => true, preferences: mockPrefs });
    const loadPromise = api.loadStoredDeviceAuth();
    await getStartedPromise;

    // Clear credentials while Preferences.get() is still in flight
    await api.clearStoredDeviceAuth();

    // Now resolve the delayed Preferences.get() with the stale credentials
    resolveDelayedGet({ value: JSON.stringify(staleAuth) });

    const loaded = await loadPromise;
    assert.equal(loaded, null, 'Must return current memoryAuthCache (null), never stale parsed credentials');

    // Subsequent load must also see null (memoryAuthCache was not poisoned)
    mockPrefs.get = async () => ({ value: null });
    assert.equal(await api.loadStoredDeviceAuth(), null);

    // localStorage read safety when authGeneration changes synchronously during getItem()
    const apiLocal = await loadApiWithMockCapacitor({ isNativePlatform: () => false, preferences: mockPrefs });
    let triggerClear = true;
    globalThis.localStorage = {
      getItem: () => {
        if (triggerClear) {
          triggerClear = false;
          // Advance authGeneration mid-read without awaiting
          apiLocal.clearStoredDeviceAuth();
        }
        return JSON.stringify(staleAuth);
      },
      setItem: () => {},
      removeItem: () => {},
    };
    const localLoaded = await apiLocal.loadStoredDeviceAuth();
    assert.equal(localLoaded, null, 'Must not return stale localStorage credentials after generation change');
  } finally {
    globalThis.localStorage = originalStorage;
    delete globalThis.__testCapacitorMock;
  }
});

test('loadStoredDeviceAuth loads and caches credentials normally when authGeneration is unchanged', async () => {
  const originalStorage = globalThis.localStorage;
  const nativeAuth = {
    deviceId: generateDeviceId(),
    deviceSecret: generateDeviceSecret(),
    lastToken: 'valid_native_tok_'.padEnd(36, 'n'),
    pushActive: true,
    updatedAt: Date.now(),
  };
  const webAuth = {
    deviceId: generateDeviceId(),
    deviceSecret: generateDeviceSecret(),
    lastToken: 'valid_web_tok_'.padEnd(36, 'w'),
    pushActive: false,
    updatedAt: Date.now(),
  };

  try {
    // 1. Native Preferences normal load path
    globalThis.localStorage = createMemoryStorage();
    let nativeReads = 0;
    const mockPrefs = {
      get: async () => {
        nativeReads += 1;
        return { value: JSON.stringify(nativeAuth) };
      },
      set: async () => {},
      remove: async () => {},
    };

    const apiNative = await loadApiWithMockCapacitor({ isNativePlatform: () => true, preferences: mockPrefs });
    const loadedNative = await apiNative.loadStoredDeviceAuth();
    assert.deepEqual(loadedNative, nativeAuth);
    assert.equal(nativeReads, 1);

    // Second call hits memoryAuthCache
    assert.deepEqual(await apiNative.loadStoredDeviceAuth(), nativeAuth);
    assert.equal(nativeReads, 1);

    // 2. Web localStorage normal load path
    globalThis.localStorage.setItem('railrelay-device-auth', JSON.stringify(webAuth));
    const apiWeb = await loadApiWithMockCapacitor({ isNativePlatform: () => false, preferences: mockPrefs });
    const loadedWeb = await apiWeb.loadStoredDeviceAuth();
    assert.deepEqual(loadedWeb, webAuth);
  } finally {
    globalThis.localStorage = originalStorage;
    delete globalThis.__testCapacitorMock;
  }
});

test('in-memory and DynamoDB device stores maintain parity on duplicates, token timestamps, invalidation, and empty tokens', async () => {
  const { secretHash, secretSalt } = await hashDeviceSecret(generateDeviceSecret());
  const tok1 = 'parity_token_one_'.padEnd(40, 'a');
  const tok2 = 'parity_token_two_'.padEnd(40, 'b');

  // 1. Duplicate in-memory registerDevice rejects overwrite and preserves original record
  const memStore = createStore();
  const dupId = generateDeviceId();
  await memStore.registerDevice({ deviceId: dupId, platform: 'android', fcmToken: tok1, secretHash, secretSalt });
  await assert.rejects(
    () => memStore.registerDevice({ deviceId: dupId, platform: 'web', fcmToken: tok2, secretHash, secretSalt }),
    err => err.name === 'ConditionalCheckFailedException'
  );
  const original = await memStore.getDevice(dupId, { includeToken: true });
  assert.equal(original.platform, 'android');
  assert.equal(original.fcmToken, tok1);

  // Run shared parity assertions against both in-memory and mock DynamoDB stores
  const modes = [
    { name: 'memory', make: () => ({ store: createStore(), doc: null }) },
    { name: 'dynamodb', make: () => { const doc = createFakeDynamoDoc(); return { store: createStore({ tableName: 'ParityTest', docClient: doc }), doc }; } },
  ];

  for (const { name, make } of modes) {
    const { store, doc } = make();
    const id = generateDeviceId();
    const reg = await store.registerDevice({ deviceId: id, platform: 'android', fcmToken: tok1, secretHash, secretSalt });
    const initialTokenUpdatedAt = reg.tokenUpdatedAt;
    assert.ok(initialTokenUpdatedAt, `${name}: initial tokenUpdatedAt should be set`);
    assert.equal(reg.invalidatedAt, '');

    // Transient invalidation preserves invalidatedAt (still '') and increments failureCount
    const t1 = await store.invalidateDeviceToken(id, 'UNAVAILABLE', { clearToken: false, expectedToken: tok1 });
    assert.equal(t1.failureCount, 1, `${name}: transient increments failureCount`);
    assert.equal(t1.invalidReason, 'UNAVAILABLE');
    assert.equal(t1.invalidatedAt, '', `${name}: transient preserves empty invalidatedAt`);
    assert.equal(t1.hasFcmToken, true);

    // Same-token refresh preserves failureCount and tokenUpdatedAt, while clearing invalidReason & invalidatedAt
    await new Promise(r => setTimeout(r, 10));
    const sameRefresh = await store.updateDeviceToken({ deviceId: id, platform: 'android', fcmToken: tok1, pushEnabled: true });
    assert.equal(sameRefresh.failureCount, 1, `${name}: same-token refresh preserves failureCount`);
    assert.equal(sameRefresh.tokenUpdatedAt, initialTokenUpdatedAt, `${name}: same-token refresh preserves tokenUpdatedAt`);
    assert.equal(sameRefresh.invalidReason, '', `${name}: same-token refresh clears invalidReason`);
    assert.equal(sameRefresh.invalidatedAt, '', `${name}: same-token refresh clears invalidatedAt`);

    // Changed token updates tokenUpdatedAt and resets failureCount to 0
    await new Promise(r => setTimeout(r, 10));
    const changed = await store.updateDeviceToken({ deviceId: id, platform: 'android', fcmToken: tok2, pushEnabled: true });
    assert.equal(changed.failureCount, 0, `${name}: changed token resets failureCount`);
    assert.ok(changed.tokenUpdatedAt > initialTokenUpdatedAt, `${name}: changed token advances tokenUpdatedAt`);

    // Permanent invalidation sets invalidatedAt, clears token, disables push, increments failureCount
    const perm = await store.invalidateDeviceToken(id, 'UNREGISTERED', { clearToken: true, expectedToken: tok2 });
    assert.equal(perm.hasFcmToken, false, `${name}: permanent clears token`);
    assert.equal(perm.pushEnabled, false, `${name}: permanent disables push`);
    assert.equal(perm.failureCount, 1, `${name}: permanent increments failureCount`);
    assert.equal(perm.invalidReason, 'UNREGISTERED');
    assert.ok(perm.invalidatedAt, `${name}: permanent sets invalidatedAt`);
    const permInvalidatedAt = perm.invalidatedAt;

    // Subsequent transient invalidation on empty token preserves previously set invalidatedAt
    await new Promise(r => setTimeout(r, 10));
    const t2 = await store.invalidateDeviceToken(id, 'STILL_BAD', { clearToken: false, expectedToken: '' });
    assert.equal(t2.failureCount, 2, `${name}: second transient increments failureCount`);
    assert.equal(t2.invalidReason, 'STILL_BAD');
    assert.equal(t2.invalidatedAt, permInvalidatedAt, `${name}: transient preserves existing invalidatedAt`);

    // Empty-token pushEnabled: true cannot enable push notifications (both omitted-token and explicit empty-token)
    const retryEnableOmitted = await store.updateDeviceToken({ deviceId: id, platform: 'ios', pushEnabled: true });
    assert.equal(retryEnableOmitted.pushEnabled, false, `${name}: omitted empty-token pushEnabled:true stays false`);
    assert.equal(retryEnableOmitted.platform, 'ios');

    const explicitEmpty = await store.updateDeviceToken({ deviceId: id, platform: 'android', fcmToken: '', pushEnabled: true });
    assert.equal(explicitEmpty.pushEnabled, false, `${name}: explicit empty-token pushEnabled:true stays false`);
    assert.equal(explicitEmpty.hasFcmToken, false);
    assert.equal(explicitEmpty.failureCount, 2, `${name}: explicit empty-token preserves failureCount`);
    assert.equal(explicitEmpty.invalidReason, 'STILL_BAD', `${name}: explicit empty-token preserves invalidReason`);
    assert.equal(explicitEmpty.invalidatedAt, permInvalidatedAt, `${name}: explicit empty-token preserves invalidatedAt`);
    assert.equal(explicitEmpty.tokenUpdatedAt, changed.tokenUpdatedAt, `${name}: explicit empty-token preserves tokenUpdatedAt`);

    // DynamoDB-specific legacy edge cases:
    if (doc) {
      // 1. expectedToken: '' must return null when stored record has no fcmToken attribute
      const legacyId = generateDeviceId();
      doc.items.set(`DEVICE#${legacyId}|META`, {
        PK: `DEVICE#${legacyId}`,
        SK: 'META',
        deviceId: legacyId,
        platform: 'android',
        pushEnabled: false,
        failureCount: 0,
      });
      assert.equal(
        await store.invalidateDeviceToken(legacyId, 'UNREGISTERED', { clearToken: true, expectedToken: '' }),
        null,
        'dynamodb: expectedToken empty string must not match missing fcmToken attribute'
      );

      // 2. Metadata-only update on corrupted record (fcmToken: '', pushEnabled: true) leaves pushEnabled unchanged
      const corruptId = generateDeviceId();
      doc.items.set(`DEVICE#${corruptId}|META`, {
        PK: `DEVICE#${corruptId}`,
        SK: 'META',
        deviceId: corruptId,
        platform: 'android',
        fcmToken: '',
        pushEnabled: true,
        failureCount: 0,
      });
      const corruptAfter = await store.updateDeviceToken({ deviceId: corruptId, platform: 'ios' });
      assert.equal(corruptAfter.platform, 'ios');
      assert.equal(corruptAfter.pushEnabled, true, 'dynamodb: metadata-only update preserves existing pushEnabled');
    }
  }
});
