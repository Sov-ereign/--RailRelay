import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('both journey planner entry points authenticate journey planning requests', () => {
  const plannerSource = readFileSync(new URL('../ui/components/JourneyPlanner.jsx', import.meta.url), 'utf8');
  assert.match(plannerSource, /import\s*\{[^}]*authenticatedApiFetch[^}]*\}\s*from\s*['"]\.\.\/services\/api\.js['"]/);
  assert.match(plannerSource, /authenticatedApiFetch\(['"]\/api\/journeys\/plan['"]/);
  assert.doesNotMatch(plannerSource, /apiFetch\(['"]\/api\/journeys\/plan['"]/);

  const hubSource = readFileSync(new URL('../ui/components/LiveHub.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(hubSource, /apiFetch\(['"]\/api\/journeys\/plan['"]/);
  if (/\/api\/journeys\/plan/.test(hubSource)) {
    assert.match(hubSource, /import\s*\{[^}]*authenticatedApiFetch[^}]*\}\s*from\s*['"]\.\.\/services\/api\.js['"]/);
    assert.match(hubSource, /authenticatedApiFetch\(['"]\/api\/journeys\/plan['"]/);
  } else {
    assert.match(hubSource, /<JourneyPlanner\b/);
  }
});
