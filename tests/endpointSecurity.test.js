import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createRateLimiter,
  generateDeviceId,
  generateDeviceSecret,
  normalizeIpForRateLimit,
  resolveClientIp,
} from '../backend/auth.js';
import { createStore } from '../backend/aws.js';
import { createFcmClient } from '../backend/fcm.js';
import { createApp } from '../backend/server.js';

async function startTestServer(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(res => server.close(() => res())),
      });
    });
    server.on('error', reject);
  });
}

function makeFakeRailClient() {
  const calls = [];
  return {
    calls,
    cacheMs: 60000,
    hasApiKey: () => true,
    keyCount: () => 1,
    getQuota: () => ({ remainingMonth: 100 }),
    rail: async (path, options = {}) => {
      calls.push({ path, options });
      if (path === '/journeys/plan') {
        return { success: true, data: { segments: [{ plan: { direct: [], itineraries: [] } }] } };
      }
      if (path.startsWith('/lookup/search/stations')) {
        return { data: [{ code: 'NDLS', name: 'New Delhi', lat: 28.6417, lng: 77.2202 }] };
      }
      if (path.startsWith('/trains/between/')) {
        return { data: { from: { code: 'NDLS' }, to: { code: 'MMCT' }, trains: [] } };
      }
      return { data: { trainNumber: '12919', isLive: true, route: [] } };
    },
    fetchTrainLiveStatus: async params => {
      calls.push({ path: 'fetchTrainLiveStatus', params });
      return { available: true, source: 'ntes', isLive: true, delayMinutes: 0 };
    },
  };
}

async function registerDevice(baseUrl) {
  const r = await fetch(`${baseUrl}/api/devices/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'web' }),
  });
  assert.equal(r.status, 201);
  const body = await r.json();
  return {
    deviceId: body.deviceId,
    deviceSecret: body.deviceSecret,
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': body.deviceId,
      Authorization: `Bearer ${body.deviceSecret}`,
    },
  };
}

test('protected paid and high-amplification endpoints reject missing and invalid device auth before upstream calls', async () => {
  const railClient = makeFakeRailClient();
  const app = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient,
    devicePepper: 'pepper-p02',
    getMonitorSecret: () => 'monitor-secret-p02',
  });
  const srv = await startTestServer(app);

  try {
    const targets = [
      { method: 'POST', path: '/api/assistant', body: { mode: 'briefing', journey: {} } },
      { method: 'POST', path: '/api/stations/coordinates', body: { stations: [{ code: 'NDLS' }] } },
      { method: 'POST', path: '/api/journeys/plan', body: { stops: ['NDLS', 'MMCT'], maxTransfers: 0 } },
      { method: 'GET', path: '/api/stations/nearby?latitude=28.64&longitude=77.22' },
      { method: 'POST', path: '/api/fog/reroute', body: { currentTrain: '12919', destination: 'MMCT' } },
    ];

    for (const t of targets) {
      const missingRes = await fetch(`${srv.baseUrl}${t.path}`, {
        method: t.method,
        headers: t.body ? { 'Content-Type': 'application/json' } : undefined,
        body: t.body ? JSON.stringify(t.body) : undefined,
      });
      assert.equal(missingRes.status, 401, `${t.method} ${t.path} should reject missing auth`);

      const invalidRes = await fetch(`${srv.baseUrl}${t.path}`, {
        method: t.method,
        headers: {
          ...(t.body ? { 'Content-Type': 'application/json' } : {}),
          'X-Device-Id': generateDeviceId(),
          Authorization: `Bearer ${generateDeviceSecret()}`,
        },
        body: t.body ? JSON.stringify(t.body) : undefined,
      });
      assert.equal(invalidRes.status, 401, `${t.method} ${t.path} should reject invalid auth`);
    }

    assert.equal(railClient.calls.length, 0, 'Unauthenticated calls must never reach NTES');

    // Valid authenticated device succeeds on the NTES/assistant routes
    const dev = await registerDevice(srv.baseUrl);
    const assistantRes = await fetch(`${srv.baseUrl}/api/assistant`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({ mode: 'briefing', journey: { source: 'NDLS', destination: 'MMCT', legs: [] } }),
    });
    assert.equal(assistantRes.status, 200);

    const coordsRes = await fetch(`${srv.baseUrl}/api/stations/coordinates`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({ stations: [{ code: 'NDLS' }] }),
    });
    assert.equal(coordsRes.status, 200);

    const planRes = await fetch(`${srv.baseUrl}/api/journeys/plan`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({ stops: ['NDLS', 'MMCT'], maxTransfers: 0 }),
    });
    assert.equal(planRes.status, 200);
    assert.ok(railClient.calls.length >= 2);
  } finally {
    await srv.close();
  }
});

test('Fog Mode requires device authentication and applies IP and device limits with JSON errors', async () => {
  const railClient = makeFakeRailClient();
  const app = createApp({
    store: createStore(), fcm: createFcmClient({ credentials: null }), railClient,
    devicePepper: 'pepper-fog', getMonitorSecret: () => 'monitor-secret-fog',
    rateLimits: { fogIpMax: 4, fogDeviceMax: 1 },
  });
  const srv = await startTestServer(app);
  try {
    const unauth = await fetch(`${srv.baseUrl}/api/fog/reroute`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currentTrain: '12919', destination: 'MMCT' }) });
    assert.equal(unauth.status, 401);
    const device = await registerDevice(srv.baseUrl);
    const request = () => fetch(`${srv.baseUrl}/api/fog/reroute`, { method: 'POST', headers: device.headers, body: JSON.stringify({ currentTrain: '12919', destination: 'MMCT' }) });
    const normal = await request();
    assert.equal(normal.status, 200);
    assert.ok((await normal.json()).triggered === false);
    const limited = await request();
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).code, 'RATE_LIMITED');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally {
    await srv.close();
  }
});

test('Fog Mode upstream failures return a safe JSON error response', async () => {
  const railClient = makeFakeRailClient();
  railClient.rail = async () => { throw Object.assign(new Error('provider unavailable'), { status: 503, code: 'NTES_UNAVAILABLE' }); };
  railClient.fetchTrainLiveStatus = async () => { throw Object.assign(new Error('provider unavailable'), { status: 503, code: 'NTES_UNAVAILABLE' }); };
  const app = createApp({
    store: createStore(), fcm: createFcmClient({ credentials: null }), railClient,
    devicePepper: 'pepper-fog-error', getMonitorSecret: () => 'monitor-secret-fog-error',
  });
  const srv = await startTestServer(app);
  try {
    const device = await registerDevice(srv.baseUrl);
    const response = await fetch(`${srv.baseUrl}/api/fog/reroute`, {
      method: 'POST',
      headers: device.headers,
      body: JSON.stringify({ currentTrain: '12919', destination: 'MMCT' }),
    });
    assert.equal(response.status, 503);
    assert.match(response.headers.get('content-type') || '', /application\/json/);
    assert.deepEqual(await response.json(), {
      error: 'provider unavailable', code: 'NTES_UNAVAILABLE', details: null, traceId: null, source: 'ntes',
    });
  } finally {
    await srv.close();
  }
});

test('rate limits resist rotating device IDs and spoofed forwarding headers', async () => {
  const railClient = makeFakeRailClient();
  const app = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient,
    devicePepper: 'pepper-p02',
    getMonitorSecret: () => 'monitor-secret-p02',
    rateLimits: {
      assistantDeviceMax: 2,
      assistantIpMax: 4,
      coordsIpMax: 2,
      coordsDeviceMax: 2,
      cacheBypassIpMax: 2,
    },
  });
  const srv = await startTestServer(app);

  try {
    const dev1 = await registerDevice(srv.baseUrl);
    const dev2 = await registerDevice(srv.baseUrl);

    // 1. Per-device limit blocks dev1 on 3rd request
    for (let i = 0; i < 2; i += 1) {
      const r = await fetch(`${srv.baseUrl}/api/assistant`, {
        method: 'POST',
        headers: { ...dev1.headers, 'X-Forwarded-For': `198.51.100.${i + 1}` },
        body: JSON.stringify({ mode: 'briefing', journey: {} }),
      });
      assert.equal(r.status, 200);
    }
    const dev1Blocked = await fetch(`${srv.baseUrl}/api/assistant`, {
      method: 'POST',
      headers: { ...dev1.headers, 'X-Forwarded-For': '203.0.113.55' },
      body: JSON.stringify({ mode: 'briefing', journey: {} }),
    });
    assert.equal(dev1Blocked.status, 429);
    assert.ok(dev1Blocked.headers.get('retry-after'));

    // 2. Switching to a brand-new valid device (dev2) AND spoofing X-Forwarded-For
    //    hits the shared IP limit (4 total: 3 from dev1 + 1 from dev2 -> next is 429).
    const dev2First = await fetch(`${srv.baseUrl}/api/assistant`, {
      method: 'POST',
      headers: { ...dev2.headers, 'X-Forwarded-For': '203.0.113.77', 'X-Real-IP': '203.0.113.77' },
      body: JSON.stringify({ mode: 'briefing', journey: {} }),
    });
    assert.equal(dev2First.status, 200);

    const dev2IpBlocked = await fetch(`${srv.baseUrl}/api/assistant`, {
      method: 'POST',
      headers: { ...dev2.headers, 'X-Forwarded-For': '203.0.113.99', 'X-Real-IP': '203.0.113.99' },
      body: JSON.stringify({ mode: 'briefing', journey: {} }),
    });
    assert.equal(dev2IpBlocked.status, 429);

    // 3. Rotating random unauthenticated X-Device-Id hits pre-auth IP limiter before auth/scrypt
    for (let i = 0; i < 2; i += 1) {
      const r = await fetch(`${srv.baseUrl}/api/stations/coordinates`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Id': generateDeviceId(),
          Authorization: `Bearer ${generateDeviceSecret()}`,
          'X-Forwarded-For': `192.0.2.${i + 10}`,
        },
        body: JSON.stringify({ stations: [{ code: 'NDLS' }] }),
      });
      assert.equal(r.status, 401);
    }
    const rotateBlocked = await fetch(`${srv.baseUrl}/api/stations/coordinates`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Id': generateDeviceId(),
        Authorization: `Bearer ${generateDeviceSecret()}`,
        'X-Forwarded-For': '192.0.2.200',
      },
      body: JSON.stringify({ stations: [{ code: 'NDLS' }] }),
    });
    assert.equal(rotateBlocked.status, 429);

    // 4. Cache-bypass flags (`fresh=1`, `authoritative=true`) share IP-keyed limit
    //    while normal cached calls remain unaffected.
    const bypass1 = await fetch(`${srv.baseUrl}/api/status?train=12919&fresh=1`, {
      headers: { 'X-Device-Id': generateDeviceId(), 'X-Forwarded-For': '198.51.100.10' },
    });
    assert.equal(bypass1.status, 200);
    const bypass2 = await fetch(`${srv.baseUrl}/api/trains/12919/live?authoritative=true`, {
      headers: { 'X-Device-Id': generateDeviceId(), 'X-Forwarded-For': '198.51.100.11' },
    });
    assert.equal(bypass2.status, 200);
    const bypass3 = await fetch(`${srv.baseUrl}/api/alternatives?fromCode=NDLS&toCode=MMCT&fresh=1`, {
      headers: { 'X-Device-Id': generateDeviceId(), 'X-Forwarded-For': '198.51.100.12' },
    });
    assert.equal(bypass3.status, 429);

    // Non-bypass cached reads still succeed even after bypass bucket is exhausted
    const cachedStatus = await fetch(`${srv.baseUrl}/api/status?train=12919`);
    assert.equal(cachedStatus.status, 200);
    const cachedLive = await fetch(`${srv.baseUrl}/api/trains/12919/live`);
    assert.equal(cachedLive.status, 200);
  } finally {
    await srv.close();
  }
});

test('shared API IP limit covers public upstream routes and cannot be bypassed by changing paths', async () => {
  const railClient = makeFakeRailClient();
  const app = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient,
    rateLimits: { apiIpMax: 3 },
  });
  const srv = await startTestServer(app);

  try {
    const malformed = await fetch(`${srv.baseUrl}/api/journeys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    assert.equal(malformed.status, 400);
    assert.equal((await fetch(`${srv.baseUrl}/api/stations?q=Delhi`)).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/stations?q=Mumbai`)).status, 200);
    const blocked = await fetch(`${srv.baseUrl}/api/trains/12919/schedule`);
    assert.equal(blocked.status, 429);
    assert.equal(railClient.calls.length, 2, 'rate-limited request must not reach NTES');
  } finally {
    await srv.close();
  }
});

test('alert IP and device hourly limits compose without blocking unrelated API routes', async () => {
  const store = createStore();
  const app = createApp({
    store,
    fcm: createFcmClient({ credentials: null }),
    railClient: makeFakeRailClient(),
    rateLimits: { alertIpMax: 3, alertNotifyMax: 1 },
  });
  const srv = await startTestServer(app);

  try {
    const device = await registerDevice(srv.baseUrl);
    const secondDevice = await registerDevice(srv.baseUrl);
    await store.saveJourney({
      id: 'alert-rate-limit-journey',
      source: 'NDLS',
      destination: 'MMCT',
      legs: [{ train: '12919' }],
      ownerDeviceId: device.deviceId,
    });
    await store.saveJourney({
      id: 'alert-rate-limit-journey-2',
      source: 'NDLS',
      destination: 'MMCT',
      legs: [{ train: '12919' }],
      ownerDeviceId: secondDevice.deviceId,
    });
    const sendAlert = (owner, journeyId) => fetch(`${srv.baseUrl}/api/alerts`, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify({ journeyId, status: 'delayed' }),
    });

    assert.equal((await sendAlert(device, 'alert-rate-limit-journey')).status, 201);
    assert.equal((await sendAlert(device, 'alert-rate-limit-journey')).status, 429, 'device limit should still apply');
    assert.equal((await sendAlert(secondDevice, 'alert-rate-limit-journey-2')).status, 201, 'another device can use remaining IP allowance');
    assert.equal((await sendAlert(secondDevice, 'alert-rate-limit-journey-2')).status, 429, 'aggregate IP limit applies after its allowance is consumed');
    assert.equal((await fetch(`${srv.baseUrl}/api/health`)).status, 200, 'alert-only limit must not block a different endpoint');
  } finally {
    await srv.close();
  }
});

test('alert IP limit defaults to 120 per hour while each device remains limited to 12', async () => {
  const previousAlertIpMax = process.env.RL_ALERT_IP_MAX;
  delete process.env.RL_ALERT_IP_MAX;

  const store = createStore();
  const app = createApp({
    store,
    fcm: createFcmClient({ credentials: null }),
    railClient: makeFakeRailClient(),
    rateLimits: { apiIpMax: 1000 },
  });
  const srv = await startTestServer(app);

  try {
    const devices = [];
    for (let index = 0; index < 11; index += 1) {
      const device = await registerDevice(srv.baseUrl);
      const journeyId = `default-alert-rate-limit-${index}`;
      await store.saveJourney({
        id: journeyId,
        source: 'NDLS',
        destination: 'MMCT',
        legs: [{ train: '12919' }],
        ownerDeviceId: device.deviceId,
      });
      devices.push({ device, journeyId });
    }

    const sendAlert = ({ device, journeyId }) => fetch(`${srv.baseUrl}/api/alerts`, {
      method: 'POST',
      headers: device.headers,
      body: JSON.stringify({ journeyId, status: 'delayed' }),
    });

    for (const entry of devices.slice(0, 10)) {
      for (let count = 0; count < 12; count += 1) {
        assert.equal((await sendAlert(entry)).status, 201);
      }
    }
    assert.equal((await sendAlert(devices[10])).status, 429, 'the 121st IP request should be limited');
    assert.equal((await fetch(`${srv.baseUrl}/api/health`)).status, 200);
  } finally {
    await srv.close();
    if (previousAlertIpMax === undefined) delete process.env.RL_ALERT_IP_MAX;
    else process.env.RL_ALERT_IP_MAX = previousAlertIpMax;
  }
});

test('resolveClientIp trusts API Gateway sourceIp over spoofed headers and monitor auth stays enforced', async () => {
  assert.equal(
    resolveClientIp({
      apiGateway: { event: { requestContext: { http: { sourceIp: '203.0.113.5' } } } },
      ip: '198.51.100.99',
      headers: { 'x-forwarded-for': '10.0.0.1' },
    }),
    '203.0.113.5'
  );
  assert.equal(
    resolveClientIp({
      apiGateway: { event: { requestContext: { identity: { sourceIp: '203.0.113.9' } } } },
      ip: '198.51.100.99',
    }),
    '203.0.113.9'
  );
  assert.equal(resolveClientIp({ ip: '127.0.0.1' }), '127.0.0.1');

  // Monitor auth fails closed (503) when unconfigured
  const unsetApp = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient: makeFakeRailClient(),
    getMonitorSecret: () => '',
  });
  const unsetSrv = await startTestServer(unsetApp);
  try {
    const res = await fetch(`${unsetSrv.baseUrl}/api/monitor/run`, { method: 'POST' });
    assert.equal(res.status, 503);
  } finally {
    await unsetSrv.close();
  }

  // Monitor auth rejects invalid secret (401) and accepts valid secret (200)
  const monApp = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient: makeFakeRailClient(),
    getMonitorSecret: () => 'valid-monitor-secret-p02',
  });
  const monSrv = await startTestServer(monApp);
  try {
    assert.equal((await fetch(`${monSrv.baseUrl}/api/monitor/run`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${monSrv.baseUrl}/api/monitor/run`, { method: 'POST', headers: { 'X-Monitor-Secret': 'wrong' } })).status, 401);
    assert.equal((await fetch(`${monSrv.baseUrl}/api/monitor/run`, { method: 'POST', headers: { 'X-Monitor-Secret': 'valid-monitor-secret-p02' } })).status, 200);
  } finally {
    await monSrv.close();
  }
});

test('createRateLimiter falls back to in-memory limiting when store errors instead of failing open', async () => {
  const failingStore = {
    async consumeRateLimit() {
      throw new Error('DynamoDB throttling');
    },
  };
  const limiter = createRateLimiter({ store: failingStore, windowMs: 60000, maxRequests: 2, keyPrefix: 'fallback-test' });
  const runOnce = () => new Promise(resolve => {
    const headers = {};
    let statusCode = 200;
    const res = {
      setHeader: (k, v) => { headers[k] = v; },
      status: code => {
        statusCode = code;
        return { json: body => resolve({ status: statusCode, headers, body, nextCalled: false }) };
      },
    };
    limiter({ ip: '198.51.100.42' }, res, () => resolve({ status: 200, headers, nextCalled: true }));
  });

  const r1 = await runOnce();
  const r2 = await runOnce();
  const r3 = await runOnce();
  assert.equal(r1.nextCalled, true);
  assert.equal(r2.nextCalled, true);
  assert.equal(r3.nextCalled, false);
  assert.equal(r3.status, 429);
  assert.equal(r3.headers['X-RateLimit-Limit'], '2');
  assert.equal(r3.headers['X-RateLimit-Remaining'], '0');
  assert.ok(r3.headers['Retry-After']);
});

test('createRateLimiter preserves active buckets at capacity, purges expired entries, and stays bounded during store failures', async () => {
  const failingStore = {
    async consumeRateLimit() {
      throw new Error('Store unavailable');
    },
  };
  const maxBuckets = 5;
  const limiter = createRateLimiter({
    store: failingStore,
    windowMs: 60000,
    maxRequests: 2,
    maxBuckets,
    keyPrefix: 'cap-test',
  });

  const invoke = ip => new Promise(resolve => {
    const headers = {};
    const res = {
      setHeader: (k, v) => { headers[k] = v; },
      status: code => ({ json: body => resolve({ status: code, headers, body, nextCalled: false }) }),
    };
    limiter({ ip }, res, () => resolve({ status: 200, headers, nextCalled: true }));
  });

  for (let i = 1; i <= 25; i += 1) {
    const r = await invoke(`198.51.100.${i}`);
    if (i <= maxBuckets) assert.equal(r.nextCalled, true);
    else {
      assert.equal(r.nextCalled, false);
      assert.equal(r.status, 503);
    }
    assert.ok(
      limiter._getLocalBucketCount() <= maxBuckets,
      `localBuckets exceeded cap ${maxBuckets}: got ${limiter._getLocalBucketCount()}`
    );
  }
  assert.equal(limiter._getLocalBucketCount(), maxBuckets);

  // A saturated fallback rejects untracked identities without evicting tracked quotas.
  assert.equal((await invoke('198.51.100.25')).status, 503);
  assert.equal((await invoke('198.51.100.1')).nextCalled, true);
  assert.equal((await invoke('198.51.100.1')).status, 429);

  // Expired entries are pruned so fresh identities can use the freed capacity.
  const shortLimiter = createRateLimiter({
    windowMs: 250,
    maxRequests: 1,
    maxBuckets: 2,
    keyPrefix: 'expiry-test',
  });
  const invokeShort = ip => new Promise(resolve => {
    const res = {
      setHeader: () => {},
      status: code => ({ json: body => resolve({ status: code, body, nextCalled: false }) }),
    };
    shortLimiter({ ip }, res, () => resolve({ status: 200, nextCalled: true }));
  });
  await invokeShort('192.0.2.1');
  await new Promise(r => setTimeout(r, 300)); // 192.0.2.1 is now expired
  await invokeShort('192.0.2.2'); // fresh (bucket 2 of 2)
  await invokeShort('192.0.2.3'); // triggers cap cleanup: must purge expired .1, NOT fresh .2
  assert.equal(shortLimiter._getLocalBucketCount(), 2);
  // Prove fresh 192.0.2.2 was preserved (still throttled at 429)
  assert.equal((await invokeShort('192.0.2.2')).status, 429);
});

test('in-memory store caps high-cardinality rate-limit buckets instead of growing without bound', async () => {
  const store = createStore();
  for (let i = 0; i < 2000; i += 1) {
    const result = await store.consumeRateLimit(`memory-cap:${i}`, { windowMs: 60000, maxRequests: 1 });
    assert.equal(result.allowed, true);
  }

  await assert.rejects(
    store.consumeRateLimit('memory-cap:overflow', { windowMs: 60000, maxRequests: 1 }),
    /at capacity/i
  );
  const tracked = await store.consumeRateLimit('memory-cap:0', { windowMs: 60000, maxRequests: 1 });
  assert.equal(tracked.allowed, false);
});

test('normalizeIpForRateLimit collapses IPv6 /64, maps IPv4-mapped IPv6, preserves IPv4, and handles malformed values', async () => {
  // IPv4 preserved
  assert.equal(normalizeIpForRateLimit('203.0.113.10'), '203.0.113.10');

  // Same IPv6 /64 collapses to the exact same network prefix
  const v6a = normalizeIpForRateLimit('2001:db8:abcd:0001::1');
  const v6b = normalizeIpForRateLimit('2001:0db8:abcd:1::ffff');
  const v6c = normalizeIpForRateLimit('[2001:db8:abcd:1:dead:beef:1234:5678%eth0]');
  assert.equal(v6a, '2001:0db8:abcd:0001::/64');
  assert.equal(v6b, v6a);
  assert.equal(v6c, v6a);

  // Different /64 gets a different bucket
  assert.equal(normalizeIpForRateLimit('2001:db8:abcd:0002::1'), '2001:0db8:abcd:0002::/64');

  // IPv4-mapped IPv6 (dotted & hex forms) maps to plain IPv4
  assert.equal(normalizeIpForRateLimit('::ffff:203.0.113.10'), '203.0.113.10');
  assert.equal(normalizeIpForRateLimit('::FFFF:203.0.113.10'), '203.0.113.10');
  assert.equal(normalizeIpForRateLimit('0:0:0:0:0:ffff:cb00:710a'), '203.0.113.10');

  // Malformed / missing values safely map to 'unknown'
  for (const bad of [undefined, null, '', '   ', 'not-an-ip', '999.999.999.999', '2001:db8:::1']) {
    assert.equal(normalizeIpForRateLimit(bad), 'unknown', `Expected unknown for ${String(bad)}`);
  }

  // Actual client IP from resolveClientIp remains unmodified
  const rawReq = { apiGateway: { event: { requestContext: { http: { sourceIp: '2001:db8:abcd:1::42' } } } } };
  assert.equal(resolveClientIp(rawReq), '2001:db8:abcd:1::42');

  // Multiple IPv6 addresses inside the same /64 share one rate-limit bucket
  const limiter = createRateLimiter({ windowMs: 60000, maxRequests: 2, keyPrefix: 'v6-test' });
  const hit = ip => new Promise(resolve => {
    const res = {
      setHeader: () => {},
      status: code => ({ json: () => resolve(code) }),
    };
    limiter({ ip }, res, () => resolve(200));
  });
  assert.equal(await hit('2001:db8:abcd:1::1'), 200);
  assert.equal(await hit('2001:db8:abcd:1::2'), 200);
  assert.equal(await hit('2001:db8:abcd:1::3'), 429);
  assert.equal(await hit('2001:db8:abcd:2::1'), 200);
});

test('nearby, journey plan, and coordinates enforce authenticated success and IP/device rate limits', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : String(input?.url || input);
    if (urlStr.startsWith('https://nominatim.openstreetmap.org/')) {
      return new Response(
        JSON.stringify([
          {
            name: 'New Delhi Railway Station',
            category: 'railway',
            type: 'station',
            lat: '28.6417',
            lon: '77.2202',
            address: { city: 'New Delhi' },
            extratags: { 'IR:stn_code': 'NDLS' },
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return origFetch(input, init);
  };

  const app = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient: makeFakeRailClient(),
    devicePepper: 'pepper-p021',
    getMonitorSecret: () => 'monitor-secret-p021',
    rateLimits: {
      nearbyDeviceMax: 2,
      nearbyIpMax: 3,
      planDeviceMax: 2,
      planIpMax: 3,
      coordsDeviceMax: 2,
      coordsIpMax: 4,
    },
  });
  const srv = await startTestServer(app);

  try {
    const dev1 = await registerDevice(srv.baseUrl);
    const dev2 = await registerDevice(srv.baseUrl);

    // 1. /api/stations/nearby: authenticated 200 + device limit + shared IP limit
    const n1 = await fetch(`${srv.baseUrl}/api/stations/nearby?latitude=28.64&longitude=77.22`, { headers: dev1.headers });
    assert.equal(n1.status, 200);
    const n1Body = await n1.json();
    assert.equal(n1Body.available, true);
    assert.equal(n1Body.stations[0].code, 'NDLS');

    assert.equal((await fetch(`${srv.baseUrl}/api/stations/nearby?latitude=28.64&longitude=77.22`, { headers: dev1.headers })).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/stations/nearby?latitude=28.64&longitude=77.22`, { headers: dev1.headers })).status, 429);
    // dev1's 3rd attempt already consumed IP slot #3, so dev2 is blocked by IP limit
    assert.equal((await fetch(`${srv.baseUrl}/api/stations/nearby?latitude=28.64&longitude=77.22`, { headers: dev2.headers })).status, 429);

    // 2. /api/journeys/plan: authenticated 200 + device limit + shared IP limit
    const planReq = headers => fetch(`${srv.baseUrl}/api/journeys/plan`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ stops: ['NDLS', 'MMCT'], maxTransfers: 0 }),
    });
    assert.equal((await planReq(dev1.headers)).status, 200);
    assert.equal((await planReq(dev1.headers)).status, 200);
    assert.equal((await planReq(dev1.headers)).status, 429);
    assert.equal((await planReq(dev2.headers)).status, 429);

    // 3. /api/stations/coordinates: authenticated per-device limit while second device still succeeds within IP cap
    const coordsReq = headers => fetch(`${srv.baseUrl}/api/stations/coordinates`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ stations: [{ code: 'NDLS' }] }),
    });
    assert.equal((await coordsReq(dev1.headers)).status, 200);
    assert.equal((await coordsReq(dev1.headers)).status, 200);
    assert.equal((await coordsReq(dev1.headers)).status, 429);
    assert.equal((await coordsReq(dev2.headers)).status, 200);
    assert.equal((await coordsReq(dev2.headers)).status, 429);
  } finally {
    globalThis.fetch = origFetch;
    await srv.close();
  }
});

test('TRUST_PROXY_HOPS controls X-Forwarded-For trust and RL_* env vars configure limits with safe fallback', async () => {
  // 1. trustProxyHops: 0 ignores X-Forwarded-For; trustProxyHops: 1 honors single hop
  const untrustedApp = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient: makeFakeRailClient(),
    trustProxyHops: 0,
    rateLimits: { cacheBypassIpMax: 1 },
  });
  const untrustedSrv = await startTestServer(untrustedApp);
  try {
    assert.equal((await fetch(`${untrustedSrv.baseUrl}/api/status?train=12919&fresh=1`, { headers: { 'X-Forwarded-For': '198.51.100.1' } })).status, 200);
    assert.equal((await fetch(`${untrustedSrv.baseUrl}/api/status?train=12919&fresh=1`, { headers: { 'X-Forwarded-For': '198.51.100.2' } })).status, 429);
  } finally {
    await untrustedSrv.close();
  }

  const trustedApp = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient: makeFakeRailClient(),
    trustProxyHops: 1,
    rateLimits: { cacheBypassIpMax: 1 },
  });
  const trustedSrv = await startTestServer(trustedApp);
  try {
    assert.equal((await fetch(`${trustedSrv.baseUrl}/api/status?train=12919&fresh=1`, { headers: { 'X-Forwarded-For': '198.51.100.1' } })).status, 200);
    // Different single-hop client IP gets its own bucket
    assert.equal((await fetch(`${trustedSrv.baseUrl}/api/status?train=12919&fresh=1`, { headers: { 'X-Forwarded-For': '198.51.100.2' } })).status, 200);
    // Same client IP is throttled
    assert.equal((await fetch(`${trustedSrv.baseUrl}/api/status?train=12919&fresh=1`, { headers: { 'X-Forwarded-For': '198.51.100.2' } })).status, 429);
  } finally {
    await trustedSrv.close();
  }

  // 2. RL_* env parsing applies valid positive integers and falls back on invalid values
  const prevEnv = {
    RL_ASSISTANT_DEVICE_MAX: process.env.RL_ASSISTANT_DEVICE_MAX,
    RL_ASSISTANT_IP_MAX: process.env.RL_ASSISTANT_IP_MAX,
  };
  process.env.RL_ASSISTANT_DEVICE_MAX = '1';
  process.env.RL_ASSISTANT_IP_MAX = '0'; // invalid -> falls back to default 20
  const envApp = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient: makeFakeRailClient(),
  });
  const envSrv = await startTestServer(envApp);
  try {
    const dev = await registerDevice(envSrv.baseUrl);
    const r1 = await fetch(`${envSrv.baseUrl}/api/assistant`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({ mode: 'briefing', journey: {} }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-ratelimit-limit'), '1');

    const r2 = await fetch(`${envSrv.baseUrl}/api/assistant`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({ mode: 'briefing', journey: {} }),
    });
    assert.equal(r2.status, 429);
  } finally {
    await envSrv.close();
    if (prevEnv.RL_ASSISTANT_DEVICE_MAX === undefined) delete process.env.RL_ASSISTANT_DEVICE_MAX;
    else process.env.RL_ASSISTANT_DEVICE_MAX = prevEnv.RL_ASSISTANT_DEVICE_MAX;
    if (prevEnv.RL_ASSISTANT_IP_MAX === undefined) delete process.env.RL_ASSISTANT_IP_MAX;
    else process.env.RL_ASSISTANT_IP_MAX = prevEnv.RL_ASSISTANT_IP_MAX;
  }
});

async function rawGetJson(baseUrl, path) {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: url.port, method: 'GET', path },
      res => {
        let data = '';
        res.on('data', chunk => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, body: data });
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('all five station-code route groups reject traversal and malformed inputs with 400 and zero upstream calls', async () => {
  const railClient = makeFakeRailClient();
  const app = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient,
    devicePepper: 'pepper-p03',
    getMonitorSecret: () => 'monitor-secret-p03',
    rateLimits: {
      planIpMax: 50,
      planDeviceMax: 50,
      apiIpMax: 1000,
    },
  });
  const srv = await startTestServer(app);

  try {
    const dev = await registerDevice(srv.baseUrl);
    const badCodes = ['..', '.', '%2e%2e', '%252e%252e', 'a/b', 'a\\b', 'ND LS', 'ABCDEFGHIJK', '..%5c', '.%2e'];

    for (const bad of badCodes) {
      const pathVariants = [...new Set([
        encodeURIComponent(bad),
        ...(bad.includes('%') ? [bad] : []),
      ])];

      for (const enc of pathVariants) {
        // 1. GET /api/stations/:code/live (use raw HTTP so dot-segments reach Express unnormalized)
        const liveRes = await rawGetJson(srv.baseUrl, `/api/stations/${enc}/live`);
        assert.equal(liveRes.status, 400, `/api/stations/${enc}/live should return 400`);
        assert.equal(liveRes.body.code, 'VALIDATION_ERROR');

        // 2. GET /api/stations/:code/trains
        const trainsRes = await rawGetJson(srv.baseUrl, `/api/stations/${enc}/trains`);
        assert.equal(trainsRes.status, 400, `/api/stations/${enc}/trains should return 400`);
        assert.equal(trainsRes.body.code, 'VALIDATION_ERROR');

        // 3. GET /api/trains/between/:from/:to (both positions)
        const betweenFrom = await rawGetJson(srv.baseUrl, `/api/trains/between/${enc}/NDLS`);
        assert.equal(betweenFrom.status, 400, `/api/trains/between/${enc}/NDLS should return 400`);
        const betweenTo = await rawGetJson(srv.baseUrl, `/api/trains/between/NDLS/${enc}`);
        assert.equal(betweenTo.status, 400, `/api/trains/between/NDLS/${enc} should return 400`);

        // 4. GET /api/alternatives explicit query params
        const altFrom = await rawGetJson(srv.baseUrl, `/api/alternatives?fromCode=${enc}&toCode=MMCT`);
        assert.equal(altFrom.status, 400, `/api/alternatives fromCode=${enc} should return 400`);
        const altTo = await rawGetJson(srv.baseUrl, `/api/alternatives?fromCode=NDLS&toCode=${enc}`);
        assert.equal(altTo.status, 400, `/api/alternatives toCode=${enc} should return 400`);
      }

      // 5. POST /api/journeys/plan stops array
      const planBad = await fetch(`${srv.baseUrl}/api/journeys/plan`, {
        method: 'POST',
        headers: dev.headers,
        body: JSON.stringify({ stops: [bad, 'MMCT'], maxTransfers: 1 }),
      });
      assert.equal(planBad.status, 400, `/api/journeys/plan stops[0]=${bad} should return 400`);
      const planBadDest = await fetch(`${srv.baseUrl}/api/journeys/plan`, {
        method: 'POST',
        headers: dev.headers,
        body: JSON.stringify({ stops: ['NDLS', bad], maxTransfers: 1 }),
      });
      assert.equal(planBadDest.status, 400, `/api/journeys/plan stops[1]=${bad} should return 400`);
    }

    assert.equal(railClient.calls.length, 0, 'Malformed station codes must trigger zero upstream calls');

    // Non-array stops on POST /api/journeys/plan must return 400 VALIDATION_ERROR
    for (const badStops of ['../evil', null, 123, { 0: 'NDLS' }]) {
      const res = await fetch(`${srv.baseUrl}/api/journeys/plan`, {
        method: 'POST',
        headers: dev.headers,
        body: JSON.stringify({ stops: badStops, maxTransfers: 1 }),
      });
      assert.equal(res.status, 400, `/api/journeys/plan stops=${JSON.stringify(badStops)} should return 400`);
      assert.equal((await res.json()).code, 'VALIDATION_ERROR');
    }

    // Train identifiers containing control whitespace (%0A, %0D, %09) must be rejected before rail()
    for (const badTrainEnc of ['12%0A34', '12%0D34', '12%0934', '12919%0A']) {
      const res = await rawGetJson(srv.baseUrl, `/api/trains/${badTrainEnc}/live`);
      assert.equal(res.status, 400, `/api/trains/${badTrainEnc}/live should return 400`);
      assert.equal(res.body.code, 'VALIDATION_ERROR');
    }

    // Overlong/invalid codes in POST /api/stations/coordinates must not truncate into valid codes
    const coordsBadRes = await fetch(`${srv.baseUrl}/api/stations/coordinates`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({
        stations: [
          { code: 'ABCDEFGHIJK' },
          { code: '12345678901' },
          { code: '..' },
          { code: 'NDLS\n' },
          { code: 12345, stationCode: 'MMCT' },
        ],
      }),
    });
    assert.equal(coordsBadRes.status, 200);
    const coordsBadBody = await coordsBadRes.json();
    assert.deepEqual(coordsBadBody.unresolved, []);
    assert.equal(railClient.calls.length, 0, 'Rejected non-array stops, control train IDs, and invalid coords must trigger zero upstream calls');

    // Upstream fallback returning a traversal or non-string station code in resolveStationCode must fail closed
    const poisonRail = {
      ...makeFakeRailClient(),
      rail: async path => {
        if (path.startsWith('/lookup/search/stations')) {
          return { data: [{ code: '..', name: 'Poison Station' }] };
        }
        throw new Error(`Unsafe upstream path must not be called: ${path}`);
      },
    };
    const nonStringRail = {
      ...makeFakeRailClient(),
      rail: async path => {
        if (path.startsWith('/lookup/search/stations')) {
          return { data: [null, { code: 12345, name: 67890 }] };
        }
        throw new Error(`Unsafe upstream path must not be called: ${path}`);
      },
    };
    const poisonApp = createApp({
      store: createStore(),
      fcm: createFcmClient({ credentials: null }),
      railClient: poisonRail,
    });
    const poisonSrv = await startTestServer(poisonApp);
    const nonStringApp = createApp({
      store: createStore(),
      fcm: createFcmClient({ credentials: null }),
      railClient: nonStringRail,
    });
    const nonStringSrv = await startTestServer(nonStringApp);
    try {
      const altPoison = await fetch(`${poisonSrv.baseUrl}/api/alternatives?from=Poison+Station&to=New+Delhi`);
      assert.equal(altPoison.status, 200);
      const altPoisonBody = await altPoison.json();
      assert.equal(altPoisonBody.available, false);
      assert.equal(altPoisonBody.source, 'unmatched');

      const altNonString = await fetch(`${nonStringSrv.baseUrl}/api/alternatives?from=NumericCodeStation&to=New+Delhi`);
      assert.equal(altNonString.status, 200);
      const altNonStringBody = await altNonString.json();
      assert.equal(altNonStringBody.available, false);
      assert.equal(altNonStringBody.source, 'unmatched');
    } finally {
      await poisonSrv.close();
      await nonStringSrv.close();
    }

    // Valid existing codes (including lowercase and stationCode fallback) continue to work
    assert.equal((await fetch(`${srv.baseUrl}/api/stations/ndls/live`)).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/stations/DDJ/trains`)).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/trains/between/PDX/BT`)).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/alternatives?fromCode=sdah&toCode=mmct`)).status, 200);
    const validPlan = await fetch(`${srv.baseUrl}/api/journeys/plan`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({ stops: ['ndls', 'mmct'], maxTransfers: 1 }),
    });
    assert.equal(validPlan.status, 200);
    const omittedStopsPlan = await fetch(`${srv.baseUrl}/api/journeys/plan`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({ maxTransfers: 1 }),
    });
    assert.equal(omittedStopsPlan.status, 400);
    assert.equal((await omittedStopsPlan.json()).code, 'VALIDATION_ERROR');
    const validCoords = await fetch(`${srv.baseUrl}/api/stations/coordinates`, {
      method: 'POST',
      headers: dev.headers,
      body: JSON.stringify({ stations: [{ code: '', stationCode: 'ndls' }, { code: 'A1B2C3D4E5' }] }),
    });
    assert.equal(validCoords.status, 200);

    // Assert normalized uppercase codes reached upstream
    const calledPaths = railClient.calls.map(c => c.path);
    assert.ok(calledPaths.includes('/stations/NDLS/live'));
    assert.ok(calledPaths.includes('/stations/DDJ/trains'));
    assert.ok(calledPaths.includes('/trains/between/PDX/BT'));
    assert.ok(calledPaths.includes('/trains/between/SDAH/MMCT'));
    const planCall = railClient.calls.find(c => c.path === '/journeys/plan' && Array.isArray(c.options?.body?.stops));
    assert.deepEqual(planCall?.options?.body?.stops, ['NDLS', 'MMCT']);
    const coordQueries = railClient.calls.filter(c => c.path === '/lookup/search/stations').map(c => c.options?.query?.q);
    assert.ok(coordQueries.includes('NDLS'));
    assert.ok(coordQueries.includes('A1B2C3D4E5'));
    assert.ok(!coordQueries.includes('ABCDEFGHIJ'));
  } finally {
    await srv.close();
  }
});

test('journey planning validates limits, fields and calendar dates before upstream calls', async () => {
  const railClient = makeFakeRailClient();
  const app = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient,
    devicePepper: 'planner-boundary-pepper',
    rateLimits: { planIpMax: 100, planDeviceMax: 100 },
  });
  const srv = await startTestServer(app);
  try {
    const device = await registerDevice(srv.baseUrl);
    const plan = (body, headers = device.headers) => fetch(`${srv.baseUrl}/api/journeys/plan`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    const validBase = { stops: ['NDLS', 'MMCT'], maxTransfers: 0 };
    assert.equal((await plan(validBase, { 'Content-Type': 'application/json' })).status, 401, 'missing authentication is rejected');
    assert.equal((await plan(validBase, { 'Content-Type': 'application/json', 'X-Device-Id': generateDeviceId(), Authorization: `Bearer ${generateDeviceSecret()}` })).status, 401, 'invalid authentication is rejected');
    assert.equal(railClient.calls.length, 0, 'authentication failures do not call upstream');

    for (const maxTransfers of [0, 2]) {
      const response = await plan({ ...validBase, maxTransfers });
      assert.equal(response.status, 200, `maxTransfers ${maxTransfers} is allowed`);
    }
    const maxStops = await plan({ stops: ['NDLS', 'GWL', 'BPL', 'JHS', 'AGC', 'MMCT'], maxTransfers: 0 });
    assert.equal(maxStops.status, 200, 'six stations is the maximum allowed stop count');

    const upstreamCount = railClient.calls.length;
    const invalidBodies = [
      {},
      { stops: ['NDLS'], maxTransfers: 0 },
      { stops: ['NDLS', 'GWL', 'BPL', 'JHS', 'AGC', 'MMCT', 'BCT'], maxTransfers: 0 },
      { stops: ['NDLS', 'MMCT'], maxTransfers: -1 },
      { stops: ['NDLS', 'MMCT'], maxTransfers: 3 },
      { stops: ['NDLS', 'MMCT'], maxTransfers: 1.5 },
      { stops: ['NDLS', 'MMCT'], maxTransfers: '2' },
      { stops: ['NDLS', 'MMCT'], maxTransfers: 1, minTransfers: 2 },
      { stops: ['NDLS', 'MMCT'], unknownOption: true },
      { stops: ['NDLS', 'MMCT'], date: '20-12-2026' },
      { stops: ['NDLS', 'MMCT'], date: '2026-02-30' },
      { stops: ['NDLS', 'MMCT'], date: '2026-13-01' },
    ];
    for (const body of invalidBodies) {
      const response = await plan(body);
      assert.equal(response.status, 400, `invalid body rejected: ${JSON.stringify(body)}`);
      assert.equal((await response.json()).code, 'VALIDATION_ERROR');
    }
    assert.equal(railClient.calls.length, upstreamCount, 'invalid requests do not call upstream providers');

    for (const date of ['0001-01-01', '9999-12-31']) {
      const response = await plan({ ...validBase, date });
      assert.equal(response.status, 200, `valid calendar boundary ${date} is accepted`);
    }
  } finally {
    await srv.close();
  }
});

function rawRequest(baseUrl, method, path, body = undefined, headers = {}) {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: url.port, method, path, headers },
      res => {
        let data = '';
        res.on('data', chunk => {
          data += chunk;
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            contentType: String(res.headers['content-type'] || ''),
            rawBody: data,
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('centralized Express error handler returns safe JSON for malformed URLs, invalid JSON, and oversized payloads', async () => {
  const railClient = makeFakeRailClient();
  const app = createApp({
    store: createStore(),
    fcm: createFcmClient({ credentials: null }),
    railClient,
    devicePepper: 'pepper-json-errors',
    getMonitorSecret: () => 'monitor-secret-json-errors',
  });
  const srv = await startTestServer(app);

  try {
    const assertSafeJsonError = (res, expectedStatus, expectedCode, expectedError) => {
      assert.equal(res.status, expectedStatus);
      assert.match(res.contentType, /^application\/json\b/i);
      const parsed = JSON.parse(res.rawBody);
      assert.equal(parsed.code, expectedCode);
      assert.equal(parsed.error, expectedError);
      assert.doesNotMatch(
        res.rawBody,
        /<!DOCTYPE|<html|<pre>|URIError|SyntaxError|PayloadTooLargeError|raw-body|body-parser|node_modules|stack|\/home\//i,
        `Response must not leak internals: ${res.rawBody}`
      );
    };

    // 1. Malformed percent-encoded URLs
    assertSafeJsonError(
      await rawRequest(srv.baseUrl, 'GET', '/api/stations/%ZZ/live'),
      400,
      'INVALID_URL',
      'Malformed URL or percent-encoding.'
    );
    assertSafeJsonError(
      await rawRequest(srv.baseUrl, 'GET', '/api/stations/%c0%ae%c0%ae/live'),
      400,
      'INVALID_URL',
      'Malformed URL or percent-encoding.'
    );

    // 2. Malformed JSON request body
    const badJsonRes = await rawRequest(
      srv.baseUrl,
      'POST',
      '/api/devices/register',
      '{bad-json-secret-marker',
      { 'content-type': 'application/json' }
    );
    assertSafeJsonError(badJsonRes, 400, 'INVALID_JSON', 'Invalid JSON request body.');
    assert.ok(!badJsonRes.rawBody.includes('bad-json-secret-marker'));

    // 3. Oversized JSON payload (>64kb limit)
    assertSafeJsonError(
      await rawRequest(
        srv.baseUrl,
        'POST',
        '/api/devices/register',
        JSON.stringify({ platform: 'web', pad: 'x'.repeat(70000) }),
        { 'content-type': 'application/json' }
      ),
      413,
      'PAYLOAD_TOO_LARGE',
      'Request payload is too large.'
    );

    // 4. Generic 4xx parser error (unsupported content-encoding)
    assertSafeJsonError(
      await rawRequest(
        srv.baseUrl,
        'POST',
        '/api/devices/register',
        '{}',
        { 'content-type': 'application/json', 'content-encoding': 'bogus' }
      ),
      415,
      'BAD_REQUEST',
      'Invalid request.'
    );

    assert.equal(railClient.calls.length, 0, 'Error-handler rejections must trigger zero upstream calls');

    // 5. Valid existing API requests continue to work normally
    const health = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const reg = await fetch(`${srv.baseUrl}/api/devices/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'web' }),
    });
    assert.equal(reg.status, 201);
    const regBody = await reg.json();
    assert.ok(regBody.deviceId && regBody.deviceSecret);

    const live = await fetch(`${srv.baseUrl}/api/stations/NDLS/live`);
    assert.equal(live.status, 200);
    assert.equal(railClient.calls.length, 1);
  } finally {
    await srv.close();
  }
});

test('route error wrapper hides unexpected internal exception details, logs server-side, and preserves safe API errors', async t => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => { logged.push(args); });

  let nextBehavior = () => {};
  const railClient = makeFakeRailClient();
  railClient.rail = () => nextBehavior();

  const baseStore = createStore();
  let listJourneysError = null;
  const store = {
    ...baseStore,
    listDeviceJourneys: async deviceId => {
      if (listJourneysError) throw listJourneysError;
      return baseStore.listDeviceJourneys(deviceId);
    },
  };

  const app = createApp({
    store,
    fcm: createFcmClient({ credentials: null }),
    railClient,
    devicePepper: 'pepper-safe-errors',
    getMonitorSecret: () => 'monitor-secret-safe-errors',
  });
  const srv = await startTestServer(app);

  try {
    const assertNoLeak = (rawBody, secrets) => {
      for (const secret of secrets) {
        assert.ok(!rawBody.includes(secret), `Response leaked "${secret}": ${rawBody}`);
      }
      assert.doesNotMatch(rawBody, /\/home\/|node_modules|at Object\.|TypeError|stack/i);
    };

    const unexpectedCases = [
      {
        name: 'plain Error without status/code',
        throwFn: () => { throw new Error('secret-db-password=supersecret on 10.0.0.9'); },
        expectedStatus: 500,
        expectedCode: 'INTERNAL_ERROR',
        expectedError: 'Internal server error.',
        secrets: ['secret-db-password', 'supersecret', '10.0.0.9'],
      },
      {
        name: 'Node syscall error with code but no status',
        throwFn: () => { throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:6379'), { code: 'ECONNREFUSED' }); },
        expectedStatus: 500,
        expectedCode: 'INTERNAL_ERROR',
        expectedError: 'Internal server error.',
        secrets: ['ECONNREFUSED', '10.0.0.5', '6379'],
      },
      {
        name: 'status 500 error with code and sensitive details/traceId (not expose:true)',
        throwFn: () => {
          throw Object.assign(new Error('internal-iam-arn-leak'), {
            status: 500,
            code: 'DB_FAILURE',
            details: { table: 'secret-table' },
            traceId: 'internal-trace-xyz',
          });
        },
        expectedStatus: 500,
        expectedCode: 'INTERNAL_ERROR',
        expectedError: 'Internal server error.',
        secrets: ['internal-iam-arn-leak', 'DB_FAILURE', 'secret-table', 'internal-trace-xyz'],
      },
      {
        name: 'status 502 error without code (not expose:true)',
        throwFn: () => { throw Object.assign(new Error('socket hang up internal-proxy.local'), { status: 502 }); },
        expectedStatus: 502,
        expectedCode: 'UPSTREAM_ERROR',
        expectedError: 'The upstream request failed.',
        secrets: ['socket hang up', 'internal-proxy.local'],
      },
      {
        name: 'status 400 error explicitly marked expose:false',
        throwFn: () => {
          throw Object.assign(new Error('raw-internal-parser-hint'), {
            status: 400,
            code: 'INTERNAL_PARSE',
            expose: false,
          });
        },
        expectedStatus: 400,
        expectedCode: 'BAD_REQUEST',
        expectedError: 'Invalid request.',
        secrets: ['raw-internal-parser-hint', 'INTERNAL_PARSE'],
      },
      {
        name: 'non-Error primitive throw',
        throwFn: () => { throw 'raw-primitive-secret-token'; },
        expectedStatus: 500,
        expectedCode: 'INTERNAL_ERROR',
        expectedError: 'Internal server error.',
        secrets: ['raw-primitive-secret-token'],
      },
    ];

    for (const tc of unexpectedCases) {
      logged.length = 0;
      nextBehavior = tc.throwFn;
      const res = await fetch(`${srv.baseUrl}/api/stations/NDLS/live`);
      const rawBody = await res.text();
      assert.equal(res.status, tc.expectedStatus, tc.name);
      assert.match(res.headers.get('content-type') || '', /application\/json/i, tc.name);
      assertNoLeak(rawBody, tc.secrets);
      assert.deepEqual(JSON.parse(rawBody), {
        error: tc.expectedError,
        code: tc.expectedCode,
        details: null,
        traceId: null,
        source: 'ntes',
      }, tc.name);
      assert.equal(logged.length, 1, `Expected server-side log for: ${tc.name}`);
      assert.match(String(logged[0][0]), /\[API Error\] GET \/api\/stations\/NDLS\/live \(ntes\)/);
    }

    // Synchronous throw inside route handler
    logged.length = 0;
    nextBehavior = () => { throw new TypeError('sync-secret-internal-failure'); };
    const syncRes = await fetch(`${srv.baseUrl}/api/stations/NDLS/live`);
    const syncBody = await syncRes.text();
    assert.equal(syncRes.status, 500);
    assertNoLeak(syncBody, ['sync-secret-internal-failure']);
    assert.deepEqual(JSON.parse(syncBody), {
      error: 'Internal server error.',
      code: 'INTERNAL_ERROR',
      details: null,
      traceId: null,
      source: 'ntes',
    });
    assert.equal(logged.length, 1);

    // Store exception inside authenticated route (non-ntes source)
    const device = await registerDevice(srv.baseUrl);
    logged.length = 0;
    listJourneysError = new Error('DynamoDB AccessDenied arn:aws:iam::123456789012:role/secret');
    const storeRes = await fetch(`${srv.baseUrl}/api/journeys`, { headers: device.headers });
    const storeBody = await storeRes.text();
    listJourneysError = null;
    assert.equal(storeRes.status, 500);
    assertNoLeak(storeBody, ['DynamoDB', 'AccessDenied', '123456789012']);
    assert.deepEqual(JSON.parse(storeBody), {
      error: 'Internal server error.',
      code: 'INTERNAL_ERROR',
      details: null,
      traceId: null,
      source: 'store',
    });
    assert.equal(logged.length, 1);
    assert.match(String(logged[0][0]), /\[API Error\] GET \/api\/journeys \(store\)/);

    // Intentional safe API error (status + code, not 500) is preserved and not logged as unexpected
    logged.length = 0;
    nextBehavior = async () => {
      throw Object.assign(new Error('Station feed temporarily unavailable.'), {
        status: 503,
        code: 'NTES_UNAVAILABLE',
      });
    };
    const safeRes = await fetch(`${srv.baseUrl}/api/stations/NDLS/live`);
    assert.equal(safeRes.status, 503);
    assert.deepEqual(await safeRes.json(), {
      error: 'Station feed temporarily unavailable.',
      code: 'NTES_UNAVAILABLE',
      details: null,
      traceId: null,
      source: 'ntes',
    });
    assert.equal(logged.length, 0);

    // Explicitly exposed error (expose: true) preserves message and status
    logged.length = 0;
    nextBehavior = async () => {
      throw Object.assign(new Error('Service temporarily undergoing maintenance.'), {
        status: 503,
        code: 'MAINTENANCE',
        expose: true,
      });
    };
    const exposedRes = await fetch(`${srv.baseUrl}/api/stations/NDLS/live`);
    assert.equal(exposedRes.status, 503);
    assert.deepEqual(await exposedRes.json(), {
      error: 'Service temporarily undergoing maintenance.',
      code: 'MAINTENANCE',
      details: null,
      traceId: null,
      source: 'ntes',
    });
    assert.equal(logged.length, 0);
  } finally {
    await srv.close();
  }
});
