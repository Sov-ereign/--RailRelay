import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const file = new URL('./timetable.sqlite',import.meta.url);
let index;
function timetable() {
  if (index) return index;
  if (!existsSync(file)) return null;
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(file,{readOnly:true});
  const byStop = new Map();
  try {
    for (const row of db.prepare('SELECT * FROM services').iterate()) {
      const service = {number:row.number, mask:row.mask, stops:JSON.parse(row.stops), archived:row.source==='archive'};
      for (const [code] of service.stops) {
        if (!byStop.has(code)) byStop.set(code,[]);
        byStop.get(code).push(service);
      }
    }
  } finally { db.close(); }
  index = byStop;
  return byStop;
}

// Round-based transit routing. Each service has its own ordered stop pattern.
// Retain later arrivals as well because a transfer may not exceed 12 hours.
export function raptorPaths(from,to,date,maxTransfers,minWait,cutoff) {
  const weekday = new Date(date).getUTCDay();
  const board = timetable();
  if (!board?.has(from) || !board.has(to) || !Number.isInteger(weekday)) return [];
  const rounds = Math.min(3,1+maxTransfers);
  const finishes = new Set(board.get(to));
  const feeders = new Set();
  for (const service of finishes) {
    for (const [code] of service.stops) {
      if (code===to) break;
      feeders.add(code);
    }
  }
  const found = new Map();
  let marked = new Map([[from,[{arrival:cutoff??0,changes:[],trains:[],old:0}]]]);
  for (let round=1;round<=rounds && marked.size;round++) {
    const routes = new Set();
    for(const code of marked.keys()) {
      for(const service of board.get(code)||[]) {
        if(round<rounds || finishes.has(service)) routes.add(service);
      }
    }
    const next = new Map();
    for(const service of routes) {
      const onboard = new Map();
      for(const [code,arr,dep] of service.stops) {
        if (arr!==null && (code===to || round<rounds-1 || round<rounds && feeders.has(code))) {
          for(const ride of onboard.values()) {
            const day=ride.day;
            if (code===from || ride.changes.includes(code)) continue;
            const arrival = day*1440+arr;
            if(code===to) {
              if (round===1) continue;
              const key=ride.changes.join('/');
              const score=arrival-ride.start*0.6+ride.old*180+round*20;
              if (!found.has(key) || found.get(key).score>score) found.set(key,{...ride,score});
            } else {
              if(!next.has(code)) next.set(code,[]);
              next.get(code).push({...ride,arrival});
            }
          }
        }
        if (code===to) break;
        if (dep===null || !marked.has(code)) continue;
        for(const prev of marked.get(code)) {
          if(prev.trains.includes(service.number)) continue;
          const ready=prev.arrival+(round===1?0:minWait);
          const day=Math.ceil((ready-dep)/1440);
          const time=day*1440+dep;
          if (round===1 ? time>=1440 : time-prev.arrival>720) continue;
          if (!(service.mask & (1<<((weekday+day%7+7)%7)))) continue;
          const start=prev.start??time;
          const old=prev.old+Number(service.archived);
          const key=round===rounds ? day+'/'+prev.changes.join('/')+'/'+code : day;
          const current=onboard.get(key);
          if(current && current.start-current.old*180>=start-old*180) continue;
          onboard.set(key,{day,start,old,trains:[...prev.trains,service.number],
            changes:round===1?[]:[...prev.changes,code]});
        }
      }
    }
    marked=next;
  }
  return [...found.values()].sort((a,b)=>a.score-b.score).slice(0,6).map(({changes})=>{
    const stops=[from,...changes,to];
    return stops.slice(1).map((code,i)=>[stops[i],code]);
  });
}
