import test from 'node:test';
import assert from 'node:assert/strict';
import { loadJourneyWeather } from '../ui/services/journeyWeather.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
test('weather loads progressively, shares requests, and retries failed stations', async () => {
  const requests = [];
  const fetcher = path => new Promise(resolve => requests.push({path, resolve}));
  let current;
  const run = () => loadJourneyWeather([{from:'Barasat',to:'Dum Dum'},{from:'Dum Dum',to:'Payradanga'}], '2026-12-19', fetcher, data => { current = data; });
  run();
  run();
  assert.equal(requests.length, 3);
  assert.equal(current.stations[0].loading, true);
  requests[0].resolve(Response.json({available:true,temperatureC:22}));
  await tick();
  assert.equal(current.stations[0].temperatureC, 22);
  assert.ok(current.stations[1].loading && current.forecast.loading);
  requests[1].resolve(Response.json({available:false}));
  requests[2].resolve(Response.json({available:true, items:[]}));
  await tick();
  run();
  assert.equal(requests.length, 4);
  assert.match(requests[3].path, /Barasat/);
  assert.equal(current.forecast.available, true);
  requests[3].resolve(Response.json({available:true}));
  await tick();
});

test('forecast keys include the day and weather expires at ten minutes', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let count = 0;
  const run = date => loadJourneyWeather([{from:'Puri',to:'Hatia'}], date, async () => {
    count++;
    return Response.json({available:true, updatedAt:new Date(now).toISOString()});
  }, () => {});
  run('2026-12-19');
  await tick();
  now += 599999;
  run('2026-12-20');
  await tick();
  assert.equal(count,3);
  now++;
  run('2026-12-20');
  await tick();
  assert.equal(count,4);
});

test('live stop comes first and merges with an interchange without a duplicate request', async () => {
  const paths = [];
  let view;
  const update = loadJourneyWeather([
    {from:'Hatia',fromCode:'HTE',to:'Rourkela',toCode:'ROU'},
    {from:'Rourkela',fromCode:'ROU',to:'Puri',toCode:'PURI'},
  ], '2026-12-19', async path => {
    paths.push(path);
    return Response.json({available:true,temperatureC:20});
  }, state => { view = state; });
  update({stationCode:'GOV',stationName:'Govindpur Road'});
  assert.deepEqual(view.stations.map(s=>s.role), ['Upcoming station','Connection','Departure']);
  update({stationCode:'ROU',stationName:'ROURKELA'});
  await tick();
  assert.deepEqual(view.stations.map(s=>s.role), ['Upcoming station · Connection','Departure']);
  assert.equal(paths.length,4);
  assert.equal(view.destination,'Puri');
  assert.equal(view.stations[0].temperatureC,20);
});
