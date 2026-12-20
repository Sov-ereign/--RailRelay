import { dateItinerary } from '../domain/journey.js';
import { apiErrorMessage, apiFetch, authenticatedApiFetch } from '../services/api.js';
import { extractStationCode } from '../services/location.js';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Clock3 } from 'lucide-react';
import StationAutocomplete from './StationAutocomplete.jsx';
const getIstNowIso=()=>new Date(Date.now()+330*60_000).toISOString();
const getIstToday=()=>getIstNowIso().slice(0,10);
const getIstClock=()=>getIstNowIso().slice(11,16);
function departureMinutes(value) {
 const match=String(value||'').match(/(\d{1,2}):(\d{2})/);
 return match ? Number(match[1])*60+Number(match[2]) : Infinity;
}

function durationMinutes(train) {
 const duration=Number(train.durationMinutes);
 if(duration>0)return duration;
 const arrival=departureMinutes(train.to?.arrival);
 const departure=departureMinutes(train.from?.departure);
 return Number.isFinite(arrival-departure) ? (arrival-departure+1440)%1440 : null;
}

function toJourney(option,date) {
 const selected=option.legs.map((x,i)=>({id:Date.now()+i,from:x.from.name,fromCode:x.from.code,to:x.to.name,toCode:x.to.code,operator:x.train.type||x.train.category||'Indian Railways',train:x.train.number,trainName:x.train.name,departure:x.from.departure,arrival:x.to.arrival,delay:Number(x.expectedDelayMinutes||0),platform:'',travelDate:x.from.date||date,scheduledDay:0,routeArrivalDate:x.to.date,changeStations:option.transfers?.[i]?.changeStations}));
 return dateItinerary({source:selected[0].from,destination:selected.at(-1).to,date,legs:selected});
}

export default function JourneyPlanner({onSave,stationPicks=null,savedStations=null,onConsumeStationPick=null,onStationChange=null,onBeforeFind=null}){
 const [from,setFrom]=useState(()=>stationPicks?.from?.value??savedStations?.from??''),[to,setTo]=useState(()=>stationPicks?.to?.value??savedStations?.to??''),[date,setDate]=useState(()=>getIstToday()),[onlyUpcoming,setOnlyUpcoming]=useState(true),[emptyUpcoming,setEmptyUpcoming]=useState(false),[options,setOptions]=useState([]),[results,setResults]=useState([]),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[maxTransfers,setMaxTransfers]=useState(2),[routeOptions,setRouteOptions]=useState([]);
 const hasSearchedRef=useRef(false);
 const searchStation=async q=>{if(q.length<2)return;try{const r=await apiFetch('/api/stations?q='+encodeURIComponent(q)),j=await r.json();setOptions(j.data||[])}catch{}};
 useEffect(()=>{
  const pick=stationPicks?.from;
  if(!pick?.value)return;
  setFrom(pick.value);
  if(!pick.value.includes(' · '))searchStation(pick.value);
  onConsumeStationPick?.('from',pick.id);
 },[stationPicks?.from,onConsumeStationPick]);
 useEffect(()=>{
  const pick=stationPicks?.to;
  if(!pick?.value)return;
  setTo(pick.value);
  if(!pick.value.includes(' · '))searchStation(pick.value);
  onConsumeStationPick?.('to',pick.id);
 },[stationPicks?.to,onConsumeStationPick]);
 const runPlan=async(upcomingOverride=onlyUpcoming)=>{setRouteOptions([]);setMessage('');setEmptyUpcoming(false);onBeforeFind?.();const fromCode=extractStationCode(from),toCode=extractStationCode(to);if(!fromCode||!toCode)return setMessage('Choose both stations from the suggestions to use valid station codes.');if(fromCode===toCode)return setMessage('FROM and TO stations cannot be the same.');const isToday=date===getIstToday();const applyUpcoming=isToday&&upcomingOverride;const istClock=getIstClock();hasSearchedRef.current=true;setBusy(true);try{const body={stops:[fromCode,toCode],date,maxTransfers,minTransfers:0,minTransferMinutes:15,maxItineraries:12,onlyUpcoming:applyUpcoming};const r=await authenticatedApiFetch('/api/journeys/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),j=await r.json();if(!r.ok)throw Error(apiErrorMessage(j,r.status));const segment=j.data?.segments?.[0]?.plan;const direct=(segment?.direct||[]).map(x=>({legs:[x],transfers:[],overallRisk:'unknown',totalDurationMinutes:durationMinutes(x),kind:'direct'}));const connections=(segment?.itineraries||[]).map(x=>({...x,kind:'connection'}));const combined=[...direct,...connections].sort((a,b)=>departureMinutes(a.legs[0]?.from?.departure)-departureMinutes(b.legs[0]?.from?.departure));setRouteOptions(combined);setResults(segment?.direct||[]);if(connections.some(it=>it.transfers?.some(t=>t.changeStations))){setMessage('For journeys with a road transfer, allow at least 2 hours and check local transport before booking.');}else if(direct.length===0&&connections.length>0){setMessage(applyUpcoming?`Showing catchable connecting itineraries after ${istClock} IST.`:'No direct trains found — showing fastest connecting itineraries.');}else if(combined.length>0&&applyUpcoming){setMessage(`Showing catchable routes departing after ${istClock} IST.`);}else if(!direct.length&&!connections.length){if(segment?.partial){setMessage('Some timetable checks were incomplete. Try again or allow more changes.');}else if(applyUpcoming){setEmptyUpcoming(true);setMessage(`No matching departures found after ${istClock} IST.${maxTransfers===1?' Try up to 2 changes.':''}`);}else{setMessage(maxTransfers===1?'No direct or one-change journey found. Try up to 2 changes.':'No matching routes found in the available timetables. Try another date.');}}}catch(e){setMessage(e.message)}finally{setBusy(false)}};
 const find=async e=>{e.preventDefault();await runPlan(onlyUpcoming);};
 const toggleUpcoming=async()=>{const next=!onlyUpcoming;setOnlyUpcoming(next);if(hasSearchedRef.current&&extractStationCode(from)&&extractStationCode(to))await runPlan(next);};
 const showAllToday=async()=>{setOnlyUpcoming(false);await runPlan(false);};
 const fastest=routeOptions.reduce((best,option)=>{
  const duration=option.totalDurationMinutes;
  return duration>0&&(!best||duration<best.totalDurationMinutes)?option:best;
 },null);
 return <section className="planner"><form className="search-form planner-search" onSubmit={find}><label>FROM STATION<StationAutocomplete value={from} excludeCode={extractStationCode(to)} onChange={v=>{setFrom(v);onStationChange?.('from',v);}} placeholder="Station name or code" required/></label><ArrowRight size={16}/><label>TO STATION<StationAutocomplete value={to} excludeCode={extractStationCode(from)} onChange={v=>{setTo(v);onStationChange?.('to',v);}} placeholder="Station name or code" required/></label><label className="date-field">JOURNEY STARTING DATE<input type="date" value={date} onChange={e=>setDate(e.target.value)} required/></label><label className="transfer-limit">MAX CHANGES<select value={maxTransfers} onChange={e=>setMaxTransfers(Number(e.target.value))}><option value={0}>Direct only</option><option value={1}>Up to 1 change</option><option value={2}>Up to 2 changes</option></select></label>{date===getIstToday()&&<button type="button" className={`catchable-toggle ${onlyUpcoming?'is-active':''}`} aria-pressed={onlyUpcoming} disabled={busy} onClick={toggleUpcoming} title="Filter today's trains to departures after the current IST clock"><Clock3 size={14}/>{onlyUpcoming?`Catchable now (${getIstClock()})`:'All today trains'}</button>}<button className="primary-button" disabled={busy}>{busy?'Planning…':'Find journeys'}</button></form>
 {message&&<div className={`planner-message ${routeOptions.length>0?'success':''}`}><span>{message}</span>{emptyUpcoming&&<button type="button" className="show-all-today-btn" onClick={showAllToday}>Show all today&apos;s trains</button>}</div>}{routeOptions.length>0&&<div className="results planner-results"><div className="panel-head"><div><span className="label">ROUTES FOR {date}</span><h3>{routeOptions.length} itinerary option{routeOptions.length===1?'':'s'}</h3></div><span className="live"><i/> NTES</span></div>{routeOptions.map((option,oi)=>{const dated=toJourney(option,date).legs;return <article className="route-option" key={oi}><div className="route-option-head"><div><b>{option===fastest&&<span className="fastest-badge">FASTEST</span>} {option.kind==='direct'?'Direct train':`${option.legs.length} trains · ${option.legs.length-1} change${option.legs.length===2?'':'s'}`}{(option.hub?.name||option.transfers?.[0]?.station?.name)?` via ${option.transfers.map(t=>t.changeStations ? t.changeStations.from.code+' → '+t.changeStations.to.code : t.station?.name).join(', ')}`:''}</b><small>{option.totalDurationMinutes?`${Math.floor(option.totalDurationMinutes/60)}h ${option.totalDurationMinutes%60}m total`:''}{option.effectiveArrivalClock?` · reaches ~${option.effectiveArrivalClock}`:''}</small></div><button className="add-service" onClick={()=>{onSave(toJourney(option,date))}}>Use itinerary <ArrowRight size={13}/></button></div><div className="route-option-legs">{option.legs.map((x,i)=><React.Fragment key={`${x.train.number}-${i}`}><div className="option-leg"><span className="leg-index">{i+1}</span><div><b>{x.train.number} · {x.train.name}</b><small>{x.from.name} {x.from.departure}{dated[i].departureDate!==date&&dated[i].departureDate?' · '+dated[i].departureDate:''}{x.expectedDelayMinutes>0&&x.from.expectedDeparture&&x.from.expectedDeparture!==x.from.departure?` (~${x.from.expectedDeparture})`:''} <ArrowRight size={11}/> {x.to.name} {x.to.arrival}{dated[i].arrivalDate!==date&&dated[i].arrivalDate?' · '+dated[i].arrivalDate:''}{x.expectedDelayMinutes>0&&x.to.expectedArrival&&x.to.expectedArrival!==x.to.arrival?` (~${x.to.expectedArrival})`:''}</small></div><span className="option-delay">{x.expectedDelayMinutes>0?`+${x.expectedDelayMinutes}m late`:(x.delayKnown?'On time':'Delay n/a')}</span></div>{option.transfers?.[i]&&<div className="connection-info"><span>↳ {option.transfers[i].changeStations ? `Road transfer required: ${x.to.name} (${x.to.code}) → ${option.legs[i+1].from.name} (${option.legs[i+1].from.code}) · Arrange your own transport` : `Change at ${x.to.name} (${x.to.code})`} · Arrive {x.to.arrival} · Depart {option.legs[i+1]?.from.departure}</span><b>{option.transfers[i].waitMinutes} min connection{option.transfers[i].delayDependent?' (if delay holds)':''} · {option.transfers[i].risk||'Unknown'} risk</b></div>}</React.Fragment>)}</div></article>})}</div>}
 </section>
}
