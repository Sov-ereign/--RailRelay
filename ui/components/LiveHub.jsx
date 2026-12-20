import { dateItinerary } from '../domain/journey.js';
import { isMobileSpotViewport } from '../domain/liveTrack.js';
import TrainInput from './TrainInput.jsx';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Clock3, TriangleAlert } from 'lucide-react';
import JourneyPlanner from './JourneyPlanner.jsx';
import NearbyStations from './NearbyStations.jsx';
import SpotTrainView from './SpotTrainView.jsx';
import StationAutocomplete from './StationAutocomplete.jsx';
import { apiErrorMessage, apiFetch, authenticatedApiFetch } from '../services/api.js';
import { extractStationCode, getStationSelectionKey } from '../services/location.js';
const getIstNowIso = () => new Date(Date.now() + 330 * 60_000).toISOString();
const getIstToday = () => getIstNowIso().slice(0, 10);
const getIstClock = () => getIstNowIso().slice(11, 16);


function getSharedTrainFromSearch(search) {
  if (typeof search !== 'string' || !search) return '';
  const raw = new URLSearchParams(search).get('train');
  if (!raw) return '';
  const trimmed = raw.trim();
  return /^[0-9A-Za-z\s_/-]{1,20}$/.test(trimmed) ? trimmed : '';
}

export default function LiveHub({onSave,onNotify,onOpenSpotTrain,activeJourney,initialSearch='',onInitialSearchUsed,initialTrain='',onInitialTrainUsed}){
 const [attempt,setAttempt]=useState(0);
 const [mode,setMode]=useState('find'),[resultsMode,setResultsMode]=useState('find'),[from,setFrom]=useState(''),[to,setTo]=useState(''),[date,setDate]=useState(()=>getIstToday()),[onlyUpcoming,setOnlyUpcoming]=useState(true),[emptyUpcoming,setEmptyUpcoming]=useState(false),[trainNo,setTrainNo]=useState(''),[station,setStation]=useState(''),[options,setOptions]=useState([]),[results,setResults]=useState([]),[connections,setConnections]=useState([]),[bestHub,setBestHub]=useState(null),[searchNote,setSearchNote]=useState(''),[error,setErrorMessage]=useState(''),[feedbackVersion,setFeedbackVersion]=useState(0),[busy,setBusy]=useState(false),[selected,setSelected]=useState(''),[selectedNearbyKey,setSelectedNearbyKey]=useState(''),[plannerPicks,setPlannerPicks]=useState({from:null,to:null}),[plannerStations,setPlannerStations]=useState({from:'',to:''}),[unencodedStationInput,setUnencodedStationInput]=useState('');
 const hasSearchedRef=useRef(false);
 const setError=message=>{setErrorMessage(message);if(message)setFeedbackVersion(version=>version+1)};
 const autoTrackedTrainRef=useRef('');
 const pickSeqRef=useRef(0);
 const onInitialSearchUsedRef=useRef(onInitialSearchUsed);
 onInitialSearchUsedRef.current=onInitialSearchUsed;
 const onInitialTrainUsedRef=useRef(onInitialTrainUsed);
 onInitialTrainUsedRef.current=onInitialTrainUsed;
 useEffect(()=>{
  if(!error||!window.matchMedia('(min-width: 761px)').matches)return;
  window.scrollTo({top:0,behavior:'smooth'});
 },[error,feedbackVersion]);
 const searchStations=async q=>{if(q.length<2)return;try{const r=await apiFetch('/api/stations?q='+encodeURIComponent(q));const j=await r.json();setOptions(j.data||[])}catch{}};
 useEffect(()=>{
  const query=String(initialSearch||'').trim();
  if(!query)return;
  setMode('find');
  setFrom(query);
  setPlannerStations(prev=>({...prev,from:query}));
  setSelectedNearbyKey('');
  setError('');
  if(query.length>=2)searchStations(query);
  onInitialSearchUsedRef.current?.();
 },[initialSearch]);
 const request=async path=>{setBusy(true);setError('');try{const r=await apiFetch(path),j=await r.json().catch(()=>({}));if(!r.ok)throw Error(apiErrorMessage(j,r.status));return j.data??j}catch(e){setError(e.message);return null}finally{setBusy(false)}};
 const runFindSearch=async(upcomingOverride=onlyUpcoming)=>{
  const a=extractStationCode(from),b=extractStationCode(to);
  if(!a||!b){
   const missing=!a&&from.trim()?from.trim():(!b&&to.trim()?to.trim():'');
   return setError(missing?`"${missing}" does not have a supported station code yet. Choose a matching station from the suggestions.`:'Choose both stations from the suggestions to use their station codes.');
  }
  if(a===b){
   return setError('FROM and TO stations cannot be the same.');
  }
  const isToday=date===getIstToday();
  const applyUpcoming=isToday&&upcomingOverride;
  const istClock=getIstClock();
  hasSearchedRef.current=true;
  setBusy(true);
  setError('');
  setEmptyUpcoming(false);
  setSearchNote('');
  setResults([]);
  setConnections([]);
  setBestHub(null);
  setResultsMode('find');
  try{
   const r=await apiFetch(`/api/trains/between/${encodeURIComponent(a)}/${encodeURIComponent(b)}?date=${encodeURIComponent(date)}&live=true${applyUpcoming?'&onlyUpcoming=true':''}`);
   const j=await r.json().catch(()=>({}));
   if(!r.ok)throw Error(apiErrorMessage(j,r.status));
   const directTrains=j.data?.trains||j.trains||[];
   if(directTrains.length>0){
    setResults(directTrains);
    if(applyUpcoming)setSearchNote(`Showing catchable direct trains departing after ${istClock} IST.`);
    return;
   }
   setSearchNote(applyUpcoming?`Searching catchable connecting routes after ${istClock} IST…`:'No direct trains found — searching fastest connecting routes…');
   const pr=await authenticatedApiFetch('/api/journeys/plan',{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({stops:[a,b],date,maxTransfers:2,minTransfers:0,minTransferMinutes:15,maxItineraries:12,onlyUpcoming:applyUpcoming})
   });
   const pj=await pr.json().catch(()=>({}));
   if(!pr.ok)throw Error(apiErrorMessage(pj,pr.status));
   const plan=pj.data?.segments?.[0]?.plan;
   const planDirect=plan?.direct||[];
   const planConnections=(plan?.itineraries||[]).map(x=>({...x,kind:'connection'}));
   if(planConnections.length>0){
    const computedBestHub=plan?.bestHub||planConnections[0]?.hub||planConnections[0]?.transfers?.[0]?.station||null;
    setConnections(planConnections);
    setBestHub(computedBestHub);
    const viaSuffix=computedBestHub?` via ${computedBestHub.name} (${computedBestHub.code})`:'';
    setSearchNote(applyUpcoming?`Showing catchable X → Y → Z connections after ${istClock} IST${viaSuffix}.`:`No direct trains found — showing fastest X → Y → Z connections${viaSuffix}.`);
   }else if(planDirect.length>0){
    setResults(planDirect);
    setSearchNote('');
   }else if(applyUpcoming){
    setEmptyUpcoming(true);
    setSearchNote(`No catchable trains left today between ${a} and ${b} after ${istClock} IST.`);
   }else{
    setSearchNote(`No direct or connecting trains found between ${a} and ${b} on ${date}. Try a nearby date or another station.`);
   }
  }catch(err){
   setSearchNote('');
   setError(err.message||'Could not search trains between these stations.');
  }finally{
   setBusy(false);
  }
 };
 const search=async e=>{
  e.preventDefault();
  await runFindSearch(onlyUpcoming);
 };
 const toggleFindUpcoming=async()=>{
  const next=!onlyUpcoming;
  setOnlyUpcoming(next);
  if(hasSearchedRef.current&&extractStationCode(from)&&extractStationCode(to)){
   await runFindSearch(next);
  }
 };
 const showAllTodayFromFind=async()=>{
  setOnlyUpcoming(false);
  await runFindSearch(false);
 };
 const track=n=>{
  const train=String(n||'').trim();
  if(!train)return;
  if(typeof onOpenSpotTrain==='function'&&isMobileSpotViewport()){
   onOpenSpotTrain(train);
   return;
  }
  setMode('track');
  setTrainNo(train);
  setSelected(train);
  setAttempt(value=>value+1);
  setError('');
 };
 const loadStationBoard=async input=>{const trimmed=String(input||'').trim();const blockedUnencoded=unencodedStationInput&&trimmed===unencodedStationInput;const code=blockedUnencoded?'':extractStationCode(trimmed,{allowLowercase:true});if(!code){setError(trimmed?`"${trimmed}" does not have a supported station code yet. Pick a station from the suggestions or enter a station code (e.g. NDLS).`:'Enter or select a valid station code to view its live board.');return;}const d=await request(`/api/stations/${encodeURIComponent(code)}/live?hours=4`);if(d){setResultsMode('station');setResults(d.trains||[]);}};
 const stationBoard=async e=>{e.preventDefault();await loadStationBoard(station);};
 const handleSelectNearbyStation=(picked,target='from')=>{
  if(!picked)return;
  const label=picked.code?`${picked.code} · ${picked.name}`:picked.name;
  setSelectedNearbyKey(getStationSelectionKey(picked));
  setError('');
  if(target==='board'){
   setMode('station');
   setResults([]);
   setStation(label);
   if(picked.code){setUnencodedStationInput('');loadStationBoard(label);}
   else{setUnencodedStationInput(picked.name);searchStations(picked.name);setError(`"${picked.name}" has no supported station code yet. Pick a matching station code from the suggestions to load its live board.`);}
   return;
  }
  if(mode!=='plan'&&mode!=='find'){setMode('find');setResults([]);}
  const nextMode=mode==='plan'?'plan':'find';
  const role=target==='to'?'to':'from';
  if(role==='to'){setTo(label);}else{setFrom(label);}
  const nextId=++pickSeqRef.current;
  setPlannerPicks(prev=>({...prev,[role]:{value:label,id:nextId}}));
  setPlannerStations(prev=>({...prev,[role]:label}));
  if(!picked.code){
   if(nextMode!=='plan')searchStations(picked.name);
   setError(`Selected "${picked.name}" (no station code detected). Choose a matching suggestion with a station code before searching trains.`);
  }
 };
 const consumePlannerPick=useCallback((role,id)=>{
  setPlannerPicks(prev=>prev[role]?.id===id?{...prev,[role]:null}:prev);
 },[]);
 const updatePlannerStation=useCallback((role,value)=>{
  const key=role==='to'?'to':'from';
  setPlannerStations(prev=>({...prev,[key]:value}));
  if(key==='to'){setTo(value);}else{setFrom(value);}
  setSelectedNearbyKey('');
  setError('');
 },[]);
 const clearError=useCallback(()=>setError(''),[]);

 useEffect(()=>{const t=String(initialTrain||'').trim();if(!t)return;onInitialTrainUsedRef.current?.();if(t===':picker')setMode('track');else track(t);},[initialTrain]);
 useEffect(()=>{const sharedTrain=getSharedTrainFromSearch(globalThis.location?.search||'');if(!sharedTrain||autoTrackedTrainRef.current===sharedTrain)return;autoTrackedTrainRef.current=sharedTrain;track(sharedTrain);},[]);
 return <div className="content live-hub"><div className="welcome"><div><h1>Plan your <em>journey.</em></h1><p>Choose stations and date, then build a trip from scheduled train services.</p></div></div><div className="hub-tabs"><button className={mode==='plan'?'active':''} onClick={()=>setMode('plan')}>Journey planner</button><button className={mode==='find'?'active':''} onClick={()=>{setMode('find');if(resultsMode!=='find')setResults([]);}}>Trains between stations</button><button className={mode==='track'?'active':''} onClick={()=>setMode('track')}>Spot your train</button><button className={mode==='station'?'active':''} onClick={()=>{setMode('station');if(resultsMode!=='station')setResults([]);}}>Station board</button></div>
 <NearbyStations mode={mode} selectedStationKey={selectedNearbyKey} onSelectStation={handleSelectNearbyStation}/>
 {error&&<div className="api-error"><TriangleAlert size={15}/> <span>{error}</span></div>}
 {mode==='plan'&&<JourneyPlanner onSave={onSave} stationPicks={plannerPicks} savedStations={plannerStations} onConsumeStationPick={consumePlannerPick} onStationChange={updatePlannerStation} onBeforeFind={clearError}/>}
 {mode==='find'&&<form className="search-form" onSubmit={search}><label>FROM<StationAutocomplete value={from} excludeCode={extractStationCode(to)} onChange={v=>{setFrom(v);setPlannerStations(prev=>({...prev,from:v}));setSelectedNearbyKey('');setError('');}} placeholder="Station name or code"/></label><ArrowRight size={16}/><label>TO<StationAutocomplete value={to} excludeCode={extractStationCode(from)} onChange={v=>{setTo(v);setPlannerStations(prev=>({...prev,to:v}));setSelectedNearbyKey('');setError('');}} placeholder="Station name or code"/></label><small className="station-hint">Pick a station suggestion to use its code.</small><label>DATE<input type="date" value={date} onChange={e=>setDate(e.target.value)}/></label>{date===getIstToday()&&<button type="button" className={`catchable-toggle ${onlyUpcoming?'is-active':''}`} aria-pressed={onlyUpcoming} disabled={busy} onClick={toggleFindUpcoming} title="Filter today's trains to departures after the current IST clock"><Clock3 size={14}/>{onlyUpcoming?`Catchable now (${getIstClock()})`:'All today trains'}</button>}<button className="primary-button" disabled={busy}>{busy?'Searching…':'Find trains'}</button></form>}
 {mode==='track'&&<form className="track-form" onSubmit={e=>{e.preventDefault();track(trainNo)}}><label>TRAIN NAME OR NUMBER<TrainInput placeholder="e.g. Tapaswini or 18451" value={trainNo} onValue={setTrainNo} required/></label><button className="primary-button" disabled={busy}>{busy?'Checking…':'Spot train'}</button>{results.length>0&&<button type="button" className="secondary-button" onClick={()=>setMode(resultsMode)}><ArrowLeft size={14}/> Back to results ({results.length})</button>}</form>}
 {mode==='station'&&<form className="track-form" onSubmit={stationBoard}><label>STATION CODE<StationAutocomplete value={station} onChange={v=>{setStation(v);setUnencodedStationInput('');setSelectedNearbyKey('');setError('');}} placeholder="e.g. NDLS"/></label><button className="primary-button" disabled={busy}>Show live board</button></form>}
 {busy&&<div className="loading-state">{searchNote||'Loading live rail data…'}</div>}
 {!busy&&mode==='find'&&searchNote&&<div className={`planner-message ${(connections.length>0||results.length>0)?'success':''}`}><span>{searchNote}</span>{emptyUpcoming&&<button type="button" className="show-all-today-btn" onClick={showAllTodayFromFind}>Show all today&apos;s trains</button>}</div>}
 {(mode==='find'||mode==='station')&&results.length>0&&<section className="results"><div className="panel-head"><div><span className="label">{mode==='station'?'LIVE STATION BOARD':'AVAILABLE SERVICES'}</span><h3>{results.length} trains found</h3></div><span className="live"><i/> NTES</span></div>{results.map((x,i)=><button type="button" className="train-result" key={x.train?.number||x.trainNumber||i} onClick={()=>track(x.train?.number||x.trainNumber)}><div><b>{x.from?.departure||x.live?.expectedDeparture||x.departure||'—'}</b><small>{x.from?.name||x.train?.number||x.trainNumber}</small></div><div className="result-line"><i/>─────────<i/></div><div><b>{x.to?.arrival||x.live?.expectedArrival||'—'}</b><small>{x.to?.name||x.live?.type||''}</small></div><div className="result-train"><b>{x.train?.number||x.trainNumber} · {x.train?.name||x.trainName}</b><small>{x.train?.type||''} {x.live?.delayMinutes?`· ${x.live.delayMinutes} min late`:''}</small></div></button>)}</section>}
 {mode==='find'&&connections.length>0&&<section className="results planner-results"><div className="panel-head"><div><span className="label">CONNECTING ROUTES{bestHub?` · ${onlyUpcoming&&date===getIstToday()?'EARLIEST':'MOST EFFICIENT'} VIA ${bestHub.code}`:''}</span><h3>{connections.length} itinerary option{connections.length===1?'':'s'}</h3></div><span className="live"><i/> NTES</span></div>{connections.map((option,oi)=><article className="route-option" key={oi}><div className="route-option-head"><div><b>{oi===0&&<span className="fastest-badge">{onlyUpcoming&&date===getIstToday()?'EARLIEST':'FASTEST'}</span>} {option.legs.length} trains · {option.legs.length-1} change{option.legs.length===2?'':'s'}{(option.hub?.name||option.transfers?.[0]?.station?.name)?` via ${option.hub?.name||option.transfers?.[0]?.station?.name}`:''}</b><small>{option.totalDurationMinutes?`${Math.floor(option.totalDurationMinutes/60)}h ${option.totalDurationMinutes%60}m total`:''}{option.effectiveArrivalClock?` · reaches ~${option.effectiveArrivalClock}`:''} {option.overallRisk&&option.overallRisk!=='unknown'?`· ${option.overallRisk} connection risk`:''}</small></div><button type="button" className="add-service" onClick={()=>{const selected=option.legs.map((x,i)=>({id:Date.now()+oi+i,from:x.from.name,fromCode:x.from.code,to:x.to.name,toCode:x.to.code,operator:x.train.type||x.train.category||'Indian Railways',train:x.train.number,trainName:x.train.name,departure:x.from.departure,arrival:x.to.arrival,delay:Number(x.expectedDelayMinutes||0),platform:'',travelDate:x.from.date||date,scheduledDay:0}));onSave(dateItinerary({source:selected[0].from,destination:selected.at(-1).to,date,legs:selected}))}}>Use itinerary <ArrowRight size={13}/></button></div><div className="route-option-legs">{option.legs.map((x,i)=><React.Fragment key={`${x.train.number}-${i}`}><button type="button" className="option-leg option-leg-btn" onClick={()=>track(x.train.number)}><span className="leg-index">{i+1}</span><div><b>{x.train.number} · {x.train.name}</b><small>{x.from.name} {x.from.departure}{x.expectedDelayMinutes>0&&x.from.expectedDeparture&&x.from.expectedDeparture!==x.from.departure?` (~${x.from.expectedDeparture})`:''} <ArrowRight size={11}/> {x.to.name} {x.to.arrival}{x.expectedDelayMinutes>0&&x.to.expectedArrival&&x.to.expectedArrival!==x.to.arrival?` (~${x.to.expectedArrival})`:''}</small></div><span className="option-delay">{x.expectedDelayMinutes>0?`+${x.expectedDelayMinutes}m late`:(x.delayKnown?'On time':'Delay n/a')}</span></button>{option.transfers?.[i]&&<div className="connection-info"><span>↳ Change at {option.transfers[i].station?.name} ({option.transfers[i].station?.code})</span><b>{option.transfers[i].waitMinutes} min connection{option.transfers[i].delayDependent?' (if delay holds)':''} · {option.transfers[i].risk} · {option.transfers[i].connectionProbability??'—'}% estimated</b></div>}</React.Fragment>)}</div></article>)}</section>}
 {mode==='track'&&selected&&<SpotTrainView inline key={attempt} initialTrain={selected} activeJourney={activeJourney} onSave={onSave} onNotify={onNotify}/>}
 </div>
}
