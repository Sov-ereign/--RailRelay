import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('both journey planner entry points authenticate journey planning requests', () => {
  for (const file of ['LiveHub.jsx', 'JourneyPlanner.jsx']) {
    const source = readFileSync(new URL(`../ui/components/${file}`, import.meta.url), 'utf8');
    assert.match(source, /import\s*\{[^}]*authenticatedApiFetch[^}]*\}\s*from\s*['"]\.\.\/services\/api\.js['"]/);
    assert.match(source, /authenticatedApiFetch\(['"]\/api\/journeys\/plan['"]/);
    assert.doesNotMatch(source, /apiFetch\(['"]\/api\/journeys\/plan['"]/);
  }
});
