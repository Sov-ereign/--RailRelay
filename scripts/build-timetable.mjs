// Usage: node scripts/build-timetable.mjs trains.json [NTES train numbers...]
// trains.json from prasenjit-27/Indian-Railway-Data. See timetable-LICENSE.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, renameSync } from 'node:fs';
import { createNtesClient } from '../backend/ntes.js';

const [source,...numbers] = process.argv.slice(2);
const days = ['sun','mon','tue','wed','thu','fri','sat'];
const file = new URL('../backend/timetable.sqlite',import.meta.url);
const temp = new URL(file.href+'.tmp');
const db = new DatabaseSync(temp);
db.exec('BEGIN; DROP TABLE IF EXISTS services; CREATE TABLE services (number TEXT PRIMARY KEY, mask INTEGER, stops TEXT, source TEXT)');
const put = db.prepare('INSERT OR REPLACE INTO services VALUES(?,?,?,?)');
function store(number,mask,route,source) {
  let last = 0;
  function minutes(time,day) {
    const match = /^(\d{1,2}):(\d\d)/.exec(time);
    if (!match) return null;
    let value = (Number(day||1)-1)*1440 + Number(match[1])*60 + Number(match[2]);
    while (value<last) value+=1440;
    return last=value;
  }
  const stops=[];
  for(const stop of route) {
    const day=stop.day ?? stop.journeyDay;
    const a=minutes(stop.scheduledArrival ?? stop.arrivalTime,day);
    const d=minutes(stop.scheduledDeparture ?? stop.departureTime,day);
    if (a===null && d===null || source==='archive' && a===d) continue;
    if (/^[A-Z0-9]{1,10}$/.test(stop.stationCode)) stops.push([stop.stationCode,a,d]);
  }
  if(stops.length>1 && mask) put.run(String(number),mask,JSON.stringify(stops),source);
}
for(const t of JSON.parse(readFileSync(source,'utf8'))) {
  const mask=days.reduce((m,d,i)=>t.runningDays?.[d.toUpperCase()] ? m|(1<<i) : m,0);
  store(t.trainNumber,mask,t.completeOrderedRoute,'archive');
}
const {rail}=createNtesClient();
for(const n of new Set(numbers)){
  const {data}=await rail('/trains/'+encodeURIComponent(n));
  const dayList=String(data.daysOfRun).toLowerCase().split(',').map(v=>v.trim().slice(0,3));
  const mask=dayList.includes('dai')?127:days.reduce((m,d,i)=>dayList.includes(d)?m|(1<<i):m,0);
  store(n,mask,data.route,'ntes');
}
console.log(db.prepare('SELECT source,count(*) AS services FROM services GROUP BY source').all());
db.exec('COMMIT');
db.close();
renameSync(temp,file);
