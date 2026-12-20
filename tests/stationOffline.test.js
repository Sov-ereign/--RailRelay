import test from 'node:test';
import assert from 'node:assert/strict';
import { apiFetch, apiErrorMessage } from '../ui/services/api.js';

test('station codes and names work without network requests', async t => {
  const network = t.mock.method(globalThis, 'fetch', () => { throw Error('offline'); });
  for (const query of ['NDLS', 'New%20Delhi']) {
    const result = await apiFetch('/api/stations?q=' + query);
    assert.equal((await result.json()).data[0].code, 'NDLS');
  }
  assert.equal(network.mock.callCount(), 0);
});

test('station misses use the API and preserve rate limit details', async t => {
  t.mock.method(globalThis, 'fetch', () => Response.json({ retryAfterSeconds: 27 }, { status: 429 }));
  const result = await apiFetch('/api/stations?q=xyznonexistent');
  assert.equal(result.status, 429);
  assert.match(apiErrorMessage(await result.json(), result.status), /27 seconds/);
  assert.doesNotMatch(apiErrorMessage({}, 429), /NTES/);
});

test('authentication failures do not suggest configuring a provider key', () => {
  assert.match(apiErrorMessage({}, 401), /Authentication failed/);
  assert.match(apiErrorMessage({}, 403), /Access denied/);
});
