import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDown, ArrowRight, ArrowUpRight, Bell, CalendarDays, Check, ChevronDown, CircleHelp, Clock3, CloudFog, CloudSun, History, Home, MapPin, Menu, Plus, RefreshCw, Search, Settings2, ShieldAlert, SlidersHorizontal, TrainFront, Trash2, TriangleAlert, X } from 'lucide-react';
import RiskPanel from './components/RiskPanel.jsx';
import JourneyEditor from './components/JourneyEditor.jsx';
import HistoryView from './components/HistoryView.jsx';
import LiveHub from './components/LiveHub.jsx';
import JourneyDashboard from './components/JourneyDashboard.jsx';
import AppShell from './components/AppShell.jsx';
import { apiFetch } from './services/api.js';
import { usePersistentState } from './hooks/usePersistentState.js';
import { requestNotificationAccess, scheduleDeviceNotification } from './platform/native.js';
import { formatMinutes as fmt, getRisk, minutesOfDay as mins, sampleJourney as sample } from './domain/journey.js';

const LIVE_POLL_MS = 5 * 60 * 1000;
const isIndianTrain = t => /^\d{5}$/.test(String(t || '').trim());
const hhmm = v => { const m = String(v || '').match(/(\d{2}:\d{2})/); return m ? m[1] : '00:00'; };


export default function App(){
 const [journey,setJourney]=usePersistentState('railrelay-journey',sample);
 const [history,setHistory]=usePersistentState('railrelay-history',[]);
 const [previousRisk,setPreviousRisk]=usePersistentState('railrelay-risk','');
 const [tab,setTab]=useState('journey'),[editing,setEditing]=useState(false),[alert,setAlert]=useState(''),[weather,setWeather]=useState(null),[statusData,setStatusData]=useState(null),[quota,setQuota]=useState(null),[refreshing,setRefreshing]=useState(false),[lastUpdate,setLastUpdate]=useState(new Date()),[assistant,setAssistant]=useState(false),[mobile,setMobile]=useState(false);
 const risk=useMemo(()=>getRisk(journey,0),[journey]);
 const legsRef=useRef(journey.legs);
 legsRef.current=journey.legs;
 const lastFetchRef=useRef(0);
 const trackedKey=`${journey.date}:${journey.destination}|`+journey.legs.map(l=>`${l.train}:${l.from}:${l.to}:${l.stationFromCode||l.fromCode||''}:${l.stationToCode||l.toCode||''}`).join('|');

 const refreshStatus=useCallback(async(fresh=false)=>{
  const legs=legsRef.current,leg0=legs[0];
  if(!leg0)return;
  setRefreshing(true);
  lastFetchRef.current=Date.now();
  try{
   const weatherStations=[...new Map([...legs.flatMap(l=>[{name:l.from,code:l.stationFromCode||l.fromCode},{name:l.to,code:l.stationToCode||l.toCode}]),{name:journey.destination}].filter(s=>s.name).map(s=>[s.code||s.name,{...s,key:s.code||s.name}])).values()];
   const weatherPromise=Promise.all(weatherStations.map(async station=>{try{const r=await apiFetch('/api/weather?station='+encodeURIComponent(station.name));return {...await r.json(),station:station.name,key:station.key}}catch(e){return {available:false,station:station.name,key:station.key,error:e.message||'Weather unavailable.'}}}));
   const forecastStation=weatherStations.at(-1)?.name||leg0.to;
   const forecastPromise=apiFetch(`/api/weather/forecast?station=${encodeURIComponent(forecastStation)}&date=${encodeURIComponent(journey.date||'')}`).then(async r=>{const body=await r.json();return {...body,message:body.message||body.error}}).catch(()=>({available:false,message:'Forecast is unavailable.'}));
   const targets=legs.filter((l,i)=>i===0||isIndianTrain(l.train));
   const statusResults=await Promise.all(targets.map(async(leg)=>{
    const params=new URLSearchParams({train:leg.train||'',fromCode:leg.stationFromCode||leg.fromCode||'',toCode:leg.stationToCode||leg.toCode||'',...(fresh?{fresh:'1'}:{})});
    const r=await apiFetch(`/api/status?${params}`);
    const body=await r.json().catch(()=>({}));
    return {legId:leg.id,ok:r.ok,status:r.status,body};
   }));
   const [weatherResults,forecast]=await Promise.all([weatherPromise,forecastPromise]);setWeather({stations:weatherResults,forecast});
   const first=statusResults[0];
   if(first){
    if(first.body?.quota)setQuota(first.body.quota);
    if(first.ok)setStatusData(first.body);
    else setStatusData({available:false,source:'error',error:first.body?.error||`Status error (${first.status})`,quota:first.body?.quota||null});
   }
   const updates=new Map();
   for(const res of statusResults){
    if(res.body?.quota)setQuota(res.body.quota);
    if(res.ok&&res.body?.available&&res.body?.source==='railradar')updates.set(res.legId,res.body);
   }
   if(updates.size>0){
    setJourney(j=>{
     let changed=false;
     const nextLegs=j.legs.map(l=>{
      const u=updates.get(l.id);
      if(!u)return l;
      const nextDelay=(u.isLive||u.toStop?.delayArrival!=null)?Number(u.delayMinutes||0):l.delay;
      const nextPlatform=u.platform||l.platform;
      if(nextDelay===l.delay&&nextPlatform===l.platform)return l;
      changed=true;
      return {...l,delay:nextDelay,platform:nextPlatform};
     });
     return changed?{...j,legs:nextLegs}:j;
    });
   }
  }catch(e){
   setStatusData({available:false,source:'error',error:e.message||'Could not reach status API'});
  }finally{
   setLastUpdate(new Date());
   setRefreshing(false);
  }
 },[trackedKey]);
 useEffect(()=>{
  refreshStatus(false);
  const id=setInterval(()=>{if(document.visibilityState==='visible')refreshStatus(false);},LIVE_POLL_MS);
  const onVisible=()=>{if(document.visibilityState==='visible'&&Date.now()-lastFetchRef.current>=LIVE_POLL_MS)refreshStatus(false);};
  document.addEventListener('visibilitychange',onVisible);
  return()=>{clearInterval(id);document.removeEventListener('visibilitychange',onVisible);};
 },[refreshStatus]);
 useEffect(()=>{if(previousRisk&&previousRisk!==risk.level&&['HIGH RISK','MISSED'].includes(risk.level)){const message=`Connection changed to ${risk.level.toLowerCase()}. ${risk.text}`;setAlert(message);scheduleDeviceNotification({id:Date.now(),title:'RailRelay connection alert',body:message,at:new Date(Date.now()+500)}).catch(()=>{});}setPreviousRisk(risk.level)},[risk.level]);
 const updateLeg=(id,key,val)=>setJourney(j=>({...j,legs:j.legs.map(l=>l.id===id?{...l,[key]:val}:l)}));
 const addLeg=()=>setJourney(j=>({...j,legs:[...j.legs,{id:Date.now(),from:j.legs.at(-1)?.to||'',to:'',operator:'',train:'',departure:'17:00',arrival:'18:00',delay:0,platform:''}]}));
 const deleteLeg=id=>setJourney(j=>({...j,legs:j.legs.filter(l=>l.id!==id)}));
 const saveHistory=()=>{setHistory(h=>[{...journey,recorded:new Date().toISOString(),risk:risk.level},...h].slice(0,20));setAlert('Journey saved to your history.');};
 const notify=async()=>{const allowed=await requestNotificationAccess().catch(()=>false);setAlert(allowed?'Notifications enabled for connection changes.':'Notifications were not enabled.');};
 return <AppShell activeTab={tab} onNavigate={setTab} mobile={mobile} setMobile={setMobile} hasRisk={risk.level!=='LOW'} onNotifications={notify} onHelp={()=>setAssistant(v=>!v)}>
 {tab==='history'?<HistoryView journeys={history}/>:tab==='explore'?<LiveHub onTrack={train=>{setTab('journey');setJourney(j=>({...j,legs:j.legs.map((l,i)=>i===0?{...l,train}:l)}))}} onSave={plan=>{setJourney(j=>({...j,source:plan.source,destination:plan.destination,date:plan.date,legs:plan.legs,buffer:j.buffer}));setTab('journey')}}/>:<JourneyDashboard journey={journey} setJourney={setJourney} risk={risk} lastUpdate={lastUpdate} statusData={statusData} refreshing={refreshing} refreshStatus={refreshStatus} quota={quota} weather={weather} saveHistory={saveHistory} updateLeg={updateLeg} setEditing={setEditing}/>}
 {editing&&<JourneyEditor journey={journey} setJourney={setJourney} onClose={()=>setEditing(false)} addLeg={addLeg} deleteLeg={deleteLeg}/>}{alert&&<div className="toast"><Check size={15}/>{alert}<button onClick={()=>setAlert('')}><X size={14}/></button></div>}{assistant&&<div className="assistant"><button className="assistant-close" onClick={()=>setAssistant(false)}><X size={16}/></button><span className="label">TRAVEL ASSISTANT</span><h3>Your journey, simply explained</h3><p>{risk.text} {risk.level==='LOW'?'Your connection currently has room for your transfer buffer.':'Keep an eye on updates, and check the suggested next service if your arrival slips further.'}</p><button onClick={()=>setAssistant(false)}>Got it <ArrowRight size={13}/></button></div>}</AppShell>
}






