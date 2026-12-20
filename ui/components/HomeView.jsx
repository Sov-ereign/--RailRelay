import SpotTrainView from './SpotTrainView.jsx';
import TrainInput from './TrainInput.jsx';
import React, { useState } from 'react';
import { ChevronRight, Search, SlidersHorizontal, TrainFront } from 'lucide-react';
import { isMobileSpotViewport } from '../domain/liveTrack.js';

export default function HomeView({journey,statusData,monitoringEnabled,onOpenSearch,onOpenJourney,onOpenSpot,onOpenSpotTrain,onSave,onNotify}){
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
 const hasJourney=Boolean(journey?.legs?.length);
 const live=statusData?.available&&String(statusData.trainNumber)===String(journey?.legs?.[0]?.train);
 const next=live&&(statusData.nextStoppage?.stationName||statusData.nextHalt?.stationName);
 const delay=live&&statusData.delayMinutes!=null
  ? (statusData.delayMinutes>0?`${statusData.delayMinutes} min late`:'On time') : '';
 const tracked=[journey?.source&&journey?.destination?`${journey.source} → ${journey.destination}`:'',
  next?`Next: ${next}`:'',delay].filter(Boolean).join(' · ');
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
    {hasJourney&&<button type="button" className="monitor-card" onClick={onOpenJourney} aria-label={`Resume journey · ${tracked}`}>
     <span className={`monitor-dot ${monitoringEnabled?'is-on':'is-off'}`}/>
     <span className="monitor-copy"><b>Resume journey{!monitoringEnabled?' · Monitoring paused':''}</b><small>{tracked}</small></span>
     <ChevronRight size={21}/>
    </button>}
    <div className="home-quick-actions"><button type="button" className="home-plan-link" onClick={()=>onOpenSearch('')}><TrainFront size={16}/> Plan a journey <ChevronRight size={16}/></button><button type="button" className="home-plan-link" onClick={onOpenSpot}><TrainFront size={16}/> Spot a train <ChevronRight size={16}/></button></div>
   </div>
  </section>
 </div>
}
