import { dateItinerary } from '../domain/journey.js';
import { apiErrorMessage, apiFetch, authenticatedApiFetch } from '../services/api.js';
import { extractStationCode } from '../services/location.js';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, ArrowUpDown, Clock3, MapPin, TrainFront } from 'lucide-react';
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
 const travel=/^(\d+):([0-5]\d)$/.exec(String(train.travelTime||'').trim());
 if(travel)return Number(travel[1])*60+Number(travel[2]);
 const arrival=departureMinutes(train.to?.arrival);
 const departure=departureMinutes(train.from?.departure);
 return Number.isFinite(arrival-departure) ? (arrival-departure+1440)%1440 : null;
}

function toJourney(option,date) {
 const selected=option.legs.map((x,i)=>({id:Date.now()+i,from:x.from.name,fromCode:x.from.code,to:x.to.name,toCode:x.to.code,operator:x.train.type||x.train.category||'Indian Railways',train:x.train.number,trainName:x.train.name,departure:x.from.departure,arrival:x.to.arrival,delay:Number(x.expectedDelayMinutes||0),platform:'',travelDate:x.from.date||date,scheduledDay:0,routeArrivalDate:x.to.date,changeStations:option.transfers?.[i]?.changeStations}));
 return dateItinerary({source:selected[0].from,destination:selected.at(-1).to,date,legs:selected});
}

const displayDate = iso => new Date(iso).toLocaleDateString('en-IN',{
 weekday:'short',day:'numeric',month:'short',year:'numeric',timeZone:'UTC'
});

async function loadPlan(body,signal){
 const response=await authenticatedApiFetch('/api/journeys/plan',{
  method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal
 });
 const json=await response.json();
 if(!response.ok)throw Error(apiErrorMessage(json,response.status));
 const plan=json.data?.segments?.[0]?.plan;
 if(!plan)throw Error('Timetable unavailable. Please try again.');
 return plan;
}

export default function JourneyPlanner({onSave,stationPicks=null,savedStations=null,onConsumeStationPick=null,onStationChange=null,onBeforeFind=null}){
 const [from,setFrom]=useState(()=>stationPicks?.from?.value??savedStations?.from??''),[to,setTo]=useState(()=>stationPicks?.to?.value??savedStations?.to??''),[date,setDate]=useState(()=>getIstToday()),[onlyUpcoming,setOnlyUpcoming]=useState(true),[emptyUpcoming,setEmptyUpcoming]=useState(false),[options,setOptions]=useState([]),[results,setResults]=useState([]),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[maxTransfers,setMaxTransfers]=useState(2),[routeOptions,setRouteOptions]=useState([]);
 const [checking,setChecking]=useState(null);
 const [checkError,setCheckError]=useState(null);
 const selection=useRef(0);
 const [suggestion,setSuggestion]=useState(null);
 const lookup=useRef(null);
 const accepted=useRef(null);
 const showSuggested=()=>{
  accepted.current=suggestion;
  setDate(suggestion.date);
 };
 async function findNext(body,id){
  const controller=new AbortController();
  lookup.current=controller;
  setSuggestion({text:'Checking the next 7 days…'});
  try{
   for(let day=1;day<=7;day++){
    const next=new Date(Date.parse(body.date)+day*86400000).toISOString().slice(0,10);
    const plan=await loadPlan({...body,date:next,onlyUpcoming:false},controller.signal);
    if(id!==selection.current)return;
    if(plan.direct?.length||plan.itineraries?.length){
     setSuggestion({date:next,plan});
     return;
    }
    if(plan.partial)throw Error('Incomplete timetable');
   }
   setSuggestion({text:'No matching journeys found in the next 7 days.'});
  }catch{
   if(id===selection.current)setSuggestion({text:'Couldn’t confirm the next date. Try another date manually.'});
  }
 }

 useEffect(()=>{
  setRouteOptions([]);
  setCheckError(null);
  setChecking(null);
  setMessage('');
  setSuggestion(null);
  setEmptyUpcoming(false);
  const chosen=accepted.current;
  accepted.current=null;
  if(chosen?.date===date)displayPlan(chosen.plan,false,getIstClock());
  return ()=>{selection.current++;lookup.current?.abort()};
 },[from,to,date,maxTransfers]);
 const useOption=async option=>{
  const id=++selection.current;
  setChecking(option);
  setCheckError(null);
  try{
   const journey=toJourney(option,date);
   const updates=await Promise.all(journey.legs.map(async leg=>{
    const query=new URLSearchParams({train:leg.train,fromCode:leg.fromCode,toCode:leg.toCode,boardingDate:leg.boardingDate});
    const response=await apiFetch('/api/status?'+query);
    if(!response.ok)throw Error('Unable to check '+leg.train+' with NTES. Try again.');
    const data=await response.json();
    const a=data.fromStop,b=data.toStop;
    if(!data.available||data.stale||String(data.trainNumber)!==String(leg.train))
     throw Error('Current status unavailable for '+leg.train+'. Try again.');
    if(/cancelled|canceled|skipped|not running/i.test([data.status,a?.status,b?.status].join(' ')))
     throw Error(leg.train+' is cancelled or skips a required stop. Choose another route.');
    if(!a||!b||a.sequence>=b.sequence)
     throw Error('NTES could not confirm the stops for '+leg.train+'. Check its route before continuing.');
    if(departureMinutes(a.scheduledDeparture)!==departureMinutes(leg.departure)||
       departureMinutes(b.scheduledArrival)!==departureMinutes(leg.arrival))
     throw Error('The timetable for '+leg.train+' has changed. Search again.');
    return {arrival:b.delayArrival??data.delayMinutes??0,departure:a.delayDeparture??0,platform:a.platform};
   }));
   if(id!==selection.current)return;
   const minutes=(day,time)=>Date.parse(day)/60000+departureMinutes(time);
   for(const [i,leg] of journey.legs.entries()){
    leg.delay=updates[i].arrival;
    leg.platform=updates[i].platform||'';
    if(!i)continue;
    const prev=journey.legs[i-1];
    const wait=minutes(leg.boardingDate,leg.departure)+updates[i].departure-
     minutes(prev.arrivalDate,prev.arrival)-prev.delay;
    const required=option.transfers[i-1].changeStations?120:Math.min(15,option.transfers[i-1].waitMinutes);
    if(wait<required)throw Error('The connection at '+prev.to+' is now too short. Choose another itinerary.');
   }
   onSave(journey);
  }catch(error){
   if(id===selection.current)setCheckError({option,message:error.message});
  }finally{
   if(id===selection.current)setChecking(null);
  }
 };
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
 function displayPlan(segment,applyUpcoming,istClock){
  const direct=(segment?.direct||[]).map(x=>({legs:[x],transfers:[],overallRisk:'unknown',totalDurationMinutes:durationMinutes(x),kind:'direct'}));const connections=(segment?.itineraries||[]).map(x=>({...x,kind:'connection'}));const combined=[...direct,...connections].sort((a,b)=>departureMinutes(a.legs[0]?.from?.departure)-departureMinutes(b.legs[0]?.from?.departure));setRouteOptions(combined);setResults(segment?.direct||[]);if(connections.some(it=>it.transfers?.some(t=>t.changeStations))){setMessage('For journeys with a road transfer, allow at least 2 hours and check local transport before booking.');}else if(direct.length===0&&connections.length>0){setMessage((applyUpcoming?`Showing catchable connecting itineraries after ${istClock} IST.`:'No direct trains found — showing scheduled connections.'));}else if(combined.length>0&&applyUpcoming){setMessage(`Showing catchable routes departing after ${istClock} IST.`);}
 }
 const runPlan=async(upcomingOverride=onlyUpcoming)=>{
  const searchId=++selection.current;
  lookup.current?.abort();
  setSuggestion(null);
  setChecking(null);
  setCheckError(null);
  setRouteOptions([]);
  setMessage('');
  setEmptyUpcoming(false);
  onBeforeFind?.();
  const fromCode=extractStationCode(from),toCode=extractStationCode(to);
  if(!fromCode||!toCode)return setMessage('Choose both stations from the suggestions to use valid station codes.');
  if(fromCode===toCode)return setMessage('FROM and TO stations cannot be the same.');
  const applyUpcoming=date===getIstToday()&&upcomingOverride;
  const istClock=getIstClock();
  hasSearchedRef.current=true;
  setBusy(true);
  try{
   const body={stops:[fromCode,toCode],date,maxTransfers,minTransfers:0,minTransferMinutes:15,maxItineraries:12,onlyUpcoming:applyUpcoming};
   const plan=await loadPlan(body);
   if(searchId!==selection.current)return;
   displayPlan(plan,applyUpcoming,istClock);
   if(plan.direct?.length||plan.itineraries?.length)return;
   if(plan.partial)return setMessage('Some timetable checks were incomplete. Please try again.');
   setEmptyUpcoming(applyUpcoming);
   const when=date===getIstToday()?'today ('+displayDate(date)+')':'on '+displayDate(date);
   setMessage('No matching journeys found '+when+(applyUpcoming?' after '+istClock+' IST':'')+'.');
   void findNext(body,searchId);
  }catch(e){
   if(searchId===selection.current)setMessage(e.message);
  }finally{setBusy(false)}
 };
 const find=async e=>{e.preventDefault();await runPlan(onlyUpcoming);};
 const toggleUpcoming=async()=>{const next=!onlyUpcoming;setOnlyUpcoming(next);if(hasSearchedRef.current&&extractStationCode(from)&&extractStationCode(to))await runPlan(next);};
 const showAllToday=async()=>{setOnlyUpcoming(false);await runPlan(false);};
 const [fastestFirst,setFastestFirst]=useState(false);
 const ordered=fastestFirst
  ? [...routeOptions].sort((a,b)=>(a.totalDurationMinutes||Infinity)-(b.totalDurationMinutes||Infinity))
  : routeOptions;
 const swapStations=()=>{
  const nextFrom=to,nextTo=from;
  setFrom(nextFrom);
  setTo(nextTo);
  onStationChange?.('from',nextFrom);
  onStationChange?.('to',nextTo);
 };
 const fastest=routeOptions.reduce((best,option)=>{
  const duration=option.totalDurationMinutes;
  return duration>0&&(!best||duration<best.totalDurationMinutes)?option:best;
 },null);
 return <section className="planner"><form className="search-form planner-search" onSubmit={find}><div className="planner-route-box"><label className="planner-station-field planner-from-field"><span className="planner-field-label"><TrainFront size={15} className="planner-field-icon" aria-hidden="true"/>FROM STATION</span><StationAutocomplete value={from} excludeCode={extractStationCode(to)} onChange={v=>{setFrom(v);onStationChange?.('from',v);}} placeholder="Station name or code" required/></label><ArrowRight size={16}/><button type="button" className="planner-swap-btn" onClick={swapStations} aria-label="Swap origin and destination stations" title="Swap stations"><ArrowUpDown size={15} aria-hidden="true"/></button><label className="planner-station-field planner-to-field"><span className="planner-field-label"><MapPin size={15} className="planner-field-icon" aria-hidden="true"/>TO STATION</span><StationAutocomplete value={to} excludeCode={extractStationCode(from)} onChange={v=>{setTo(v);onStationChange?.('to',v);}} placeholder="Station name or code" required/></label><small className="planner-route-hint">Pick a station suggestion to use its code.</small></div><div className="planner-meta-grid"><label className="date-field">JOURNEY STARTING DATE<input type="date" value={date} onChange={e=>setDate(e.target.value)} required/></label><label className="transfer-limit">MAX CHANGES<select value={maxTransfers} onChange={e=>setMaxTransfers(Number(e.target.value))}><option value={0}>Direct only</option><option value={1}>Up to 1 change</option><option value={2}>Up to 2 changes</option></select></label></div>{date===getIstToday()&&<button type="button" className={`catchable-toggle ${onlyUpcoming?'is-active':''}`} aria-pressed={onlyUpcoming} disabled={busy} onClick={toggleUpcoming} title="Filter today's trains to departures after the current IST clock"><Clock3 size={14}/>{onlyUpcoming?`Catchable now (${getIstClock()})`:'All today trains'}</button>}<button className="primary-button" disabled={busy}><span>{busy?'Planning…':'Find journeys'}</span><ArrowRight size={16} className="planner-cta-arrow" aria-hidden="true"/></button></form>
 {message&&<div className={`planner-message ${routeOptions.length>0?'success':''}`}><span>{message}</span>{emptyUpcoming&&<button type="button" className="show-all-today-btn" onClick={showAllToday}>Show all today&apos;s trains</button>}</div>}
 {suggestion&&<div className="planner-message next-journey" role="status">
  {suggestion.date?<><span>The next matching journey is on <strong>{displayDate(suggestion.date)}</strong>. Would you like to see the trains?</span>
   <button type="button" className="primary-button" onClick={showSuggested}>Show journeys</button>
   <button type="button" className="show-all-today-btn" onClick={()=>setSuggestion(null)}>No thanks</button>
  </>:suggestion.text}
 </div>}
 {routeOptions.length>0&&<div className="results planner-results"><div className="panel-head"><div><h3>{routeOptions.length} itinerary option{routeOptions.length===1?'':'s'}</h3></div><div className="planner-result-actions"><button type="button" className="fastest-toggle" role="switch" aria-checked={fastestFirst}
  onClick={()=>setFastestFirst(value=>!value)}>
  Fastest <span aria-hidden="true"/>
 </button><span className="live">Scheduled · Checked on selection</span></div></div>
 {ordered.map(option=>{const dated=toJourney(option,date).legs;return <article className="route-option" key={routeOptions.indexOf(option)}><div className="route-option-head"><div><b>{option===fastest&&<span className="fastest-badge">FASTEST</span>} {option.kind==='direct'?'Direct train':`${option.legs.length} trains · ${option.legs.length-1} change${option.legs.length===2?'':'s'}`}{(option.hub?.name||option.transfers?.[0]?.station?.name)?` via ${option.transfers.map(t=>t.changeStations ? t.changeStations.from.code+' → '+t.changeStations.to.code : t.station?.name).join(', ')}`:''}</b><small>{option.totalDurationMinutes?`${Math.floor(option.totalDurationMinutes/60)}h ${option.totalDurationMinutes%60}m total`:''}{option.effectiveArrivalClock?` · reaches ~${option.effectiveArrivalClock}`:''}</small></div><button className="add-service" disabled={checking!==null} onClick={()=>useOption(option)}>{checking===option?'Checking NTES…':'Use itinerary'} <ArrowRight size={13}/></button></div>{checkError?.option===option&&<p className="planner-message" role="alert">{checkError.message}</p>}<div className="route-option-legs">{option.legs.map((x,i)=><React.Fragment key={`${x.train.number}-${i}`}><div className="option-leg"><span className="leg-index">{i+1}</span><div><b>{x.train.number} · {x.train.name}</b><small>{x.from.name} {x.from.departure}{dated[i].departureDate!==date&&dated[i].departureDate?' · '+dated[i].departureDate:''}{x.expectedDelayMinutes>0&&x.from.expectedDeparture&&x.from.expectedDeparture!==x.from.departure?` (~${x.from.expectedDeparture})`:''} <ArrowRight size={11}/> {x.to.name} {x.to.arrival}{dated[i].arrivalDate!==date&&dated[i].arrivalDate?' · '+dated[i].arrivalDate:''}{x.expectedDelayMinutes>0&&x.to.expectedArrival&&x.to.expectedArrival!==x.to.arrival?` (~${x.to.expectedArrival})`:''}</small></div><span className="option-delay">{x.expectedDelayMinutes>0?`+${x.expectedDelayMinutes}m late`:(x.delayKnown?'On time':'Scheduled')}</span></div>{option.transfers?.[i]&&<div className="connection-info"><span>↳ {option.transfers[i].changeStations ? `Road transfer required: ${x.to.name} (${x.to.code}) → ${option.legs[i+1].from.name} (${option.legs[i+1].from.code}) · Arrange your own transport` : `Change at ${x.to.name} (${x.to.code})`} · Arrive {x.to.arrival} · Depart {option.legs[i+1]?.from.departure}</span><b>{option.transfers[i].waitMinutes} min connection{option.transfers[i].delayDependent?' (if delay holds)':''} · {option.transfers[i].risk||'Unknown'} risk</b></div>}</React.Fragment>)}</div></article>})}</div>}
 </section>
}
