import TrainInput from './TrainInput.jsx';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Building2, ChevronRight, History, Search, Snowflake, TrainFront, TriangleAlert, X } from 'lucide-react';
import JourneyPlanner from './JourneyPlanner.jsx';
import NearbyStations from './NearbyStations.jsx';
import SpotTrainView, { MAX_SPOT_HISTORY, removeSpotHistoryItem, SPOT_HISTORY_KEY } from './SpotTrainView.jsx';
import StationAutocomplete from './StationAutocomplete.jsx';
import { apiErrorMessage, apiFetch } from '../services/api.js';
import { extractStationCode, getStationSelectionKey } from '../services/location.js';
import { usePersistentState } from '../hooks/usePersistentState.js';


function boardDelay(scheduled, expected, reported) {
 const clock = value => {
  const match = String(value || '').match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  return match ? Number(match[1])*60 + Number(match[2]) : null;
 };
 const actual = clock(expected);
 const planned = clock(scheduled);
 if (actual === null) return null;
 if (Number.isFinite(reported)) return Math.max(0, reported);
 if (planned === null) return null;
 const difference = actual - planned;
 return Math.max(0, difference < -720 ? difference + 1440 : difference);
}

function boardTime(value) {
 const raw=String(value||'').trim();
 if(raw==='SRC')return 'Origin';
 if(['DST','DEST','TER'].includes(raw))return 'Terminus';
 return raw||'—';
}

function getSharedTrainFromSearch(search) {
  if (typeof search !== 'string' || !search) return '';
  const raw = new URLSearchParams(search).get('train');
  if (!raw) return '';
  const trimmed = raw.trim();
  return /^[0-9A-Za-z\s_/-]{1,20}$/.test(trimmed) ? trimmed : '';
}

export default function LiveHub({plannerOnly=false,onSave,onNotify,activeJourney,initialSearch='',onInitialSearchUsed,initialTrain='',onInitialTrainUsed,onOpenSpotTrain,onOpenExploreMode}){
 const [attempt,setAttempt]=useState(0);
 const [spotHistory,setSpotHistory]=usePersistentState(SPOT_HISTORY_KEY,[]);
 const [mode,setMode]=useState(plannerOnly?'plan':'track'),[trainNo,setTrainNo]=useState(''),[station,setStation]=useState(''),[results,setResults]=useState([]),[error,setErrorMessage]=useState(''),[feedbackVersion,setFeedbackVersion]=useState(0),[busy,setBusy]=useState(false),[selected,setSelected]=useState(''),[selectedNearbyKey,setSelectedNearbyKey]=useState(''),[plannerPicks,setPlannerPicks]=useState({from:null,to:null}),[plannerStations,setPlannerStations]=useState({from:'',to:''}),[unencodedStationInput,setUnencodedStationInput]=useState('');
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
 useEffect(()=>{
  const query=String(initialSearch||'').trim();
  if(!query)return;
  setMode('plan');
  setPlannerStations(prev=>({...prev,from:query}));
  setSelectedNearbyKey('');
  setError('');
  onInitialSearchUsedRef.current?.();
 },[initialSearch]);
 const boardRequest=useRef(0);
 const [boardLabel,setBoardLabel]=useState('');
 const closeBoard=()=>{
  boardRequest.current++;
  setBusy(false);
  setResults([]);
  setBoardLabel('');
  setSelectedNearbyKey('');
  setError('');
  if(plannerOnly)setMode('plan');
 };
 const track=n=>{
  const train=String(n||'').trim();
  if(!train)return;
  if(onOpenSpotTrain){onOpenSpotTrain(train);return;}
  setMode('track');
  setTrainNo(train);
  setSelected(train);
  setAttempt(value=>value+1);
  setError('');
 };
 const loadStationBoard=async input=>{const trimmed=String(input||'').trim();const blockedUnencoded=unencodedStationInput&&trimmed===unencodedStationInput;const code=blockedUnencoded?'':extractStationCode(trimmed,{allowLowercase:true});if(!code){setError(trimmed?`"${trimmed}" does not have a supported station code yet. Pick a station from the suggestions or enter a station code (e.g. NDLS).`:'Enter or select a valid station code to view its live board.');return;}
  const id=++boardRequest.current;
  setBoardLabel(trimmed);
  setResults([]);
  setBusy(true);
  setError('');
  try{
   const response=await apiFetch(`/api/stations/${encodeURIComponent(code)}/live?hours=4`);
   const body=await response.json().catch(()=>({}));
   if(id!==boardRequest.current)return;
   if(!response.ok)throw Error(apiErrorMessage(body,response.status));
   setResults((body.data??body).trains||[]);
  }catch(err){
   if(id===boardRequest.current)setError(err.message);
  }finally{
   if(id===boardRequest.current)setBusy(false);
  }
 };
 const stationBoard=async e=>{e.preventDefault();await loadStationBoard(station);};
 const handleSelectNearbyStation=(picked,target='from')=>{
  if(!picked)return;
  const label=picked.code?`${picked.code} · ${picked.name}`:picked.name;
  setSelectedNearbyKey(getStationSelectionKey(picked));
  setError('');
  if(target==='board'){
   closeBoard();
   setSelectedNearbyKey(getStationSelectionKey(picked));
   setMode('station');
   setStation(label);
   if(picked.code){setUnencodedStationInput('');loadStationBoard(label);}
   else{setUnencodedStationInput(picked.name);setError(`"${picked.name}" has no supported station code yet. Pick a matching station code from the suggestions to load its live board.`);}
   return;
  }
  if(mode!=='plan'){closeBoard();setSelectedNearbyKey(getStationSelectionKey(picked));setMode('plan');}
  const role=target==='to'?'to':'from';
  const nextId=++pickSeqRef.current;
  setPlannerPicks(prev=>({...prev,[role]:{value:label,id:nextId}}));
  setPlannerStations(prev=>({...prev,[role]:label}));
  if(!picked.code){
   setError(`Selected "${picked.name}" (no station code detected). Choose a matching suggestion with a station code before searching trains.`);
  }
 };
 const consumePlannerPick=useCallback((role,id)=>{
  setPlannerPicks(prev=>prev[role]?.id===id?{...prev,[role]:null}:prev);
 },[]);
 const updatePlannerStation=useCallback((role,value)=>{
  const key=role==='to'?'to':'from';
  setPlannerStations(prev=>({...prev,[key]:value}));
  setSelectedNearbyKey('');
  setError('');
 },[]);
 const clearError=useCallback(()=>setError(''),[]);

 useEffect(()=>{const t=String(initialTrain||'').trim();if(!t)return;onInitialTrainUsedRef.current?.();if(t===':picker')setMode('track');else if(t===':station')setMode('station');else track(t);},[initialTrain]);
 useEffect(()=>{if(plannerOnly)return;const sharedTrain=getSharedTrainFromSearch(globalThis.location?.search||'');if(!sharedTrain||autoTrackedTrainRef.current===sharedTrain)return;autoTrackedTrainRef.current=sharedTrain;track(sharedTrain);},[]);
 return <div className={`content live-hub${plannerOnly?' live-hub-planner':''}`}>
 {plannerOnly&&<>
  <header className="planner-mobile-hero">
   <div className="planner-hero-copy">
    <h1>Plan your <em>journey.</em></h1>
    <p>Choose stations and date, then build a trip from scheduled winter train services.</p>
    <span className="planner-hero-badge"><Snowflake size={13} aria-hidden="true"/><span>NTES Live · Winter &amp; Fog Schedule</span></span>
   </div>
  </header>
  <div className="planner-mobile-tabs" role="navigation" aria-label="Journey planner shortcuts">
   <button type="button" className="planner-pill-tab is-active" aria-current="page"><span className="planner-pill-dot" aria-hidden="true"/><span>Journey planner</span></button>
   <button type="button" className="planner-pill-tab" onClick={()=>onOpenSpotTrain?.('')}><span>Spot your train</span></button>
   <button type="button" className="planner-pill-tab" onClick={()=>onOpenExploreMode?.('station')}><span>Station board</span></button>
  </div>
 </>}
 {!plannerOnly&&<header className="explore-mobile-hero" aria-hidden="true"/>}
 <div className={plannerOnly?'planner-mobile-body':'explore-mobile-body'}>
 {!plannerOnly&&<div className="hub-tabs" role="group" aria-label="Search tools" style={{'--hub-index':mode==='station'?1:0}}>
  <span className="hub-tabs-indicator" aria-hidden="true"/>
  <button type="button" className={mode==='track'?'active':''} aria-pressed={mode==='track'} onClick={()=>{setMode('track');setError('');}}><TrainFront size={15} aria-hidden="true"/>Spot your train</button>
  <button type="button" className={mode==='station'?'active':''} aria-pressed={mode==='station'} onClick={()=>{setMode('station');setError('');}}><Building2 size={15} aria-hidden="true"/>Station board</button>
 </div>}
 {(plannerOnly||mode==='station')&&<NearbyStations mode={plannerOnly?'plan':mode} selectedStationKey={selectedNearbyKey} onSelectStation={handleSelectNearbyStation}/>}
 {plannerOnly&&<JourneyPlanner onSave={onSave} stationPicks={plannerPicks} savedStations={plannerStations} onConsumeStationPick={consumePlannerPick} onStationChange={updatePlannerStation} onBeforeFind={clearError}/>}
 {error&&<div className="api-error"><TriangleAlert size={15}/> <span>{error}</span></div>}

 {mode==='track'&&<form className="track-form" onSubmit={e=>{e.preventDefault();track(trainNo)}}><label><span className="track-field-label">TRAIN NAME OR NUMBER</span><span className="track-input-wrap"><Search size={18} className="track-input-icon" aria-hidden="true"/><TrainInput placeholder="e.g. Tapaswini or 18451" value={trainNo} onValue={setTrainNo} required/></span></label><button className="primary-button" disabled={busy}><TrainFront size={18} className="track-cta-icon" aria-hidden="true"/><span>{busy?'Checking…':'Spot train'}</span></button></form>}
 {!plannerOnly&&mode==='track'&&Array.isArray(spotHistory)&&spotHistory.length>0&&<section className="spot-history live-hub-spot-history" aria-label="Recent spotted trains">
  <div className="spot-history-head">
   <span className="spot-history-title"><History size={14} aria-hidden="true"/> Recent trains</span>
   <button type="button" className="spot-history-clear" onClick={()=>setSpotHistory([])}>Clear</button>
  </div>
  <ul className="spot-history-list">
   {spotHistory.slice(0,MAX_SPOT_HISTORY).map(item=><li key={item.train} className="spot-history-item">
    <button type="button" className="spot-history-btn" onClick={()=>track(item.train)} disabled={busy}>
     <span className="spot-history-badge">{item.train}</span>
     <span className="spot-history-meta">
      <b>{item.trainName||`Train ${item.train}`}</b>
      <small>{item.from&&item.to?`${item.from} → ${item.to}`:'View live running status'}</small>
     </span>
     <ChevronRight size={15} className="spot-history-arrow" aria-hidden="true"/>
    </button>
    <button type="button" className="spot-history-remove" onClick={()=>setSpotHistory(prev=>removeSpotHistoryItem(prev,item.train))} aria-label={`Remove train ${item.train} from recent history`} title="Remove from history"><X size={14} aria-hidden="true"/></button>
   </li>)}
  </ul>
 </section>}
 {!plannerOnly&&mode==='station'&&!boardLabel&&<form className="track-form" onSubmit={stationBoard}><label>STATION CODE<StationAutocomplete value={station} onChange={v=>{setStation(v);setUnencodedStationInput('');setSelectedNearbyKey('');setError('');}} placeholder="e.g. NDLS"/></label><button className="primary-button" disabled={busy}>Show live board</button></form>}
 {mode==='station'&&boardLabel&&<div className="nearby-board-heading">
  <strong>Live board · {boardLabel}</strong>
  <button type="button" className="secondary-button" onClick={closeBoard}>{plannerOnly?'Close board':'Change station'}</button>
 </div>}
 {mode==='station'&&boardLabel&&!busy&&!error&&!results.length&&<p role="status">No trains listed for the next 4 hours.</p>}
 {busy&&<div className="loading-state">Loading live rail data…</div>}
 {mode==='station'&&results.length>0&&<section className="results station-times">
  <div className="panel-head"><strong>{results.length} trains · Next 4 hours</strong><span className="label">IST · NTES</span></div>
  {results.map((x,i)=>{
   const number=x.train?.number||x.trainNumber;
   const live=x.live||{};
   const arrival=boardDelay(live.scheduledArrival,live.expectedArrival,live.delayArrival);
   const departure=boardDelay(live.scheduledDeparture,live.expectedDeparture,live.delayDeparture);
   return <button type="button" className="train-result board-service" key={number||i} onClick={()=>track(number)}>
    <span className="board-name">
     <span className="board-title"><b>{number} · {x.train?.name||x.trainName}</b>
      {arrival>0&&<span className="board-delay">{arrival} min late</span>}
     </span>
     <small>{live.platform?'PF '+live.platform:'Platform pending'}</small>
    </span>
    <span className="board-grid">
     <span/><span>Scheduled</span><span>Expected</span>
     <span>Arrival</span><time>{boardTime(live.scheduledArrival)}</time><time className={arrival>0 ? 'is-late' : undefined}>{boardTime(live.expectedArrival)}</time>
     <span>Departure</span><time>{boardTime(live.scheduledDeparture)}</time><time className={departure>0 ? 'is-late' : undefined}>{boardTime(live.expectedDeparture)}</time>
    </span>
   </button>;
  })}
 </section>}

 {!onOpenSpotTrain&&mode==='track'&&selected&&<SpotTrainView inline key={attempt} initialTrain={selected} activeJourney={activeJourney} onSave={onSave} onNotify={onNotify}/>}
 </div>
 </div>
}
