import test from 'node:test';
import assert from 'node:assert/strict';
import { searchTrains } from '../ui/services/trainSearch.js';

test('name search retains both directions and expands abbreviations', () => {
  for (const query of ['tapaswi', 'Tapaswini Express', 'TAPASWINI EXP']) {
    assert.deepEqual(searchTrains(query).map(t => t.number), ['18451', '18452']);
  }
});
test('number search preserves leading zeros and caps suggestions', () => {
  assert.equal(searchTrains('00112')[0].number, '00112');
  assert.equal(searchTrains('18451')[0].name, 'TAPASWINI EXP');
  assert.equal(searchTrains('local').length, 12);
  assert.deepEqual(searchTrains(''), []);
});
