import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { INDIAN_STATIONS } from './stations.js';

const places = new Map(INDIAN_STATIONS.map(s => [s.code,s]));
let index;
function network() {
  if (index) return index;
  const paths = JSON.parse(gunzipSync(readFileSync(new URL('./rail-paths.json.gz',import.meta.url))));
  const byCode = new Map();
  for (const path of paths) {
    path.forEach((code,i) => {
      if (!byCode.has(code)) byCode.set(code, []);
      byCode.get(code).push({ path, i });
    });
  }
  index = byCode;
  return index;
}

function distance(a,b) {
  const p = places.get(a), q = places.get(b);
  if (!p?.lat || !q?.lat || !p.lng || !q.lng) return Infinity;
  return 111 * Math.hypot(p.lat-q.lat, (p.lng-q.lng)*Math.cos(p.lat*Math.PI/180));
}

// One directed scan from the boarding station and one backwards from the destination.
// Old schedules supply connectivity hints only. All departures come from NTES.
function reachable(code, step, blocked) {
  const stops = new Map();
  for (const {path,i} of network().get(code) || []) {
    for (let j=i+step; j>=0 && j<path.length; j+=step) {
      const next = path[j];
      if (next === blocked || next === code) break;
      const weight = j===0 || j===path.length-1 ? 4 : 1;
      stops.set(next, (stops.get(next)||0)+weight);
    }
  }
  return stops;
}

// Pair reachable stations in a geographic grid, without restricting transfers
// to the busiest junctions. Coordinates are only used for road connections.
export function interchangePairs(left,right) {
  const buckets = new Map();
  const cell = code => {
    const p = places.get(code);
    return p?.lat && p?.lng ? [Math.floor(p.lat*10), Math.floor(p.lng*10)] : null;
  };
  for (const code of right) {
    const key = cell(code)?.join(',');
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key,[]);
    buckets.get(key).push(code);
  }
  const pairs = [];
  for (const x of left) {
    if (right.has(x)) pairs.push([x,x]);
    const coords = cell(x);
    if (!coords) continue;
    const [lat,lng] = coords;
    for (let i=lat-1;i<=lat+1;i++) {
      for (let j=lng-1;j<=lng+1;j++) {
        for (const y of buckets.get(i+','+j) || []) {
          if (x!==y && distance(x,y)<=6) pairs.push([x,y]);
        }
      }
    }
  }
  return pairs;
}

export function corridors(from,to,maxTransfers) {
  const left = reachable(from,1,to), right = reachable(to,-1,from);
  const score = (code, count) => Math.log1p(count) + Math.log1p(network().get(code)?.length || 0);
  const rank = map => [...map.keys()].sort((a,b)=>score(b,map.get(b))-score(a,map.get(a)));
  if (maxTransfers < 1) return [];
  const weight = ([a,b]) => score(a,left.get(a))+score(b,right.get(b))
    - (a===b ? 0 : 4 + distance(a,b)/6);
  const result = interchangePairs(new Set(left.keys()),new Set(right.keys()))
    .map(pair=>({pair,weight:weight(pair)}))
    .sort((a,b)=>b.weight-a.weight)
    .map(({pair:[a,b]})=>[[from,a],[b,to]]);
  if (maxTransfers < 2) return result;

  // Scan each potential middle line once. Keep the strongest upstream
  // boarding points instead of constructing a station-by-station matrix.
  const ends = new Set(rank(right).slice(0,80));
  const starts = rank(left).slice(0,80);
  const lines = new Set();
  const origins = new Map(starts.map(x=>[x,x]));
  // Nearby terminals are candidates for explicit, separately labelled road transfers.
  for (const x of starts.slice(0,4)) {
    for (const [candidate, refs] of network()) {
      if (candidate===from || candidate===to || origins.has(candidate) || refs.length<15) continue;
      if (distance(x,candidate)<=6) origins.set(candidate,x);
    }
  }
  for (const x of origins.keys()) for (const ref of network().get(x)||[]) lines.add(ref.path);
  const pairs = new Map();
  for (const path of lines) {
    let upstream = [];
    for (const stop of path) {
      if (ends.has(stop)) {
        for (const {x,board,weight} of upstream) {
          if (stop===x || stop===board) continue;
          const key = [x,board,stop].join('/');
          const item = pairs.get(key) || {x,board,stop,weight:weight+score(stop,right.get(stop)),count:0};
          item.count++;
          pairs.set(key,item);
        }
      }
      if (origins.has(stop)) {
        const x = origins.get(stop);
        const weight = score(x,left.get(x)) - (x===stop ? 0 : 2);
        upstream.push({x,board:stop,weight});
        upstream.sort((a,b)=>b.weight-a.weight);
        upstream = upstream.slice(0,4);
      }
    }
  }
  const best = [...pairs.values()].sort((a,b)=>b.weight+Math.log(b.count)-a.weight-Math.log(a.count));

  for (const {x,board,stop} of best.slice(0,6)) {
    result.push([[from,x],[board,stop],[stop,to]]);
  }
  return result;
}
