import React, { useState } from 'react';
import { ArrowRight, Clock3, History, Plus, RefreshCw, Search, Settings2, SlidersHorizontal, TrainFront, Trash2 } from 'lucide-react';
import RiskPanel from './RiskPanel.jsx';
import WeatherDashboard from './WeatherDashboard.jsx';
import { buildTimeline, formatMinutes, minutesOfDay } from '../domain/journey.js';

export default function JourneyDashboard({journey,setJourney,risk,lastUpdate,statusData,alternatives,onFindAlternatives,onSelectAlternative,refreshing,refreshStatus,quota,awsInfo,weather,saveHistory,updateLeg,setEditing,onOpenPlanner,onQuickTrack,quickTracking,onClearJourney,monitoringEnabled=true}) {
 const [quickTrain,setQuickTrain]=useState('');
 const fmt=formatMinutes;
 const mins=minutesOfDay;
 if(!journey||!journey.legs?.length){
  return <div className="content">
   <div className="welcome"><div><div className="eyebrow">LIVE RAIL MONITORING <span>·</span> DYNAMIC JOURNEYS</div><h1>Where are you <em>headed?</em></h1><p>Search a live route or enter any 5-digit Indian Railways train number to track delays, transfers, and backup options.</p></div></div>
   <section className="panel empty-dashboard">
    <div className="empty-dash-grid">
     <form className="quick-track-card" onSubmit={e=>{e.preventDefault();if(/^\d{5}$/.test(quickTrain))onQuickTrack?.(quickTrain);}}>
      <span className="label">QUICK LIVE TRACKING</span>
      <h3>Track a train right now</h3>
      <p>Pulls live route, stops, platform, and running delay directly from RailRadar.</p>
      <div className="quick-track-row">
       <input inputMode="numeric" placeholder="5-digit train no. (e.g. 12919)" value={quickTrain} onChange={e=>setQuickTrain(e.target.value.replace(/\D/g,'').slice(0,5))} required/>
       <button type="submit" className="primary-button" disabled={quickTracking||quickTrain.length!==5}>{quickTracking?<RefreshCw size={13} className="spin"/>:<TrainFront size={13}/>}{quickTracking?'Loading…':'Track train'}</button>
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
   <div className="infra"><div><span className="label">BUILT FOR PATCHY UPDATES · {awsInfo?.dynamoConfigured&&awsInfo?.snsConfigured?'AWS CLOUD ACTIVE':'LOCAL FALLBACK'}</span><p>{awsInfo?.dynamoConfigured?'Journeys, statuses, and alerts sync to DynamoDB with EventBridge + Lambda monitoring and SNS delivery.':'Ready for EventBridge, Lambda, DynamoDB, and SNS once AWS credentials and stack env vars are configured.'}</p></div><div className="infra-flow"><b>EventBridge</b><ArrowRight/><b>Lambda</b><ArrowRight/><b>DynamoDB</b><ArrowRight/><b>SNS</b></div></div>
  </div>;
 }
 const timeline=buildTimeline(journey);
 return <div className="content"><div className="welcome"><div><div className="eyebrow">YOUR JOURNEY PLAN <span>·</span> {new Date(journey.date+'T12:00:00').toLocaleDateString(undefined,{weekday:'long',day:'numeric',month:'long'}).toUpperCase()}</div><h1>Let’s get you <em>home.</em></h1><p>We’ll keep watch on your connections while you travel.</p></div><div className="welcome-actions"><button className="secondary-button" onClick={()=>setEditing(true)}><SlidersHorizontal size={14}/> Edit journey</button><button className="secondary-button" onClick={onClearJourney} title="Clear active journey"><Trash2 size={14}/> Clear</button></div></div>
 <section className="route-card"><div className="route-heading"><div><span className="label">YOUR ROUTE</span><h2>{journey.source} <span>→</span> {journey.destination}</h2></div><span className="pill">{journey.legs.length} TRAINS <i>·</i> {Math.max(0,journey.legs.length-1)} CHANGES</span></div><div className="route-stops">{journey.legs.map((leg,i)=><React.Fragment key={leg.id}><div className={`stop ${i===0?'origin':''} ${i===journey.legs.length-1?'finish':''}`}><i/><b>{leg.from}</b><small>{i===0?'Starting station':`Change · ${journey.buffer} min buffer`}</small></div>{i<journey.legs.length-1&&<div className="stop-line"><span style={{width:`${Math.max(16,Math.min(80,38-leg.delay*2))}%`}}/></div>}</React.Fragment>)}<div className="stop finish"><i/><b>{journey.legs.at(-1)?.to||journey.destination}</b><small>Destination</small></div></div><div className="route-times">{journey.legs.map(l=><div key={l.id}><span>{l.operator||'TRAIN'} · {l.train||'SERVICE'}</span><b>{l.departure} <i>→</i> {l.arrival}</b></div>)}</div></section>
 <div className="section-title"><div><span className="label">CONNECTION WATCH</span><h2>How’s my connection?</h2></div><small className={monitoringEnabled?'monitor-state-on':'monitor-state-paused'}><i/> {monitoringEnabled?'Auto-checking every 5 min':'Monitoring paused'} · Updated {lastUpdate.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</small></div>
 <RiskPanel risk={risk} journey={journey} alternatives={alternatives} onFindAlternatives={onFindAlternatives} onSelectAlternative={onSelectAlternative} onScenario={updateLeg}/>
 <div className="details"><section className="panel train-panel"><div className="panel-head"><div><span className="label">TRAIN STATUS · {statusData?.available?(statusData.isLive?'RAILRADAR LIVE':'RAILRADAR SCHEDULE'):statusData?.source==='error'?'API ERROR':'MANUAL DEMO'}</span><h3>{journey.legs[0]?.from} → {journey.legs[0]?.to}</h3></div><div className="status-actions"><span className={`delay-badge ${journey.legs[0]?.delay?'':'on-time'}`}>● {journey.legs[0]?.delay?`${journey.legs[0].delay} MIN LATE`:'ON TIME'}</span><button type="button" className="icon-button" title="Refresh live delay now" disabled={refreshing} onClick={()=>refreshStatus(true)}><RefreshCw size={13} className={refreshing?'spin':''}/></button></div></div><div className="status-update"><div className="status-rail"><i/><span/><i/></div><div><b>{journey.legs[0]?.train} · Expected arrival {fmt(mins(journey.legs[0]?.arrival||'00:00')+journey.legs[0]?.delay)}</b><p>{statusData?.available?(statusData.currentLocation?.stationName?`Currently near ${statusData.currentLocation.stationName} (${statusData.currentLocation.status||statusData.status})${statusData.nextHalt?.stationName?` · Next halt: ${statusData.nextHalt.stationName}`:''}.`:`RailRadar status: ${statusData.status||'scheduled'}${statusData.isLive?'':' (awaiting live run report)'}.`):statusData?.error||statusData?.message||'Live status needs a 5-digit Indian Railways train number and RailRadar API key.'}</p><small>Last checked <i>·</i> {lastUpdate.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}{quota?.remainingMonth!=null?` · ${quota.remainingMonth}/${quota.limitMonth} monthly API calls left`:''}</small></div></div><div className="note">⌁ <span>{monitoringEnabled?'Auto-checks every 5 min while the app is open. Checks resume when you return to the app. API cache keeps provider usage low.':`Monitoring is paused. Refresh manually with the button above.${statusData?.available&&statusData.cached?' (Showing cached data)':''}`}{statusData?.available&&statusData.cached&&monitoringEnabled?' (Cached response)':''}</span></div></section>
 <WeatherDashboard weather={weather} journey={journey}/></div>
 <div className="bottom-row"><section className="panel timeline-panel"><div className="panel-head"><div><span className="label">JOURNEY TIMELINE</span><h3>Plan against the clock</h3></div><Clock3 size={17}/></div><div className="timeline">{timeline.map(item=><div className="timeline-item" key={item.id}><span className="timeline-time">{item.time}</span><i className={item.tone}/><div className={item.tone==='missed'?'timeline-missed':item.tone==='expected'?'timeline-expected':''}><b>{item.title}</b><small>{item.detail}</small></div></div>)}</div></section>
 <section className="panel preferences"><div className="panel-head"><div><span className="label">PERSONALISE</span><h3>Your transfer buffer</h3></div><Settings2 size={17}/></div><p>Set the time you need to change platforms comfortably.</p><div className="buffer-control"><input type="range" min="2" max="25" value={journey.buffer} onChange={e=>setJourney(j=>({...j,buffer:+e.target.value}))}/><b>{journey.buffer} min</b></div><div className="buffer-ticks"><span>2 min</span><span>25 min</span></div><button className="outline-full" onClick={saveHistory}><History size={14}/> Save journey to history</button></section></div>
 <div className="infra"><div><span className="label">BUILT FOR PATCHY UPDATES · {awsInfo?.dynamoConfigured&&awsInfo?.snsConfigured?'AWS CLOUD ACTIVE':'LOCAL FALLBACK'}</span><p>{awsInfo?.dynamoConfigured?'Journeys, statuses, and alerts sync to DynamoDB with EventBridge + Lambda monitoring and SNS delivery.':'Ready for EventBridge, Lambda, DynamoDB, and SNS once AWS credentials and stack env vars are configured.'}</p></div><div className="infra-flow"><b>EventBridge</b><ArrowRight/><b>Lambda</b><ArrowRight/><b>DynamoDB</b><ArrowRight/><b>SNS</b></div></div>
 </div>
}
