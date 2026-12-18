import React from 'react';
import { ArrowRight, CalendarDays, Check, History, TrainFront } from 'lucide-react';

const levelClass=value=>String(value||'unknown').toLowerCase().replaceAll(' ','-');

export default function HistoryView({journeys=[]}){
 return <div className="content history-page">
  <section className="history-intro">
   <span className="history-check"><Check size={25}/></span>
   <h2>Your travel history</h2>
   <p>All your past journeys in one place.</p>
  </section>
  {journeys.length?<div className="history-list">{journeys.map((journey,index)=><article className="history-row" key={journey.id||journey.recorded||index}>
   <span className="history-train-icon"><TrainFront size={19}/></span>
   <div className="history-route"><b>{journey.source} <ArrowRight size={14}/> {journey.destination}</b><small><CalendarDays size={13}/>{journey.recorded?new Date(journey.recorded).toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'}):'Date unavailable'}</small></div>
   <span className={`history-risk ${levelClass(journey.risk)}`}>{journey.risk||'Saved'}</span>
  </article>)}</div>:<div className="empty-history"><History size={26}/><h3>No saved journeys yet</h3><p>Save a journey from My Journey and it will appear here.</p></div>}
 </div>
}
