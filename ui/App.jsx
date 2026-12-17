import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDown, ArrowRight, ArrowUpRight, Bell, CalendarDays, Check, ChevronDown, CircleHelp, Clock3, History, Home, MapPin, Menu, Plus, RefreshCw, Search, Settings2, ShieldAlert, SlidersHorizontal, TrainFront, Trash2, TriangleAlert, X } from 'lucide-react';
import RiskPanel from './components/RiskPanel.jsx';
import JourneyEditor from './components/JourneyEditor.jsx';
import HistoryView from './components/HistoryView.jsx';
import LiveHub from './components/LiveHub.jsx';
import JourneyDashboard from './components/JourneyDashboard.jsx';
import AppShell from './components/AppShell.jsx';
import NotificationCenter from './components/NotificationCenter.jsx';
import { apiFetch } from './services/api.js';
import { usePersistentState } from './hooks/usePersistentState.js';
import { getNotificationPermission, requestNotificationAccess, scheduleDeviceNotification } from './platform/native.js';
import { DEFAULT_NOTIFY_PREFS, evaluateRiskNotifications, formatMinutes as fmt, getJourneyRiskSummary, getRisk, minutesOfDay as mins, sampleJourney as sample } from './domain/journey.js';

const LIVE_POLL_MS = 5 * 60 * 1000;
const isIndianTrain = t => /^\d{5}$/.test(String(t || '').trim());

export default function App(){
 const [journey,setJourney]=usePersistentState('railrelay-journey',sample);
 const [history,setHistory]=usePersistentState('railrelay-history',[]);
 const [alerts,setAlerts]=usePersistentState('railrelay-alerts',[]);
 const [notifyPrefs,setNotifyPrefs]=usePersistentState('railrelay-notify-prefs',DEFAULT_NOTIFY_PREFS);
 const [monitoringEnabled,setMonitoringEnabled]=usePersistentState('railrelay-monitoring-enabled',true);
 const [baseline,setBaseline]=usePersistentState('railrelay-risk-baseline',null);
 const [tab,setTab]=useState('journey'),[editing,setEditing]=useState(false),[alert,setAlert]=useState(''),[weather,setWeather]=useState(null),[statusData,setStatusData]=useState(null),[alternatives,setAlternatives]=useState(null),[quota,setQuota]=useState(null),[refreshing,setRefreshing]=useState(false),[lastUpdate,setLastUpdate]=useState(new Date()),[assistant,setAssistant]=useState(false),[notificationsOpen,setNotificationsOpen]=useState(false),[permission,setPermission]=useState('default'),[mobile,setMobile]=useState(false);
 const risk=useMemo(()=>getRisk(journey,0),[journey]);
 const riskSummary=useMemo(()=>getJourneyRiskSummary(journey),[journey]);
 const legsRef=useRef(journey.legs);
 legsRef.current=journey.legs;
 const baselineRef=useRef(baseline);
 baselineRef.current=baseline;
 const alertsRef=useRef(alerts);
 alertsRef.current=alerts;
 const prefsRef=useRef(notifyPrefs);
 prefsRef.current=notifyPrefs;
 const permissionRef=useRef(permission);
 permissionRef.current=permission;
 const lastFetchRef=useRef(0);
 const lastAutoAltKeyRef=useRef('');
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
  if(!monitoringEnabled)return;
  refreshStatus(false);
  const id=setInterval(()=>{if(document.visibilityState==='visible')refreshStatus(false);},LIVE_POLL_MS);
  const onVisible=()=>{if(document.visibilityState==='visible'&&Date.now()-lastFetchRef.current>=LIVE_POLL_MS)refreshStatus(false);};
  document.addEventListener('visibilitychange',onVisible);
  return()=>{clearInterval(id);document.removeEventListener('visibilitychange',onVisible);};
 },[refreshStatus,monitoringEnabled]);
 useEffect(()=>{getNotificationPermission().then(setPermission).catch(()=>{});},[]);
 useEffect(()=>{
  const timer=setTimeout(()=>{
   const result=evaluateRiskNotifications({journey,previousBaseline:baselineRef.current,prefs:prefsRef.current,existingAlerts:alertsRef.current});
   setBaseline(result.nextBaseline);
   if(result.alerts.length>0){
    setAlerts(prev=>[...result.alerts,...prev].slice(0,30));
    const lead=result.alerts[0];
    setAlert(`${lead.title} — ${lead.body}`);
    if(permissionRef.current==='granted'){
     result.alerts.forEach((a,idx)=>{
      scheduleDeviceNotification({id:(Date.now()+idx)%2147483647,title:`RailRelay: ${a.title}`,body:a.body,at:new Date()}).catch(()=>{});
     });
    }
    result.alerts.forEach(a=>{
     apiFetch('/api/alerts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({journeyId:journey.id||'active',status:a.level,message:`${a.title}: ${a.body}`})}).catch(()=>{});
    });
   }
  },700);
  return()=>clearTimeout(timer);
 },[journey,notifyPrefs]);
 const updateLeg=(id,key,val)=>setJourney(j=>({...j,legs:j.legs.map(l=>l.id===id?{...l,[key]:val}:l)}));
 const addLeg=()=>setJourney(j=>({...j,legs:[...j.legs,{id:Date.now(),from:j.legs.at(-1)?.to||'',to:'',operator:'',train:'',departure:'17:00',arrival:'18:00',delay:0,platform:''}]}));
 const deleteLeg=id=>setJourney(j=>({...j,legs:j.legs.filter(l=>l.id!==id)}));
 const saveHistory=()=>{setHistory(h=>[{...journey,recorded:new Date().toISOString(),risk:riskSummary.worst.level},...h].slice(0,20));setAlert('Journey saved to your history.');};
 const enableNotifications=async()=>{const allowed=await requestNotificationAccess().catch(()=>false);const p=await getNotificationPermission().catch(()=>allowed?'granted':'denied');setPermission(p);setAlert(allowed?'Device notifications enabled for connection risk changes.':'Device notifications were not enabled.');};
 const sendTestNotification=async()=>{
  let p=permission;
  if(p!=='granted'){
   const allowed=await requestNotificationAccess().catch(()=>false);
   p=await getNotificationPermission().catch(()=>allowed?'granted':'denied');
   setPermission(p);
  }
  const sampleAlert={id:`test-${Date.now()}`,dedupeKey:`test-${Date.now()}`,kind:riskSummary.worst.level==='MISSED'?'missed':riskSummary.worst.level==='HIGH RISK'?'high-risk':riskSummary.worst.level==='MODERATE'?'moderate':'recovered',level:riskSummary.worst.level,title:`Test alert · ${riskSummary.worst.level}`,body:riskSummary.worst.text,read:false,createdAt:new Date().toISOString()};
  setAlerts(prev=>[sampleAlert,...prev].slice(0,30));
  setAlert(`${sampleAlert.title} — ${sampleAlert.body}`);
  if(p==='granted'){scheduleDeviceNotification({id:Date.now()%2147483647,title:`RailRelay: ${sampleAlert.title}`,body:sampleAlert.body,at:new Date()}).catch(()=>{});}
 };
 const fetchAlternatives=useCallback(async({nextDay=false,fresh=false}={})=>{
  const legs=legsRef.current;
  if(!legs.length)return;
  const hasConnection=legs.length>=2;
  const targetIndex=hasConnection?1:0;
  const targetLeg=legs[targetIndex];
  const after=hasConnection?fmt(mins(legs[0].arrival||'00:00')+Number(legs[0].delay||0)):(targetLeg.departure||'00:00');
  setAlternatives(prev=>({...prev,loading:true,error:''}));
  try{
   const params=new URLSearchParams({
    from:targetLeg.from||'',
    to:targetLeg.to||'',
    fromCode:targetLeg.stationFromCode||targetLeg.fromCode||'',
    toCode:targetLeg.stationToCode||targetLeg.toCode||'',
    date:journey.date||new Date().toISOString().slice(0,10),
    after,
    buffer:String(journey.buffer||8),
    excludeTrain:targetLeg.train||'',
    ...(nextDay?{nextDay:'1'}:{}),
    ...(fresh?{fresh:'1'}:{})
   });
   const r=await apiFetch(`/api/alternatives?${params}`);
   const body=await r.json().catch(()=>({}));
   if(body?.quota)setQuota(body.quota);
   if(!r.ok)throw new Error(body.error||`Alternatives lookup failed (${r.status})`);
   setAlternatives({loading:false,targetIndex,after,...body});
  }catch(e){
   setAlternatives({loading:false,available:false,error:e.message||'Could not load alternative trains.'});
  }
 },[journey.date,journey.buffer]);
 useEffect(()=>{
  setAlternatives(null);
  lastAutoAltKeyRef.current='';
 },[trackedKey,journey.date]);
 useEffect(()=>{
  if(journey.legs.length<2)return;
  if(!['HIGH RISK','MISSED'].includes(risk.level))return;
  const leg0=journey.legs[0],leg1=journey.legs[1];
  const canQuery=isIndianTrain(leg0?.train)||isIndianTrain(leg1?.train)||Boolean(leg1?.stationFromCode||leg1?.fromCode);
  if(!canQuery)return;
  const autoKey=`${trackedKey}:${journey.date}:${risk.level}`;
  if(lastAutoAltKeyRef.current===autoKey)return;
  lastAutoAltKeyRef.current=autoKey;
  fetchAlternatives({nextDay:false,fresh:false});
 },[risk.level,trackedKey,journey.date,fetchAlternatives]);
 const applyAlternative=alt=>{
  const targetIdx=journey.legs.length>=2?1:0;
  setJourney(j=>({
   ...j,
   legs:j.legs.map((l,i)=>i!==targetIdx?l:{
    ...l,
    train:alt.trainNumber,
    trainName:alt.trainName||l.trainName,
    operator:alt.trainType||l.operator||'Indian Railways',
    from:alt.fromName||l.from,
    fromCode:alt.fromCode||l.fromCode,
    stationFromCode:alt.fromCode||l.stationFromCode,
    to:alt.toName||l.to,
    toCode:alt.toCode||l.toCode,
    stationToCode:alt.toCode||l.stationToCode,
    departure:alt.departure,
    arrival:alt.arrival,
    delay:Number(alt.delayMinutes||0),
    platform:alt.platform||l.platform||''
   })
  }));
  setAlternatives(null);
  setAlert(`Switched to ${alt.trainNumber} · ${alt.trainName} (${alt.departure} → ${alt.arrival}).`);
 };
 const toggleNotifications=()=>{setAssistant(false);setNotificationsOpen(v=>!v);};
 const unreadAlerts=alerts.filter(a=>!a.read);
 const hasCriticalAlert=unreadAlerts.some(a=>a.level==='HIGH RISK'||a.level==='MISSED'||a.kind==='delay-surge');
 return <AppShell activeTab={tab} onNavigate={setTab} mobile={mobile} setMobile={setMobile} hasRisk={riskSummary.worst.level!=='LOW'} unreadCount={unreadAlerts.length} hasCriticalAlert={hasCriticalAlert} notificationsOpen={notificationsOpen} onNotifications={toggleNotifications} onToggleMonitoring={()=>setMonitoringEnabled(v=>!v)} monitoringEnabled={monitoringEnabled} onHelp={()=>{setNotificationsOpen(false);setAssistant(v=>!v);}}>
 {tab==='history'?<HistoryView journeys={history}/>:tab==='explore'?<LiveHub onTrack={train=>{setTab('journey');setJourney(j=>({...j,legs:j.legs.map((l,i)=>i===0?{...l,train}:l)}))}} onSave={plan=>{setJourney(j=>({...j,source:plan.source,destination:plan.destination,date:plan.date,legs:plan.legs,buffer:j.buffer}));setTab('journey')}}/>:<JourneyDashboard journey={journey} setJourney={setJourney} risk={risk} lastUpdate={lastUpdate} statusData={statusData} alternatives={alternatives} onFindAlternatives={fetchAlternatives} onSelectAlternative={applyAlternative} refreshing={refreshing} refreshStatus={refreshStatus} quota={quota} weather={weather} saveHistory={saveHistory} updateLeg={updateLeg} setEditing={setEditing} monitoringEnabled={monitoringEnabled}/>}
 {editing&&<JourneyEditor journey={journey} setJourney={setJourney} onClose={()=>setEditing(false)} addLeg={addLeg} deleteLeg={deleteLeg}/>}{alert&&<div className="toast"><Check size={15}/>{alert}<button onClick={()=>setAlert('')}><X size={14}/></button></div>}<NotificationCenter open={notificationsOpen} onClose={()=>setNotificationsOpen(false)} alerts={alerts} onMarkAllRead={()=>setAlerts(prev=>prev.map(a=>a.read?a:{...a,read:true}))} onClear={()=>setAlerts([])} prefs={notifyPrefs} onUpdatePrefs={setNotifyPrefs} permission={permission} onEnablePermission={enableNotifications} onSendTest={sendTestNotification}/>{assistant&&<div className="assistant"><button className="assistant-close" onClick={()=>setAssistant(false)}><X size={16}/></button><span className="label">TRAVEL ASSISTANT</span><h3>Your journey, simply explained</h3><p>{risk.text} {risk.level==='LOW'?'Your connection currently has room for your transfer buffer.':'Keep an eye on updates, and check the suggested next service if your arrival slips further.'}</p><button onClick={()=>setAssistant(false)}>Got it <ArrowRight size={13}/></button></div>}</AppShell>
}






