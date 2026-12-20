import test from 'node:test';
import assert from 'node:assert/strict';
import { createExpiringCache } from '../backend/expiringCache.js';
import { createNominatimQueue } from '../backend/nominatimQueue.js';

test('bounded expiring cache preserves TTL, refreshes recency, evicts oldest and removes expired entries', () => {
  let now = 0;
  const cache = createExpiringCache({ maxEntries: 2, now: () => now });
  cache.set('a', 1, 10);
  cache.set('b', 2, 20);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3, 20);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  now = 11;
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.size, 1);
});

test('Nominatim queue serializes requests, spaces starts and recovers after rejection', async () => {
  let now = 0;
  const starts = [];
  const schedule = createNominatimQueue({ spacingMs: 1000, now: () => now, sleep: async ms => { now += ms; } });
  const first = schedule(async () => { starts.push(now); return 'ok'; });
  const failed = schedule(async () => { starts.push(now); throw new Error('provider failed'); });
  const third = schedule(async () => { starts.push(now); return 'recovered'; });
  assert.equal(await first, 'ok');
  await assert.rejects(failed, /provider failed/);
  assert.equal(await third, 'recovered');
  assert.deepEqual(starts, [0, 1000, 2000]);
});
