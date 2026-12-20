import SpotTrainView from './SpotTrainView.jsx';
import TrainInput from './TrainInput.jsx';
import React, { useState } from 'react';
import { ChevronRight, Search, SlidersHorizontal, TrainFront } from 'lucide-react';
import { isMobileSpotViewport } from '../domain/liveTrack.js';

export default function HomeView({journey,statusData,monitoringEnabled,onOpenSearch,onOpenJourney,onOpenSpotTrain,onSave,onNotify}){
 const [train,onQuickTrack]=useState('');
 const [query,setQuery]=useState('');
 const trackTrain=value=>{
  const trimmed=String(value||'').trim();
  if(!trimmed)return;
  if(typeof onOpenSpotTrain==='function'&&isMobileSpotViewport()){
   onOpenSpotTrain(trimmed);
   return;
  }
  onQuickTrack(trimmed);
 };
 const tracked=statusData?.available
  ?`${statusData.trainNumber||journey?.legs?.[0]?.train||'Train'} \u00b7 ${statusData.status||'running'}`
  :journey?.legs?.length
   ?`${journey.source} to ${journey.destination}`
   :'Track a train or plan your next journey';
 const submit=e=>{
  e.preventDefault();
  const value=query.trim();
  if(!value)return;
  if(/^\d{4,5}$/.test(value))trackTrain(value);
  else onOpenSearch(value);
 };
 return <div className="home-page">
  <section className={train?'winter-hero has-train':'winter-hero'} style={{'--winter-hero-image':'url(/images/train-desktop.png)'}}>
   <div className="hero-copy"><h2>Where are you<br/>headed?</h2><p>Stay informed. Travel worry-free.</p></div>
   <div className="hero-search-row">
    <form className="home-search" onSubmit={submit}>
     <Search size={20}/><label className="sr-only" htmlFor="home-search-input">Search station or train</label>
     <TrainInput allowStation id="home-search-input" value={query} onValue={setQuery} onPick={trackTrain} placeholder="Search station, train..." autoComplete="off"/>
    </form>
    <button type="button" className="hero-filter" onClick={()=>onOpenSearch('')} aria-label="Open station search"><SlidersHorizontal size={19}/></button>
   </div>
   {train&&<div className="home-tracker">
    <button className="secondary-button" onClick={()=>onQuickTrack('')}>Close tracker</button>
    <SpotTrainView inline key={train} initialTrain={train} activeJourney={journey} onSave={onSave} onNotify={onNotify}/>
   </div>}
   <div className="hero-bottom">
    <button type="button" className="monitor-card" onClick={onOpenJourney} aria-label={`${monitoringEnabled?'Live Monitoring':'Monitoring paused'}: ${tracked}`}>
     <span className={`monitor-dot ${monitoringEnabled?'is-on':'is-off'}`}/>
     <span className="monitor-copy"><b>{monitoringEnabled?'Live Monitoring':'Monitoring paused'}</b><small>{tracked}</small></span>
     <ChevronRight size={21}/>
    </button>
    {!journey?.legs?.length&&<button type="button" className="home-plan-link" onClick={()=>onOpenSearch('')}><TrainFront size={16}/> Plan a multi-stop journey <ChevronRight size={16}/></button>}
   </div>
  </section>
 </div>
}
