import test from 'node:test';
import assert from 'node:assert/strict';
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
      return { available: true, source: 'railradar', isLive: true, delayMinutes: 0 };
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

    assert.equal(railClient.calls.length, 0, 'Unauthenticated calls must never reach RailRadar');

    // Valid authenticated device succeeds on the RailRadar/assistant routes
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

test('createRateLimiter enforces hard maxBuckets cap, purges expired entries first, and stays bounded during store failures', async () => {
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
    assert.equal(r.nextCalled, true);
    assert.ok(
      limiter._getLocalBucketCount() <= maxBuckets,
      `localBuckets exceeded cap ${maxBuckets}: got ${limiter._getLocalBucketCount()}`
    );
  }
  assert.equal(limiter._getLocalBucketCount(), maxBuckets);

  // Latest active bucket is still enforced (2nd allowed, 3rd returns 429)
  assert.equal((await invoke('198.51.100.25')).nextCalled, true);
  assert.equal((await invoke('198.51.100.25')).status, 429);

  // Expired entries are pruned first before evicting fresh entries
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
