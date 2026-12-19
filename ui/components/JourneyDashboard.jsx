import React, { useState } from 'react';
import { ArrowRight, Clock3, History, Plus, RefreshCw, Search, Settings2, SlidersHorizontal, TrainFront, Trash2 } from 'lucide-react';
import RiskPanel from './RiskPanel.jsx';
import FogReroutePanel from './FogReroutePanel.jsx';
import WeatherDashboard from './WeatherDashboard.jsx';
import { buildTimeline, formatMinutes, minutesOfDay } from '../domain/journey.js';

export default function JourneyDashboard({journey,setJourney,risk,lastUpdate,statusData,alternatives,onFindAlternatives,onSelectAlternative,onSwitchFogTrain,previousFogTrain=null,onUndoFogSwitch,refreshing,refreshStatus,quota,awsInfo,weather,saveHistory,updateLeg,setEditing,onOpenPlanner,onOpenLiveStatus,onQuickTrack,quickTracking,onClearJourney,monitoringEnabled=true}) {
 const [quickTrain,setQuickTrain]=useState('');
 const fmt=formatMinutes;
 const mins=minutesOfDay;
 const statusTimestamp=statusData?.lastUpdatedAt&&Number.isFinite(Date.parse(statusData.lastUpdatedAt))?new Date(statusData.lastUpdatedAt):lastUpdate;
 if(!journey||!journey.legs?.length){
  return <div className="content">
   <div className="welcome"><div><div className="eyebrow">LIVE RAIL MONITORING <span>·</span> DYNAMIC JOURNEYS</div><h1>Where are you <em>headed?</em></h1><p>Search a live route or enter an Indian Railways train number to track delays, transfers, and backup options.</p></div></div>
   <section className="panel empty-dashboard">
    <div className="empty-dash-grid">
     <form className="quick-track-card" onSubmit={e=>{e.preventDefault();if(/^[0-9A-Za-z\s_\/-]{1,20}$/.test(quickTrain.trim()))onQuickTrack?.(quickTrain.trim());}}>
      <span className="label">QUICK LIVE TRACKING</span>
      <h3>Track a train right now</h3>
      <p>Pulls the live route, stops, delay, and next stop directly from NTES.</p>
      <div className="quick-track-row">
       <input inputMode="text" placeholder="Train number or code (e.g. 12919)" value={quickTrain} onChange={e=>setQuickTrain(e.target.value.replace(/[^0-9A-Za-z\s_\/-]/g,'').slice(0,20))} required/>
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
 const leg0Delay=Math.max(0,Number(leg0.delay||0));
 const trainName=statusData?.trainName||leg0.trainName||'';
 const curStn=statusData?.available?statusData.currentLocation?.stationName:'';
 const nextStn=statusData?.available?(statusData.nextStoppage?.stationName||statusData.nextHalt?.stationName||''):'';
 const liveLabel=statusData?.available?(statusData.stale?'STALE':statusData.isLive?'LIVE':'SCHED'):statusData?.source==='error'?'ERR':'SYNC';
 const headerDate=formatHeaderDate(journey.date);

 return <div className="content mj-page">
  <section className="mj-hero">
   <div className="mj-hero-top">
    <div className="mj-hero-title">
     {headerDate?<div className="eyebrow">{headerDate}</div>:null}
     <h1>{journey.source} <span>→</span> {journey.destination}</h1>
     <div className="mj-hero-sub">
      <b className="mj-train-pill">{leg0.train||'SERVICE'}{trainName?` · ${trainName}`:''}</b>
     </div>
    </div>
    <div className="welcome-actions">
     {leg0.train&&typeof onOpenLiveStatus==='function'&&(
      <button type="button" className="secondary-button" onClick={()=>onOpenLiveStatus(leg0.train)}>
       <TrainFront size={14}/> Live status
      </button>
     )}
     <button className="secondary-button" onClick={()=>setEditing(true)}><SlidersHorizontal size={14}/> Edit</button>
     <button className="secondary-button" onClick={onClearJourney} title="Clear active journey"><Trash2 size={14}/> Clear</button>
    </div>
   </div>

   <div className="mj-live-row">
    <span className={`delay-badge ${leg0Delay?'':'on-time'}`}>● {leg0Delay?`${leg0Delay} MIN LATE`:'ON TIME'}</span>
    <span className="mj-live-info">
     {nextStn?<>Next station: <b>{nextStn}</b></>:curStn?<>Current station: <b>{curStn}</b></>:statusData?.error||statusData?.message||'Fetching live position from NTES…'}
    </span>
    <button type="button" className="mj-refresh-btn" title="Refresh live delay now" disabled={refreshing} onClick={()=>refreshStatus(true)}>
     <RefreshCw size={13} className={refreshing?'spin':''}/>
     <span>{refreshing?'Refreshing…':'Refresh'}</span>
    </button>
   </div>

   <div className="mj-hero-meta">
    <small className={monitoringEnabled?'monitor-state-on':'monitor-state-paused'}><i/> {monitoringEnabled?'Auto-check ON (every 5 min)':'Auto-check paused (tap Refresh or enable in menu)'}</small>
    {statusData?.available&&statusData.stale&&<small className="mj-stale">· Stale report</small>}
   </div>
  </section>

  <RiskPanel risk={risk} journey={journey} onOpenLiveStatus={onOpenLiveStatus}/>
  <FogReroutePanel journey={journey} statusData={statusData} onSwitchTrain={onSwitchFogTrain} previousTrain={previousFogTrain} onUndoSwitch={onUndoFogSwitch} onOpenLiveStatus={onOpenLiveStatus}/>

  <div className="mj-mid-grid">
   <section className="panel timeline-panel">
    <div className="panel-head"><div><span className="label">ROUTE TIMELINE</span><h3>Plan against the clock</h3></div><Clock3 size={17}/></div>
    <div className="timeline">{timeline.map(item=><div className="timeline-item" key={item.id}><span className="timeline-time">{item.time}</span><i className={item.tone}/><div className={item.tone==='missed'?'timeline-missed':item.tone==='expected'?'timeline-expected':''}><b>{item.title}</b><small>{item.detail}</small></div></div>)}</div>
   </section>
   <WeatherDashboard weather={weather} journey={journey}/>
   <section className="mj-settings-bar">
    <div className="mj-buffer-wrap">
     <span className="label"><Settings2 size={13} aria-hidden="true"/> TRANSFER BUFFER</span>
     <input aria-label="Transfer buffer in minutes" type="range" min="2" max="25" value={journey.buffer} onChange={e=>setJourney(j=>({...j,buffer:+e.target.value}))}/>
     <b>{journey.buffer} min</b>
    </div>
    <button className="secondary-button" onClick={saveHistory}><History size={14}/> Save to history</button>
   </section>
  </div>
 </div>
}
