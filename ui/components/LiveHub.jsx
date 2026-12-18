import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, TriangleAlert } from 'lucide-react';
import JourneyPlanner from './JourneyPlanner.jsx';
import NearbyStations from './NearbyStations.jsx';
import LiveTrackView from './LiveTrackView.jsx';
import { apiErrorMessage, apiFetch } from '../services/api.js';
import { extractStationCode, getStationSelectionKey } from '../services/location.js';
import { cancelDeviceNotification, NOTIFICATION_CHANNELS, scheduleDeviceNotification, shareContent } from '../platform/native.js';

const LIVE_POLL_MS = 5 * 60 * 1000;

function parseClockMinutes(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  const match = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }
  return { hours, minutes, totalMinutes: hours * 60 + minutes };
}

function parseIsoDateParts(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day };
}

function hhmm(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '00:00';
  const raw = String(value).trim();
  if (!raw) return '00:00';

  const plain = parseClockMinutes(raw);
  if (plain) {
    return `${String(plain.hours).padStart(2, '0')}:${String(plain.minutes).padStart(2, '0')}`;
  }

  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}/.test(raw)) {
    if (/Z$/i.test(raw)) {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) {
        return `${String(parsed.getHours()).padStart(2, '0')}:${String(parsed.getMinutes()).padStart(2, '0')}`;
      }
    }
    const isoTimeMatch = raw.match(/[T\s](\d{1,2}):(\d{2})/);
    if (isoTimeMatch) {
      const h = Number(isoTimeMatch[1]);
      const m = Number(isoTimeMatch[2]);
      if (Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      }
    }
  }

  const embedded = raw.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\b/);
  if (embedded) {
    const h = Number(embedded[1]);
    const m = Number(embedded[2]);
    if (Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
  }

  return '00:00';
}

function resolveAlarmEtaDate({ eta, stop, route = [], stopIndex = -1, journeyDate = '' }) {
  if (typeof eta !== 'string' || !eta.trim()) return null;
  const rawEta = eta.trim();

  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}/.test(rawEta)) {
    const parsed = new Date(rawEta);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const etaClock = parseClockMinutes(rawEta);
  if (!etaClock) return null;

  const explicitStopDate = parseIsoDateParts(stop?.date || stop?.arrivalDate);
  if (explicitStopDate) {
    return new Date(
      explicitStopDate.year,
      explicitStopDate.month - 1,
      explicitStopDate.day,
      etaClock.hours,
      etaClock.minutes,
      0,
      0
    );
  }

  const baseDateParts =
    parseIsoDateParts(journeyDate) ||
    parseIsoDateParts(new Date().toISOString().slice(0, 10));

  let dayOffset = 0;
  const startDay = Number(route[0]?.day);
  const stopDay = Number(stop?.day);
  if (stop?.day != null && Number.isFinite(stopDay)) {
    dayOffset = Number.isFinite(startDay) ? Math.max(0, stopDay - startDay) : Math.max(0, stopDay);
  } else if (Array.isArray(route) && route.length > 0) {
    const targetIdx = stopIndex >= 0 ? stopIndex : route.length - 1;
    let prevMins = null;
    for (let i = 0; i <= targetIdx && i < route.length; i += 1) {
      const s = route[i];
      const candidates =
        i === 0
          ? [s?.scheduledDeparture || s?.expectedDeparture || s?.scheduledArrival || s?.expectedArrival]
          : i === targetIdx
            ? [s?.scheduledArrival || rawEta]
            : [s?.scheduledArrival || s?.expectedArrival, s?.scheduledDeparture || s?.expectedDeparture];

      for (const candidate of candidates) {
        const parsed = parseClockMinutes(candidate);
        if (!parsed) continue;
        if (prevMins !== null && parsed.totalMinutes < prevMins) {
          dayOffset += 1;
        }
        prevMins = parsed.totalMinutes;
      }
    }
  }

  if (stop?.expectedArrival && rawEta === stop.expectedArrival.trim() && stop?.scheduledArrival) {
    const schedClock = parseClockMinutes(stop.scheduledArrival);
    if (schedClock && etaClock.totalMinutes < schedClock.totalMinutes) {
      dayOffset += 1;
    }
  }

  return new Date(
    baseDateParts.year,
    baseDateParts.month - 1,
    baseDateParts.day + dayOffset,
    etaClock.hours,
    etaClock.minutes,
    0,
    0
  );
}

function getSharedTrainFromSearch(search) {
  if (typeof search !== 'string' || !search) return '';
  const raw = new URLSearchParams(search).get('train');
  if (!raw) return '';
  const trimmed = raw.trim();
  return /^[0-9A-Za-z\s_/-]{1,20}$/.test(trimmed) ? trimmed : '';
}

function getAlarmNotificationId(train, stopCode) {
  const key = `${train}-${stopCode}`;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
  }
  return (hash >>> 0) % 2147483647 + 1;
}

export default function LiveHub({onSave,onOpenSpotTrain,initialSearch='',onInitialSearchUsed,initialTrain='',onInitialTrainUsed}){
 const [mode,setMode]=useState('find'),[resultsMode,setResultsMode]=useState('find'),[from,setFrom]=useState(''),[to,setTo]=useState(''),[date,setDate]=useState(new Date().toISOString().slice(0,10)),[trainNo,setTrainNo]=useState(''),[station,setStation]=useState(''),[options,setOptions]=useState([]),[results,setResults]=useState([]),[connections,setConnections]=useState([]),[bestHub,setBestHub]=useState(null),[searchNote,setSearchNote]=useState(''),[live,setLive]=useState(null),[schedule,setSchedule]=useState(null),[error,setErrorMessage]=useState(''),[feedbackVersion,setFeedbackVersion]=useState(0),[busy,setBusy]=useState(false),[selected,setSelected]=useState(''),[alarmStop,setAlarmStop]=useState(''),[alarmMinutes,setAlarmMinutes]=useState(15),[alarmArmed,setAlarmArmed]=useState(false),[selectedNearbyKey,setSelectedNearbyKey]=useState(''),[plannerPicks,setPlannerPicks]=useState({from:null,to:null}),[plannerStations,setPlannerStations]=useState({from:'',to:''}),[unencodedStationInput,setUnencodedStationInput]=useState('');
 const setError=message=>{setErrorMessage(message);if(message)setFeedbackVersion(version=>version+1)};
 const autoTrackedTrainRef=useRef('');
 const pickSeqRef=useRef(0);
 const liveDetailRef=useRef(null);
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
 const search=async e=>{
  e.preventDefault();
  const a=extractStationCode(from),b=extractStationCode(to);
  if(!a||!b){
   const missing=!a&&from.trim()?from.trim():(!b&&to.trim()?to.trim():'');
   return setError(missing?`"${missing}" does not have a supported station code yet. Choose a matching station from the suggestions.`:'Choose both stations from the suggestions to use their station codes.');
  }
  setBusy(true);
  setError('');
  setSearchNote('');
  setResults([]);
  setConnections([]);
  setBestHub(null);
  setResultsMode('find');
  try{
   const r=await apiFetch(`/api/trains/between/${encodeURIComponent(a)}/${encodeURIComponent(b)}?date=${date}&live=true`);
   const j=await r.json().catch(()=>({}));
   if(!r.ok)throw Error(apiErrorMessage(j,r.status));
   const directTrains=j.data?.trains||j.trains||[];
   if(directTrains.length>0){
    setResults(directTrains);
    return;
   }
   setSearchNote('No direct trains found — searching fastest connecting routes…');
   const pr=await apiFetch('/api/journeys/plan',{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({stops:[a,b],date,maxTransfers:2,minTransfers:0,minTransferMinutes:15,maxItineraries:12})
   });
   const pj=await pr.json().catch(()=>({}));
   if(!pr.ok)throw Error(apiErrorMessage(pj,pr.status));
   const plan=pj.data?.segments?.[0]?.plan;
   const planDirect=plan?.direct||[];
   const planConnections=(plan?.itineraries||[]).map(x=>({...x,kind:'connection'}));
   if(planConnections.length>0){
    planConnections.sort((x,y)=>(x.totalDurationMinutes||99999)-(y.totalDurationMinutes||99999));
    const computedBestHub=plan?.bestHub||planConnections[0]?.hub||planConnections[0]?.transfers?.[0]?.station||null;
    setConnections(planConnections);
    setBestHub(computedBestHub);
    setSearchNote(computedBestHub?`No direct trains found — showing fastest X → Y → Z connections via ${computedBestHub.name} (${computedBestHub.code}).`:'No direct trains found — showing connecting routes.');
   }else if(planDirect.length>0){
    setResults(planDirect);
    setSearchNote('');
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
 const track=async n=>{
  const train=String(n||'').trim();
  if(!train)return;
  if(typeof onOpenSpotTrain==='function'){
   onOpenSpotTrain(train);
   return;
  }
  setMode('track');
  if(train!==selected){setAlarmStop('');setAlarmArmed(false);}
  setSelected(train);
  setTrainNo(train);
  setLive(null);
  setSchedule(null);
  setBusy(true);
  setError('');
  try{
   const [lr,sr]=await Promise.all([
    apiFetch(`/api/trains/${encodeURIComponent(train)}/live`).then(async r=>({ok:r.ok,status:r.status,body:await r.json().catch(()=>({}))})),
    apiFetch(`/api/trains/${encodeURIComponent(train)}/schedule`).then(async r=>({ok:r.ok,status:r.status,body:await r.json().catch(()=>({}))}))
   ]);
   const liveData=lr.ok?(lr.body.data??lr.body):null;
   const schedData=sr.ok?(sr.body.data??sr.body):null;
   setLive(liveData);
   setSchedule(schedData);
   if(!lr.ok&&!sr.ok){
    setError(apiErrorMessage(lr.body,lr.status)||apiErrorMessage(sr.body,sr.status));
   }else if(!lr.ok){
    setError(`${apiErrorMessage(lr.body,lr.status)} Showing scheduled route below.`);
   }
   requestAnimationFrame(()=>liveDetailRef.current?.scrollIntoView({behavior:'smooth',block:'start'}));
  }catch(e){
   setError(e.message||'Could not load live train status.');
  }finally{
   setBusy(false);
  }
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

 const [refreshingLive,setRefreshingLive]=useState(false);
 const refreshLive=async()=>{
  if(!selected)return;
  setRefreshingLive(true);
  setError('');
  try{
   const r=await apiFetch(`/api/trains/${encodeURIComponent(selected)}/live?authoritative=true`);
   const body=await r.json().catch(()=>({}));
   if(!r.ok)throw Error(apiErrorMessage(body,r.status));
   setLive(body.data??body);
  }catch(e){
   setError(e.message||'Could not refresh live train status.');
  }finally{
   setRefreshingLive(false);
  }
 };
 const share=async()=>{const url=new URL(location.href);url.searchParams.set('train',selected);try{await shareContent({title:'Train status on RailRelay',text:`Track train ${selected} on RailRelay`,url:url.toString()});setError('Train status shared.')}catch(e){setError(e.message)}};
 const detail=live||schedule;
 const route=live?.route||schedule?.route||[];const current=live?.currentLocation||{};
 const stopCode=s=>s?.stationCode||s?.station?.code||'';
 const stopName=s=>s?.stationName||s?.station?.name||stopCode(s)||'Station';
 const stopTimeRaw=s=>s?.actualArrival||s?.expectedArrival||s?.scheduledArrival||s?.scheduledDeparture||s?.arrival||s?.departure||'';
 const cancelAlarm=async()=>{if(!selected||!alarmStop){setError('No active destination reminder to cancel.');return;}const stop=route.find(s=>stopCode(s)===alarmStop);try{await cancelDeviceNotification(getAlarmNotificationId(selected,alarmStop));setAlarmArmed(false);setError(stop?`Reminder cancelled for ${stopName(stop)}.`:'Destination reminder cancelled.');}catch(e){setError(e.message||'Could not cancel destination reminder.');}};
 const alarm=async()=>{if(!alarmStop)return setError('Choose a stop for the reminder.');const stopIndex=route.findIndex(s=>stopCode(s)===alarmStop);const stop=stopIndex>=0?route[stopIndex]:null,eta=stop?.expectedArrival||stop?.scheduledArrival||stop?.arrival;if(!stop||!eta)return setError('No arrival estimate is available for this stop yet.');const etaDate=resolveAlarmEtaDate({eta,stop,route,stopIndex,journeyDate:live?.startDate||date});if(!etaDate)return setError('No valid arrival estimate is available for this stop yet.');const at=new Date(etaDate.getTime()-alarmMinutes*60000);try{await scheduleDeviceNotification({id:getAlarmNotificationId(selected,alarmStop),title:'Your train is approaching',body:`${stopName(stop)} is about ${alarmMinutes} minutes away.`,at,channelId:NOTIFICATION_CHANNELS.STATION_ALARMS,extra:{kind:'station-alarm',targetTab:'explore',mode:'track',train:selected,stopCode:alarmStop,stopName:stopName(stop)}});setAlarmArmed(true);setError(`Reminder scheduled for ${stopName(stop)}.`)}catch(e){setError(e.message)}};
 useEffect(()=>{const t=String(initialTrain||'').trim();if(!t)return;onInitialTrainUsedRef.current?.();track(t);},[initialTrain]);
 useEffect(()=>{const sharedTrain=getSharedTrainFromSearch(globalThis.location?.search||'');if(!sharedTrain||autoTrackedTrainRef.current===sharedTrain)return;autoTrackedTrainRef.current=sharedTrain;track(sharedTrain);},[]);
 useEffect(()=>{if(!selected||mode!=='track')return;const id=setInterval(async()=>{if(document.visibilityState!=='visible')return;try{const r=await apiFetch(`/api/trains/${encodeURIComponent(selected)}/live?authoritative=true`),j=await r.json();if(r.ok)setLive(j.data??j)}catch{}},LIVE_POLL_MS);return()=>clearInterval(id)},[selected,mode]);
 useEffect(()=>{if(!alarmStop&&route.length)setAlarmStop(stopCode(route.at(-1))||'')},[route,alarmStop]);
 useEffect(()=>{setAlarmArmed(false)},[selected,alarmStop,alarmMinutes]);
 const trackOnDashboard=()=>{if(!detail||route.length<2)return;const first=route[0],last=route.at(-1);onSave({source:stopName(first),destination:stopName(last),date:live?.startDate||date,legs:[{id:Date.now(),from:stopName(first),fromCode:stopCode(first),stationFromCode:stopCode(first),to:stopName(last),toCode:stopCode(last),stationToCode:stopCode(last),operator:detail.train?.type||'Indian Railways',train:live?.trainNumber||detail.train?.number||selected,trainName:live?.trainName||detail.train?.name||'',departure:hhmm(first.scheduledDeparture||first.expectedDeparture||first.departure),arrival:hhmm(last.scheduledArrival||last.expectedArrival||last.arrival),delay:Number(live?.delayMinutes||0),platform:last.platform||first.platform||''}]});};
 return <div className="content live-hub"><div className="welcome"><div><div className="eyebrow">INDIAN RAILWAYS <span>·</span> POWERED BY RAILRADAR</div><h1>Plan your <em>journey.</em></h1><p>Choose stations and date, then build a trip from scheduled train services.</p></div></div><div className="hub-tabs"><button className={mode==='plan'?'active':''} onClick={()=>setMode('plan')}>Journey planner</button><button className={mode==='find'?'active':''} onClick={()=>{setMode('find');if(resultsMode!=='find')setResults([]);}}>Trains between stations</button><button className={mode==='track'?'active':''} onClick={()=>setMode('track')}>Spot your train</button><button className={mode==='station'?'active':''} onClick={()=>{setMode('station');if(resultsMode!=='station')setResults([]);}}>Station board</button></div>
 <NearbyStations mode={mode} selectedStationKey={selectedNearbyKey} onSelectStation={handleSelectNearbyStation}/>
 {error&&<div className="api-error"><TriangleAlert size={15}/> <span>{error}</span></div>}
 {mode==='plan'&&<JourneyPlanner onSave={onSave} stationPicks={plannerPicks} savedStations={plannerStations} onConsumeStationPick={consumePlannerPick} onStationChange={updatePlannerStation} onBeforeFind={clearError}/>}
 {mode==='find'&&<form className="search-form" onSubmit={search}><label>FROM<input value={from} onChange={e=>{const v=e.target.value;setFrom(v);setPlannerStations(prev=>({...prev,from:v}));setSelectedNearbyKey('');setError('');searchStations(v)}} placeholder="Station name or code" list="stations"/><small>Pick a station suggestion to use its code.</small></label><ArrowRight size={16}/><label>TO<input value={to} onChange={e=>{const v=e.target.value;setTo(v);setPlannerStations(prev=>({...prev,to:v}));setSelectedNearbyKey('');setError('');searchStations(v)}} placeholder="Station name or code" list="stations"/><datalist id="stations">{options.map(s=><option key={s.code} value={`${s.code} · ${s.name}`}/>)}</datalist></label><label>DATE<input type="date" value={date} onChange={e=>setDate(e.target.value)}/></label><button className="primary-button" disabled={busy}>{busy?'Searching…':'Find trains'}</button></form>}
 {mode==='track'&&<form className="track-form" onSubmit={e=>{e.preventDefault();track(trainNo)}}><label>TRAIN NUMBER<input inputMode="numeric" placeholder="e.g. 12919 or 7-SPL 1" value={trainNo} onChange={e=>setTrainNo(e.target.value.replace(/[^0-9A-Za-z\s_\/-]/g,'').slice(0,20))}/></label><button className="primary-button" disabled={busy}>{busy?'Checking…':'Spot train'}</button>{results.length>0&&<button type="button" className="secondary-button" onClick={()=>setMode(resultsMode)}><ArrowLeft size={14}/> Back to results ({results.length})</button>}{selected&&<button type="button" className="secondary-button" onClick={share}>Share status</button>}</form>}
 {mode==='station'&&<form className="track-form" onSubmit={stationBoard}><label>STATION CODE<input value={station} onChange={e=>{setStation(e.target.value);setUnencodedStationInput('');setSelectedNearbyKey('');setError('');searchStations(e.target.value)}} placeholder="e.g. NDLS" list="stations"/></label><button className="primary-button" disabled={busy}>Show live board</button></form>}
 {busy&&<div className="loading-state">{searchNote||'Loading live rail data…'}</div>}
 {!busy&&mode==='find'&&searchNote&&<div className={`planner-message ${connections.length>0?'success':''}`}>{searchNote}</div>}
 {(mode==='find'||mode==='station')&&results.length>0&&<section className="results"><div className="panel-head"><div><span className="label">{mode==='station'?'LIVE STATION BOARD':'AVAILABLE SERVICES'}</span><h3>{results.length} trains found</h3></div><span className="live"><i/> RAILRADAR</span></div>{results.map((x,i)=><button type="button" className="train-result" key={x.train?.number||x.trainNumber||i} onClick={()=>track(x.train?.number||x.trainNumber)}><div><b>{x.from?.departure||x.live?.expectedDeparture||x.departure||'—'}</b><small>{x.from?.name||x.train?.number||x.trainNumber}</small></div><div className="result-line"><i/>─────────<i/></div><div><b>{x.to?.arrival||x.live?.expectedArrival||'—'}</b><small>{x.to?.name||x.live?.type||''}</small></div><div className="result-train"><b>{x.train?.number||x.trainNumber} · {x.train?.name||x.trainName}</b><small>{x.train?.type||''} {x.live?.delayMinutes?`· ${x.live.delayMinutes} min late`:''}</small></div></button>)}</section>}
 {mode==='find'&&connections.length>0&&<section className="results planner-results"><div className="panel-head"><div><span className="label">CONNECTING ROUTES{bestHub?` · MOST EFFICIENT VIA ${bestHub.code}`:''}</span><h3>{connections.length} itinerary option{connections.length===1?'':'s'}</h3></div><span className="live"><i/> RAILRADAR</span></div>{connections.map((option,oi)=><article className="route-option" key={oi}><div className="route-option-head"><div><b>{oi===0&&<span className="fastest-badge">FASTEST</span>} {option.legs.length} trains · {option.legs.length-1} change{option.legs.length===2?'':'s'}{(option.hub?.name||option.transfers?.[0]?.station?.name)?` via ${option.hub?.name||option.transfers?.[0]?.station?.name}`:''}</b><small>{option.totalDurationMinutes?`${Math.floor(option.totalDurationMinutes/60)}h ${option.totalDurationMinutes%60}m total`:''} {option.overallRisk&&option.overallRisk!=='unknown'?`· ${option.overallRisk} connection risk`:''}</small></div><button type="button" className="add-service" onClick={()=>{const selected=option.legs.map((x,i)=>({id:Date.now()+oi+i,from:x.from.name,fromCode:x.from.code,to:x.to.name,toCode:x.to.code,operator:x.train.type||x.train.category||'Indian Railways',train:x.train.number,trainName:x.train.name,departure:x.from.departure,arrival:x.to.arrival,delay:Number(x.expectedDelayMinutes||0),platform:'',travelDate:x.from.date||date,scheduledDay:0}));onSave({source:selected[0].from,destination:selected.at(-1).to,date,legs:selected})}}>Use itinerary <ArrowRight size={13}/></button></div><div className="route-option-legs">{option.legs.map((x,i)=><React.Fragment key={`${x.train.number}-${i}`}><button type="button" className="option-leg option-leg-btn" onClick={()=>track(x.train.number)}><span className="leg-index">{i+1}</span><div><b>{x.train.number} · {x.train.name}</b><small>{x.from.name} {x.from.departure} <ArrowRight size={11}/> {x.to.name} {x.to.arrival}</small></div><span className="option-delay">{x.expectedDelayMinutes?`+${x.expectedDelayMinutes}m`:'Delay n/a'}</span></button>{option.transfers?.[i]&&<div className="connection-info"><span>↳ Change at {option.transfers[i].station?.name} ({option.transfers[i].station?.code})</span><b>{option.transfers[i].waitMinutes} min connection · {option.transfers[i].risk} · {option.transfers[i].connectionProbability??'—'}% estimated</b></div>}</React.Fragment>)}</div></article>)}</section>}
 {mode==='track'&&detail&&<LiveTrackView selected={selected} live={live} schedule={schedule} date={date} refreshing={refreshingLive} onRefresh={refreshLive} onTrackOnDashboard={trackOnDashboard} onShare={share} alarmStop={alarmStop} setAlarmStop={setAlarmStop} alarmMinutes={alarmMinutes} setAlarmMinutes={setAlarmMinutes} alarmArmed={alarmArmed} onSetAlarm={alarm} onCancelAlarm={cancelAlarm} panelRef={liveDetailRef}/>}
 </div>
}
