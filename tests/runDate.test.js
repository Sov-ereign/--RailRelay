import test from 'node:test';
import assert from 'node:assert/strict';
import { istToday, runDateISO, shiftDate } from '../ui/domain/runDate.js';

test('spot train dates use the Indian midnight boundary', () => {
  assert.equal(istToday(Date.parse('2026-12-31T18:29:59Z')), '2026-12-31');
  assert.equal(istToday(Date.parse('2026-12-31T18:30:00Z')), '2027-01-01');
  assert.equal(shiftDate('2027-01-01', -1), '2026-12-31');
  assert.equal(shiftDate('2028-02-28', 1), '2028-02-29');
});

test('normalizes the NTES origin date without changing the day', () => {
  assert.equal(runDateISO('19-Dec-2026'), '2026-12-19');
  assert.equal(runDateISO('1-JAN-2027'), '2027-01-01');
  assert.equal(runDateISO('2026-12-19'), '2026-12-19');
  assert.equal(runDateISO('31-Feb-2026'), '');
});
