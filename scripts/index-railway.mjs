// Source: https://github.com/datameet/railways (CC0), schedules.json.
// Rebuild with node scripts/index-railway.mjs /path/to/schedules.json
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
const rows = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const routes = new Map();
for (const row of rows.sort((a,b) => a.id - b.id)) {
  const code = row.station_code?.trim().toUpperCase();
  if (!row.train_number || !/^[A-Z0-9]{1,10}$/.test(code || '')) continue;
  if (!routes.has(row.train_number)) routes.set(row.train_number, []);
  const line = routes.get(row.train_number);
  if (line.at(-1) !== code) line.push(code);
}
const paths = [...routes.values()].filter(line => line.length > 1);
if (!paths.length) throw Error('No usable station sequences');
const data = gzipSync(JSON.stringify(paths), {level:9});
writeFileSync(new URL('../backend/rail-paths.json.gz',import.meta.url), data);
console.log(paths.length, 'paths,', new Set(paths.flat()).size, 'station codes');
