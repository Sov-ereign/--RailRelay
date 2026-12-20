import '../journey.css';
import TrainInput from './TrainInput.jsx';
import React, { useEffect, useState } from 'react';
import { ArrowRight, Clock3, History, Plus, RefreshCw, Search, Settings2, SlidersHorizontal, TrainFront, Trash2 } from 'lucide-react';
import RiskPanel from './RiskPanel.jsx';
import JourneyEditor from './JourneyEditor.jsx';
import FogReroutePanel from './FogReroutePanel.jsx';
import WeatherDashboard from './WeatherDashboard.jsx';
import { buildTimeline, formatMinutes, minutesOfDay } from '../domain/journey.js';

export default function JourneyDashboard({journey,setJourney,risk,lastUpdate,statusData,alternatives,onFindAlternatives,onSelectAlternative,onSwitchFogTrain,previousFogTrain=null,onUndoFogSwitch,refreshing,refreshStatus,quota,awsInfo,weather,saveHistory,updateLeg,setEditing,onOpenPlanner,onOpenLiveStatus,onQuickTrack,quickTracking,onClearJourney,monitoringEnabled=true,onToggleMonitoring}) {
 const [quickTrain,setQuickTrain]=useState('');
 const [query,setQuery]=useState('');
 const [filter,setFilter]=useState('All legs');
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{const id=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(id);},[]);
 const fmt=formatMinutes;
 const mins=minutesOfDay;
 const statusTimestamp=statusData?.lastUpdatedAt&&Number.isFinite(Date.parse(statusData.lastUpdatedAt))?new Date(statusData.lastUpdatedAt):lastUpdate;
 const updatedAgo=(()=>{
  if(!statusTimestamp||!Number.isFinite(statusTimestamp.getTime()))return '';
  const secs=Math.max(0,Math.floor((now-statusTimestamp.getTime())/1000));
  if(secs<60)return `Updated ${secs}s ago`;
  const m=Math.floor(secs/60);
  if(m<60)return `Updated ${m} min ago`;
  return `Updated ${Math.floor(m/60)}h ago`;
 })();
 if(!journey||!journey.legs?.length){
  return <div className="content rr-empty">
   <div className="welcome"><div><div className="eyebrow">LIVE RAIL MONITORING <span>·</span> DYNAMIC JOURNEYS</div><h1>Where are you <em>headed?</em></h1><p>Search a live route or enter an Indian Railways train number to track delays, transfers, and backup options.</p></div></div>
   <section className="panel empty-dashboard">
    <div className="empty-dash-grid">
     <form className="quick-track-card" onSubmit={e=>{e.preventDefault();if(/^[0-9A-Za-z\s_\/-]{1,20}$/.test(quickTrain.trim()))onQuickTrack?.(quickTrain.trim());}}>
      <span className="label">QUICK LIVE TRACKING</span>
      <h3>Track a train right now</h3>
      <p>Pulls the live route, stops, delay, and next stop directly from NTES.</p>
      <div className="quick-track-row">
       <TrainInput placeholder="Train name or number" value={quickTrain} onValue={setQuickTrain} required/>
       <button type="submit" className="primary-button" disabled={quickTracking||!quickTrain.trim()}>{quickTracking?<RefreshCw size={13} className="spin"/>:<TrainFront size={13}/>}{quickTracking?'Loading…':'Track train'}</button>
      </div>
     </form>
     <div className="quick-track-card">
      <span className="label">MULTI-LEG &amp; CONNECTIONS</span>
      <h3>Plan with live transfers</h3>
      <p>Search origin and destination stations to compare direct trains and connecting itineraries with buffer risk.</p>
      <div className="empty-dash-actions">
       <button type="button" className="primary-button" onClick={onOpenPlanner}><Search size={13}/> Open journey planner</button>
       <button type="button" className="secondary-button" onClick={()=>setEditing(true)}><Plus size={13}/> Enter manually</button>
      </div>
     </div>
    </div>
   </section>
   <div className="infra"><div><span className="label">SYNC STATUS · {awsInfo?.dynamoConfigured&&awsInfo?.snsConfigured?'CLOUD ACTIVE':'LOCAL MODE'}</span><p>{awsInfo?.dynamoConfigured?'Journeys and delay alerts sync via AWS DynamoDB + SNS.':'Running locally in memory with live NTES train data.'}</p></div><div className="infra-flow"><b>NTES</b><ArrowRight/><b>{awsInfo?.dynamoConfigured?'DynamoDB':'Memory'}</b><ArrowRight/><b>{awsInfo?.snsConfigured?'SNS':'In-App'}</b></div></div>
  </div>;
 }
 const formatHeaderDate=raw=>{
  if(!raw)return '';
  const s=String(raw).trim();
  const iso=s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const parsed=iso?new Date(`${iso[1]}-${iso[2]}-${iso[3]}T12:00:00`):new Date(s);
  if(!Number.isFinite(parsed.getTime()))return s.toUpperCase();
  return parsed.toLocaleDateString(undefined,{weekday:'short',day:'numeric',month:'short'}).toUpperCase();
 };
 const timeline=buildTimeline(journey);
 const leg0=journey.legs[0]||{};

 const trainName=statusData?.trainName||leg0.trainName||'';
 const curStn=statusData?.available?statusData.currentLocation?.stationName:'';
 const nextStn=statusData?.available?(statusData.nextStoppage?.stationName||statusData.nextHalt?.stationName||''):'';
 const liveLabel=statusData?.available?(statusData.stale?'STALE':statusData.isLive?'LIVE':'SCHED'):statusData?.source==='error'?'ERR':'SYNC';
 const headerDate=formatHeaderDate(journey.date);
 const legs=journey.legs;
 const index=risk?.index??0;
 const danger=legs.length>1&&risk.level!=='LOW';
 const match=(...values)=>values.join(' ').toLowerCase().includes(query.trim().toLowerCase());
 const showBackup=filter==='Alternates'||(danger&&index===0)||Boolean(alternatives);
 const target=legs[1]||leg0;
 const boarding=target.boardingDate||target.departureDate||target.travelDate||journey.date;
 const dayOffset=Math.round((Date.parse(boarding)-Date.parse(journey.date))/86400000);
 const wrongDate=alternatives?.date&&alternatives.date!==boarding;
 const backups=(wrongDate||alternatives?.loading?[]:alternatives?.alternatives||[]).filter(a=>match(a.trainNumber,a.trainName,a.fromName,a.toName,a.fromCode,a.toCode));
 const report=statusData?.available?(statusData.stale?'Cached':statusData.isLive?'Live':'Schedule'):refreshing?'Updating':'Awaiting report';
 const stamp=statusTimestamp?.toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false});
 const cards=legs.map((leg,i)=>{
  const delay=Math.max(0,Number(leg.delay)||0);
  if(filter==='Alternates'||(filter==='At risk'&&!delay&&!(danger&&(i===index||i===index+1)))||!match(leg.train,leg.trainName,leg.from,leg.to,leg.fromCode,leg.toCode,leg.stationFromCode,leg.stationToCode,i===0?trainName:''))return null;
  const arriving=i!==index+1;
  const time=arriving?leg.arrival:leg.departure;
  const live=i===0&&statusData?.available&&statusData.isLive&&!statusData.stale;
  return <article className="rr-leg" key={leg.id??i}>
   <div className="rr-row"><span className="rr-label">Leg {i+1} · {arriving?'Arriving':'Departing'}</span>
    <span className={'rr-pill '+(delay?'amber':live?'green':'')}>{delay?'+'+delay+'m':live?'On time':'Scheduled'}</span></div>
   <h3><code>{leg.train}</code> · {(i===0&&trainName)||leg.trainName||leg.operator}</h3>
   <p>{leg.from} → {leg.to} · {formatHeaderDate(leg.boardingDate||leg.travelDate||journey.date)}</p>
   <dl><div><dt>Scheduled</dt><dd>{time||'—'}</dd></div><div><dt>{arriving?'ETA':'ETD'}</dt><dd>{Number.isFinite(mins(time,null))?fmt(mins(time)+delay):'—'}</dd></div><div><dt>Platform</dt><dd>{leg.platform?'PF '+leg.platform:'—'}</dd></div></dl>
   {i===0&&<p>{curStn&&'Reported at '+curStn}{nextStn&&' · Next '+nextStn}{!curStn&&!nextStn&&(statusData?.error||statusData?.message)}</p>}
   <footer className="rr-row"><span>{i===0?report+(statusData?.available?' · '+stamp+' IST':''):'Journey estimate'}</span>
    {leg.train&&onOpenLiveStatus&&<button className="secondary-button" onClick={()=>onOpenLiveStatus(leg.train)}>Live status</button>}</footer>
  </article>;
 }).filter(Boolean);
 return <div className="content mj-page rr-dashboard">
  <section className="mj-hero rr-row">
   <div><span className="rr-label">Connection tracker · All times IST</span>
    <h1>{journey.source} <span>→</span> {journey.destination}</h1>
    <p>{legs.length>1&&'Via '+legs.slice(0,-1).map(l=>l.to).join(' · ')+' · '}{headerDate}</p>
   </div>
   <div className="rr-row"><span className={'rr-pill '+(statusData?.stale?'amber':liveLabel==='LIVE'?'green':'')}>● {report}{statusData?.available&&updatedAgo&&' · '+updatedAgo}</span>
   <button className="secondary-button" disabled={refreshing} onClick={()=>refreshStatus(true)}><RefreshCw size={15} className={refreshing?'spin':''}/>{refreshing?'Refreshing…':'Refresh'}</button></div>
  </section>
  <RiskPanel risk={risk} journey={journey} onOpenLiveStatus={onOpenLiveStatus}/>
  <FogReroutePanel journey={journey} statusData={statusData} onSwitchTrain={onSwitchFogTrain} previousTrain={previousFogTrain} onUndoSwitch={onUndoFogSwitch} onOpenLiveStatus={onOpenLiveStatus}/>
  <details className="rr-setup">
   <summary className="rr-setup-summary">
    <span>Journey setup <code className="rr-setup-route">{[...legs.map(l=>l.stationFromCode||l.fromCode||l.from),legs.at(-1)?.stationToCode||legs.at(-1)?.toCode||legs.at(-1)?.to].filter(Boolean).join(' → ')}</code></span>
    <span aria-hidden="true" className="rr-setup-chevron">⌄</span>
   </summary>
   <div className="rr-setup-body">
    <JourneyEditor inline journey={journey} onSave={setJourney} monitoringEnabled={monitoringEnabled} onToggleMonitoring={onToggleMonitoring}/>
    <div className="rr-row rr-setup-actions"><span>{monitoringEnabled?'Auto-check every 5 min':'Auto-check paused'}</span>
     <button className="secondary-button" onClick={onClearJourney}><Trash2 size={14}/> Clear journey</button>
     <button className="secondary-button" onClick={saveHistory}><History size={14}/> Save to history</button>
    </div>
   </div>
  </details>
  <div className="rr-row rr-search"><input type="search" aria-label="Search journey trains and stations" placeholder="Search train name, number or station code" value={query} onChange={e=>setQuery(e.target.value)}/>
   <div>{['All legs','At risk','Alternates'].map(f=><button key={f} aria-pressed={filter===f} onClick={()=>setFilter(f)}>{f}</button>)}</div>
  </div>
  {cards.length?<section className="rr-legs">{cards}</section>:filter!=='Alternates'&&<p>{query?'No matching legs.':'No legs at risk.'}</p>}
  {showBackup&&<section className="panel rr-backups"><div className="rr-row"><h3>Next services · {(legs[1]||leg0).from} → {(legs[1]||leg0).to}</h3>
   <button className="secondary-button" disabled={alternatives?.loading} onClick={()=>dayOffset>1?onOpenPlanner():onFindAlternatives({fresh:true,nextDay:dayOffset===1})}>{dayOffset>1?'Use journey planner':alternatives?.loading?'Searching…':'Find alternatives'}</button></div>
   {alternatives&&!alternatives.loading&&(backups.length?backups.map(a=><div className="rr-row rr-option" key={a.trainNumber+a.departure}><div><b>{a.trainNumber} · {a.trainName}</b><p>{alternatives.date} · {a.expectedDeparture||a.departure} → {a.arrival} {a.platform&&' · PF '+a.platform}</p></div>
    <button className="primary-button" disabled={!a.meetsBuffer||a.waitMinutes==null||a.waitMinutes<journey.buffer} onClick={()=>onSelectAlternative(a)}>Select as backup</button></div>):<p>{wrongDate?'Search again for the boarding date '+boarding:alternatives.error||alternatives.message||'No matching services found.'}</p>)}
  </section>}
  <div className="mj-mid-grid">
   <section className="panel timeline-panel">
    <div className="panel-head"><div><span className="label">ROUTE TIMELINE</span><h3>Plan against the clock</h3></div><Clock3 size={17}/></div>
    <div className="timeline">{timeline.map(item=><div className="timeline-item" key={item.id}><span className="timeline-time">{item.time}</span><i className={item.tone}/><div className={item.tone==='missed'?'timeline-missed':item.tone==='expected'?'timeline-expected':''}><b>{item.title}</b><small>{item.detail}</small></div></div>)}</div>
   </section>
   <WeatherDashboard weather={weather} journey={journey}/>

  </div>
 </div>
}
