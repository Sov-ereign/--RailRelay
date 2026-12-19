import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDown, ArrowRight, ArrowUpRight, Bell, BellRing, CalendarDays, Check, ChevronDown, CircleHelp, Clock3, History, Home, MapPin, Menu, Plus, RefreshCw, Search, Settings2, ShieldAlert, SlidersHorizontal, TrainFront, Trash2, TriangleAlert, X } from 'lucide-react';
import RiskPanel from './components/RiskPanel.jsx';
import JourneyEditor from './components/JourneyEditor.jsx';
import HistoryView from './components/HistoryView.jsx';
import HomeView from './components/HomeView.jsx';
import LiveHub from './components/LiveHub.jsx';
import SpotTrainView from './components/SpotTrainView.jsx';
import JourneyDashboard from './components/JourneyDashboard.jsx';
import AppShell from './components/AppShell.jsx';
import NotificationCenter from './components/NotificationCenter.jsx';
import TravelAssistant from './components/TravelAssistant.jsx';
import { apiErrorMessage, apiFetch, authenticatedApiFetch, syncDevicePushToken } from './services/api.js';
import { usePersistentState } from './hooks/usePersistentState.js';
import { getNotificationPermission, isNative, listenForNativeResume, refreshNativePushToken, registerLocalNotificationActionHandler, registerNativePush, requestNotificationAccess, resolveNotificationNavigation, resolveRiskNotificationChannel, scheduleDeviceNotification } from './platform/native.js';
import { dismissRingingAlarm, getTrainAlarmSnapshot, initializeTrainAlarms, subscribeTrainAlarms } from './services/trainAlarm.js';
import { DEFAULT_NOTIFY_PREFS, evaluateRiskNotifications, formatMinutes as fmt, getHighestRiskConnection, getJourneyRiskSummary, mergeServerAlerts, minutesOfDay as mins } from './domain/journey.js';

const LIVE_POLL_MS = 5 * 60 * 1000;
const isIndianTrain = t => /^[0-9A-Za-z\s_/-]{1,20}$/.test(String(t || '').trim());
const hhmm = v => { const m = String(v || '').match(/(\d{2}:\d{2})/); return m ? m[1] : '00:00'; };

export default function App(){
 const [journey,setJourney]=usePersistentState('railrelay-journey',null);
 const [history,setHistory]=usePersistentState('railrelay-history',[]);
 const [alerts,setAlerts]=usePersistentState('railrelay-alerts',[]);
 const [notifyPrefs,setNotifyPrefs]=usePersistentState('railrelay-notify-prefs',DEFAULT_NOTIFY_PREFS);
 const [monitoringEnabled,setMonitoringEnabled]=usePersistentState('railrelay-monitoring-enabled',true);
 const [passengerPhone,setPassengerPhone]=usePersistentState('railrelay-passenger-phone','');
 const [baseline,setBaseline]=usePersistentState('railrelay-risk-baseline',null);
 const [tab,setTab]=useState('home'),[previousTab,setPreviousTab]=useState('explore'),[spotTrain,setSpotTrain]=useState(''),[menuOpen,setMenuOpen]=useState(false),[editing,setEditing]=useState(false),[alert,setAlert]=useState(''),[weather,setWeather]=useState(null),[statusData,setStatusData]=useState(null),[alternatives,setAlternatives]=useState(null),[quota,setQuota]=useState(null),[awsInfo,setAwsInfo]=useState(null),[refreshing,setRefreshing]=useState(false),[quickTracking,setQuickTracking]=useState(false),[lastUpdate,setLastUpdate]=useState(new Date()),[assistant,setAssistant]=useState(false),[assistantMode,setAssistantMode]=useState('briefing'),[notificationsOpen,setNotificationsOpen]=useState(false),[profileOpen,setProfileOpen]=useState(false),[searchSeed,setSearchSeed]=useState(''),[trackSeed,setTrackSeed]=useState(''),[permission,setPermission]=useState('default'),[pushStatus,setPushStatus]=useState({supported:isNative(),registered:false,error:''}),[alarmState,setAlarmState]=useState(()=>getTrainAlarmSnapshot());
 useEffect(()=>{const cleanupAlarms=initializeTrainAlarms();const unsub=subscribeTrainAlarms(setAlarmState);return()=>{unsub();cleanupAlarms();};},[]);
 const activeJourney=journey?.id==='demo'?null:journey;
 const risk=useMemo(()=>getHighestRiskConnection(activeJourney),[activeJourney]);
 const riskSummary=useMemo(()=>getJourneyRiskSummary(activeJourney),[activeJourney]);
 const legsRef=useRef(activeJourney?.legs||[]);
 legsRef.current=activeJourney?.legs||[];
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
 const pushCleanupRef=useRef(()=>{});
 const localTapCleanupRef=useRef(()=>{});
 const pushStatusRef=useRef(pushStatus);
 pushStatusRef.current=pushStatus;
 const activeJourneyIdRef=useRef(activeJourney?.id||'');
 activeJourneyIdRef.current=activeJourney?.id||'';
 const trackedKey=activeJourney?`${activeJourney.date}:${activeJourney.destination}|`+activeJourney.legs.map(l=>`${l.train}:${l.from}:${l.to}:${l.stationFromCode||l.fromCode||''}:${l.stationToCode||l.toCode||''}`).join('|'):'';

 const refreshStatus=useCallback(async(fresh=false)=>{
  const legs=legsRef.current,leg0=legs[0];
  if(!leg0)return;
  setRefreshing(true);
  lastFetchRef.current=Date.now();
  try{
   const weatherStations=[...new Map(legs.flatMap(l=>[{name:l.from,code:l.stationFromCode||l.fromCode},{name:l.to,code:l.stationToCode||l.toCode}]).filter(s=>s.name).map(s=>{const code=String(s.code||'').trim().toUpperCase();const key=code||String(s.name).trim().toLocaleLowerCase();return [key,{...s,code,key}]})).values()];
   const weatherPromise=Promise.all(weatherStations.map(async station=>{try{const params=new URLSearchParams({station:station.name,...(station.code?{stationCode:station.code}:{})});const r=await apiFetch(`/api/weather?${params}`),body=await r.json();return {...body,station:body.station||station.name,key:station.key,available:Boolean(r.ok&&body.available),error:body.error||body.message||(!r.ok?'Weather is unavailable.':undefined)}}catch(e){return {available:false,source:'open-meteo',station:station.name,key:station.key,error:e.message||'Weather unavailable.'}}}));
   const forecastStation=weatherStations.at(-1)||{name:leg0.to,code:leg0.stationToCode||leg0.toCode};
   const forecastParams=new URLSearchParams({station:forecastStation.name||leg0.to,date:activeJourney.date||'',...(forecastStation.code?{stationCode:forecastStation.code}:{})});
   const forecastPromise=apiFetch(`/api/weather/forecast?${forecastParams}`).then(async r=>{const body=await r.json();return {...body,available:Boolean(r.ok&&body.available),message:body.message||body.error||(!r.ok?'Forecast is unavailable.':undefined)}}).catch(()=>({available:false,source:'open-meteo',message:'Forecast is unavailable.'}));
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
     else setStatusData({available:false,source:'error',error:apiErrorMessage(first.body,first.status),quota:first.body?.quota||null});
   }
   const updates=new Map();
   for(const res of statusResults){
    if(res.body?.quota)setQuota(res.body.quota);
    if(res.ok&&res.body?.available&&res.body?.source==='ntes')updates.set(res.legId,res.body);
   }
   if(updates.size>0){
    const parseNtesStopDate=(raw,startDate)=>{
     const m=String(raw||'').match(/(\d{2})-([A-Za-z]{3})/);
     if(!m)return '';
     const months=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
     const mi=months.indexOf(m[2].toLowerCase());
     if(mi<0)return '';
     const yrMatch=String(startDate||'').match(/(\d{4})/);
     const yr=yrMatch?Number(yrMatch[1]):new Date().getFullYear();
     return `${yr}-${String(mi+1).padStart(2,'0')}-${m[1]}`;
    };
    setJourney(j=>{
     let changed=false;
     const nextLegs=j.legs.map(l=>{
      const u=updates.get(l.id);
      if(!u)return l;
      const liveDelay=u.overallDelayMinutes!=null&&Number.isFinite(Number(u.overallDelayMinutes))?Number(u.overallDelayMinutes):Number(u.delayMinutes||0);
      const nextDelay=(u.isLive||u.toStop?.delayArrival!=null)?Math.max(0,liveDelay):l.delay;
      const nextPlatform=u.platform||l.platform;
      const nextArrDate=parseNtesStopDate(u.toStop?.scheduledArrival||u.toStop?.arrival,u.startDate)||l.arrivalDate||'';
      const nextDepDate=parseNtesStopDate(u.fromStop?.scheduledDeparture||u.fromStop?.departure,u.startDate)||l.departureDate||'';
      if(nextDelay===l.delay&&nextPlatform===l.platform&&nextArrDate===(l.arrivalDate||'')&&nextDepDate===(l.departureDate||''))return l;
      changed=true;
      return {...l,delay:nextDelay,platform:nextPlatform,...(nextArrDate?{arrivalDate:nextArrDate}:{}),...(nextDepDate?{departureDate:nextDepDate}:{})};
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
  const syncJourneyAndAlerts=useCallback(async(journeyIdOverride='')=>{
   const targetId=String(journeyIdOverride||activeJourneyIdRef.current||'').trim();
   if(!targetId)return;
   try{
    const [jr,ar]=await Promise.all([
     authenticatedApiFetch(`/api/journeys/${encodeURIComponent(targetId)}`).catch(()=>null),
     authenticatedApiFetch(`/api/alerts/${encodeURIComponent(targetId)}`).catch(()=>null)
    ]);
    if(jr?.ok){
     const jBody=await jr.json().catch(()=>null);
     if(jBody?.id&&Array.isArray(jBody?.legs)&&jBody.legs.length>0){
      const currentId=activeJourneyIdRef.current;
      if(!currentId||currentId===jBody.id){
       setJourney(prev=>{
        if(!prev||prev.id!==jBody.id)return jBody;
        const legsChanged=prev.legs.length!==jBody.legs.length||prev.legs.some((l,idx)=>l.delay!==jBody.legs[idx]?.delay||l.platform!==jBody.legs[idx]?.platform);
        return legsChanged?{...prev,...jBody}:prev;
       });
      }
     }
    }
    if(ar?.ok){
     const aBody=await ar.json().catch(()=>null);
     if(Array.isArray(aBody?.alerts)&&aBody.alerts.length>0){
      setAlerts(prev=>mergeServerAlerts(prev,aBody.alerts,prefsRef.current?.cooldownMinutes));
     }
    }
   }catch{}
  },[]);
  const handleNotificationNavigation=useCallback(extra=>{
   const nav=resolveNotificationNavigation(extra);
   setProfileOpen(false);
   setMenuOpen(false);
   setAssistant(false);
   if(nav.tab==='spot'){
    setNotificationsOpen(false);
    if(nav.train)setSpotTrain(nav.train);
    setTab('spot');
    return;
   }
   if(nav.tab==='explore'){
    setNotificationsOpen(false);
    if(nav.train)setTrackSeed(nav.train);
    setTab('explore');
    return;
   }
   setTab('journey');
   setNotificationsOpen(Boolean(nav.openNotifications));
   syncJourneyAndAlerts(nav.journeyId);
  },[syncJourneyAndAlerts]);
  const setupPushRegistration=useCallback(async({requestPermission=false}={})=>{
  if(!isNative())return;
  pushCleanupRef.current?.();
  const reg=await registerNativePush({
   requestPermission,
   onToken:async token=>{
    if(!token)return;
    try{
     const enabled=prefsRef.current?.enabled!==false;
     const res=await syncDevicePushToken(token,enabled);
     setPushStatus({supported:true,registered:Boolean(res?.registered),error:''});
     const jId=activeJourneyIdRef.current;
     if(jId){
      await authenticatedApiFetch(`/api/journeys/${encodeURIComponent(jId)}/push`,{
       method:'PUT',
       headers:{'Content-Type':'application/json'},
       body:JSON.stringify({enabled})
      }).catch(()=>{});
     }
    }catch(e){
     setPushStatus({supported:true,registered:false,error:e?.message?String(e.message).slice(0,160):'Could not sync push notifications with server.'});
    }
   },
   onError:err=>{
    const msg=String(err?.error||err?.message||'Push notifications are unavailable on this device.').slice(0,160);
    setPushStatus(prev=>({...prev,supported:true,registered:false,error:msg}));
   },
   onPushReceived:notif=>{
    const data=notif?.data||{};
    const title=notif?.title||data.title||'Connection update';
    const body=notif?.body||data.body||'Check your journey status.';
    const dedupeKey=data.dedupeKey||'';
    const incomingId=data.alertId||`fcm-${Date.now()}`;
    const nowMs=Date.now();
    const cooldownMs=Math.max(1,Number(prefsRef.current?.cooldownMinutes||10))*60000;
    const isDup=alertsRef.current.some(a=>a.id===incomingId||(dedupeKey&&a.dedupeKey===dedupeKey&&nowMs-new Date(a.createdAt).getTime()<cooldownMs));
    if(isDup)return;
    const item={id:incomingId,dedupeKey,kind:data.kind||'alert',level:data.level||'HIGH RISK',title:title.replace(/^RailRelay:\s*/,''),body,read:false,createdAt:data.createdAt||new Date().toISOString()};
    setAlerts(prev=>[item,...prev].slice(0,30));
    setAlert(`${item.title} — ${item.body}`);
   },
   onPushAction:action=>{
    handleNotificationNavigation({targetTab:'journey',...(action?.notification?.data||{})});
   }
  });
  pushCleanupRef.current=reg.cleanup||(()=>{});
 },[handleNotificationNavigation]);
 const syncNativeNotificationPermission=useCallback(async()=>{
  try{
   const p=await getNotificationPermission();
   setPermission(p);
   if(!isNative())return p;
   if(p==='granted'){
    if(!pushStatusRef.current.registered){
     await setupPushRegistration({requestPermission:false});
    }
   }else{
    pushCleanupRef.current?.();
    pushCleanupRef.current=()=>{};
    setPushStatus(prev=>prev.registered?{...prev,registered:false}:prev);
   }
   return p;
  }catch{
   return permissionRef.current;
  }
 },[setupPushRegistration]);
 useEffect(()=>{
  if(!monitoringEnabled)return;
  refreshStatus(false);
  const id=setInterval(()=>{if(document.visibilityState==='visible')refreshStatus(false);},LIVE_POLL_MS);
  const refreshIfStale=()=>{if(Date.now()-lastFetchRef.current>=LIVE_POLL_MS)refreshStatus(false);};
  const onVisible=()=>{if(document.visibilityState==='visible')refreshIfStale();};
  document.addEventListener('visibilitychange',onVisible);
  let disposed=false,removeResumeListener=()=>{};
  listenForNativeResume(refreshIfStale).then(remove=>{if(disposed)remove();else removeResumeListener=remove;});
  return()=>{disposed=true;removeResumeListener();clearInterval(id);document.removeEventListener('visibilitychange',onVisible);};
 },[refreshStatus,monitoringEnabled]);
 useEffect(()=>{
  const onNativeResume=()=>{
   syncNativeNotificationPermission().then(p=>{if(p==='granted')refreshNativePushToken().catch(()=>{});});
   if(activeJourneyIdRef.current)syncJourneyAndAlerts();
  };
  let disposed=false,removeResumeListener=()=>{};
  listenForNativeResume(onNativeResume).then(remove=>{if(disposed)remove();else removeResumeListener=remove;});
  return()=>{disposed=true;removeResumeListener();};
 },[syncNativeNotificationPermission,syncJourneyAndAlerts]);
 useEffect(()=>{
  if(journey?.id==='demo')setJourney(null);
 },[journey?.id]);
 useEffect(()=>{
  let disposed=false;
  syncNativeNotificationPermission();
  registerLocalNotificationActionHandler({
   onAction:({extra})=>{
    if(!disposed)handleNotificationNavigation(extra);
   }
  }).then(reg=>{
   if(disposed)reg.cleanup?.();
   else localTapCleanupRef.current=reg.cleanup||(()=>{});
  }).catch(()=>{});
  apiFetch('/api/health').then(r=>r.json()).then(h=>{if(!disposed&&(h?.aws||h?.fcmConfigured!==undefined))setAwsInfo({...(h.aws||{}),fcmConfigured:Boolean(h.fcmConfigured),storeMode:h.storeMode});}).catch(()=>{});
  if(!activeJourney){
   authenticatedApiFetch('/api/journeys').then(r=>r.ok?r.json():null).then(d=>{
    if(disposed)return;
    const saved=d?.journeys?.find(j=>j?.id!=='demo'&&Array.isArray(j?.legs)&&j.legs.length>0);
    if(saved)setJourney(saved);
   }).catch(()=>{});
  }else{
   syncJourneyAndAlerts(activeJourney.id);
  }
  return()=>{disposed=true;pushCleanupRef.current?.();localTapCleanupRef.current?.();};
 },[syncNativeNotificationPermission,handleNotificationNavigation,syncJourneyAndAlerts]);
 const syncJourneyCloud=useCallback(async(phoneOverride=passengerPhone)=>{
  if(!activeJourney||!activeJourney.legs?.length)return false;
  try{
   const id=activeJourney.id||'active';
   const pushEnabled=Boolean(notifyPrefs?.enabled!==false&&permission==='granted'&&isNative());
   const r=await authenticatedApiFetch(`/api/journeys/${encodeURIComponent(id)}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...activeJourney,id,monitoringEnabled,notifyPrefs,passengerPhone:phoneOverride,pushEnabled})});
   return r.ok;
  }catch{return false;}
 },[activeJourney,monitoringEnabled,notifyPrefs,passengerPhone,permission]);
 useEffect(()=>{syncJourneyCloud();},[trackedKey,monitoringEnabled,notifyPrefs?.enabled,permission]);
 useEffect(()=>{
  if(!activeJourney?.legs?.length){setBaseline(null);return;}
  const timer=setTimeout(()=>{
   const result=evaluateRiskNotifications({journey:activeJourney,previousBaseline:baselineRef.current,prefs:prefsRef.current,existingAlerts:alertsRef.current});
   setBaseline(result.nextBaseline);
   if(result.alerts.length>0){
    setAlerts(prev=>[...result.alerts,...prev].slice(0,30));
    const lead=result.alerts[0];
    setAlert(`${lead.title} — ${lead.body}`);
    if(permissionRef.current==='granted'){
     result.alerts.forEach((a,idx)=>{
      scheduleDeviceNotification({id:(Date.now()+idx)%2147483647,title:`RailRelay: ${a.title}`,body:a.body,at:new Date(),channelId:resolveRiskNotificationChannel(a.level,a.kind),extra:{kind:a.kind||'risk-alert',level:a.level,alertId:a.id,dedupeKey:a.dedupeKey||'',journeyId:activeJourney.id||'',targetTab:'journey'}}).catch(()=>{});
     });
    }
    result.alerts.forEach(a=>{
     authenticatedApiFetch('/api/alerts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({journeyId:activeJourney.id||'active',status:a.level,kind:a.kind,title:a.title,message:`${a.title}: ${a.body}`,notify:Boolean(awsInfo?.snsConfigured&&passengerPhone),phoneNumber:passengerPhone})}).catch(()=>{});
    });
   }
  },700);
  return()=>clearTimeout(timer);
 },[activeJourney,notifyPrefs]);
 const updateLeg=(id,key,val)=>setJourney(j=>j?({...j,legs:j.legs.map(l=>l.id===id?{...l,[key]:val}:l)}):j);
 const saveHistory=()=>{if(!activeJourney)return;setHistory(h=>[{...activeJourney,recorded:new Date().toISOString(),risk:riskSummary.worst.level},...h].slice(0,20));setAlert('Journey saved to your history.');};
 const quickTrackTrain=async(trainNo)=>{
  setQuickTracking(true);
  try{
   const [lr,sr]=await Promise.all([apiFetch(`/api/trains/${encodeURIComponent(trainNo)}/live?authoritative=true`),apiFetch(`/api/trains/${encodeURIComponent(trainNo)}/schedule`)]);
   const [lj,sj]=await Promise.all([lr.json().catch(()=>({})),sr.json().catch(()=>({}))]);
    if(!lr.ok&&!sr.ok)throw new Error(apiErrorMessage(lj,lr.status)||apiErrorMessage(sj,sr.status));
   const live=lj.data??lj,sched=sj.data??sj;
   const route=live?.route?.length?live.route:(sched?.route||[]);
   if(route.length<2)throw new Error('Could not find route stops for this train number.');
   const first=route[0],last=route.at(-1);
   const id=(typeof crypto!=='undefined'&&crypto.randomUUID)?crypto.randomUUID():`trip-${Date.now()}`;
   setJourney({
    id,
    source:first.stationName,
    destination:last.stationName,
    date:live?.startDate||new Date().toISOString().slice(0,10),
    buffer:8,
    legs:[{
     id:Date.now(),
     from:first.stationName,
     fromCode:first.stationCode,
     stationFromCode:first.stationCode,
     to:last.stationName,
     toCode:last.stationCode,
     stationToCode:last.stationCode,
     operator:live?.train?.type||sched?.train?.type||'Indian Railways',
     train:live?.trainNumber||trainNo,
     trainName:live?.trainName||sched?.trainName||'',
     departure:hhmm(first.scheduledDeparture||first.expectedDeparture),
     arrival:hhmm(last.scheduledArrival||last.expectedArrival),
     delay:Number(live?.delayMinutes||0),
     platform:last.platform||first.platform||''
    }]
   });
   setAlert(`Now tracking ${trainNo} (${first.stationCode} → ${last.stationCode}).`);
  }catch(e){
   setAlert(e.message||'Could not load train.');
  }finally{
   setQuickTracking(false);
  }
 };
 const [previousJourneys,setPreviousJourneys]=useState([]);
 const switchFogTrain=opt=>{if(!opt?.trainNumber||!activeJourney)return;setPreviousJourneys(prev=>[...prev,activeJourney]);const optDest=String(opt.destinationStation?.code||'').trim().toUpperCase();const newLeg={id:Date.now(),from:opt.boardingStation?.name||opt.boardingStation?.code||activeJourney.source,fromCode:opt.boardingStation?.code||'',stationFromCode:opt.boardingStation?.code||'',to:opt.destinationStation?.name||opt.destinationStation?.code||activeJourney.destination,toCode:optDest,stationToCode:optDest,operator:opt.trainType||'Indian Railways',train:opt.trainNumber,trainName:opt.trainName||'',departure:opt.expectedDeparture||opt.scheduledDeparture||'00:00',arrival:opt.expectedArrival||opt.scheduledArrival||'00:00',delay:Number(opt.delayMinutes||0),platform:opt.platform||''};setJourney(prev=>{if(!prev)return prev;const leg1Dest=String(prev.legs?.[0]?.stationToCode||prev.legs?.[0]?.toCode||'').trim().toUpperCase();const keepOnward=prev.legs.length>1&&optDest&&leg1Dest&&optDest===leg1Dest;const nextLegs=keepOnward?[newLeg,...prev.legs.slice(1)]:[newLeg];return {...prev,source:nextLegs[0].from,destination:nextLegs.at(-1).to,legs:nextLegs};});setAlert(`Switched to ${opt.trainNumber} · ${opt.trainName||''} from ${newLeg.from}.`);};
 const undoFogSwitch=()=>{setPreviousJourneys(prev=>{if(!prev.length)return prev;const last=prev[prev.length-1];setJourney(last);const t=last?.legs?.[0];setAlert(`Switched back to ${t?.train||'previous train'}${t?.trainName?` · ${t.trainName}`:''}.`);return prev.slice(0,-1);});};
 const clearJourney=()=>{const prevId=activeJourney?.id;if(prevId){authenticatedApiFetch(`/api/journeys/${encodeURIComponent(prevId)}/push`,{method:'DELETE'}).catch(()=>{});}setPreviousJourneys([]);setJourney(null);setStatusData(null);setAlternatives(null);setWeather(null);setBaseline(null);setAlert('Cleared active journey.');};
 const enableNotifications=async()=>{const allowed=await requestNotificationAccess().catch(()=>false);const p=await getNotificationPermission().catch(()=>allowed?'granted':'denied');setPermission(p);if(allowed&&isNative())await setupPushRegistration({requestPermission:true});setAlert(allowed?'Device notifications enabled for connection risk changes.':'Device notifications were not enabled.');};
 const sendTestNotification=async()=>{
  let p=permission;
  if(p!=='granted'){
   const allowed=await requestNotificationAccess().catch(()=>false);
   p=await getNotificationPermission().catch(()=>allowed?'granted':'denied');
   setPermission(p);
   if(allowed&&isNative())await setupPushRegistration({requestPermission:true});
  }
  const sampleAlert={id:`test-${Date.now()}`,dedupeKey:`test-${Date.now()}`,kind:riskSummary.worst.level==='MISSED'?'missed':riskSummary.worst.level==='HIGH RISK'?'high-risk':riskSummary.worst.level==='MODERATE'?'moderate':'recovered',level:riskSummary.worst.level,title:`Test alert · ${riskSummary.worst.level}`,body:riskSummary.worst.text,read:false,createdAt:new Date().toISOString()};
  setAlerts(prev=>[sampleAlert,...prev].slice(0,30));
  setAlert(`${sampleAlert.title} — ${sampleAlert.body}`);
  if(p==='granted'){scheduleDeviceNotification({id:Date.now()%2147483647,title:`RailRelay: ${sampleAlert.title}`,body:sampleAlert.body,at:new Date(),channelId:resolveRiskNotificationChannel(sampleAlert.level,sampleAlert.kind),extra:{kind:'test',level:sampleAlert.level,alertId:sampleAlert.id,journeyId:activeJourney?.id||'',targetTab:'journey'}}).catch(()=>{});}
 };
 const fetchAlternatives=useCallback(async({nextDay=false,fresh=false}={})=>{
  const legs=legsRef.current;
  if(!legs.length||!activeJourney)return;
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
    date:activeJourney.date||new Date().toISOString().slice(0,10),
    after,
    buffer:String(activeJourney.buffer||8),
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
 },[activeJourney?.date,activeJourney?.buffer]);
 useEffect(()=>{
  setAlternatives(null);
  lastAutoAltKeyRef.current='';
 },[trackedKey,activeJourney?.date]);
 useEffect(()=>{
  if(!activeJourney||activeJourney.legs.length<2)return;
  if(!['HIGH RISK','MISSED'].includes(risk.level))return;
  const leg0=activeJourney.legs[0],leg1=activeJourney.legs[1];
  const canQuery=isIndianTrain(leg0?.train)||isIndianTrain(leg1?.train)||Boolean(leg1?.stationFromCode||leg1?.fromCode);
  if(!canQuery)return;
  const autoKey=`${trackedKey}:${activeJourney.date}:${risk.level}`;
  if(lastAutoAltKeyRef.current===autoKey)return;
  lastAutoAltKeyRef.current=autoKey;
  fetchAlternatives({nextDay:false,fresh:false});
 },[risk.level,trackedKey,activeJourney?.date,fetchAlternatives]);
 const applyAlternative=alt=>{
  if(!activeJourney)return;
  const targetIdx=activeJourney.legs.length>=2?1:0;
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
 const saveCloudPhone=async(phone)=>{
  setPassengerPhone(phone);
  const ok=await syncJourneyCloud(phone);
  setAlert(ok?(phone?`Synced ${phone} to ${awsInfo?.dynamoConfigured?'DynamoDB':'backend'} for SMS alerts.`:'Cloud journey settings synced.'):'Could not reach backend to sync.');
 };
 const sendTestSms=async(phone)=>{
  try{
   const r=await authenticatedApiFetch('/api/alerts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({journeyId:activeJourney?.id||'active',status:riskSummary.worst.level,kind:'test',title:'RailRelay test alert',message:`RailRelay test: ${riskSummary.worst.text}`,notify:true,phoneNumber:phone})});
   const body=await r.json().catch(()=>({}));
   if(!r.ok)throw new Error(body.error||'Test alert failed');
   setAlert(body.sns?.sent?`Sent via AWS SNS (${body.sns.channels.join(', ')}).`:body.sns?.skippedReason||'Alert saved locally; configure AWS SNS for SMS delivery.');
  }catch(e){setAlert(e.message);}
 };
 const toggleNotifications=()=>{setAssistant(false);setProfileOpen(false);setNotificationsOpen(v=>!v);};
 const handleAssistantAction=type=>{
  if(type==='find-backups'){setTab('journey');fetchAlternatives({nextDay:false,fresh:true});setAssistant(false);}
  else if(type==='open-alerts'){setAssistant(false);setNotificationsOpen(true);}
  else if(type==='refresh-status'){refreshStatus(true);}
  else if(type==='bump-buffer'){setJourney(j=>({...j,buffer:Math.min(25,Number(j.buffer||8)+3)}));setAlert('Transfer buffer increased by +3 min for fog.');}
 };
 const openAlertSummary=()=>{setNotificationsOpen(false);setProfileOpen(false);setAssistantMode('alerts');setAssistant(true);};
 useEffect(()=>{
  const raw=new URLSearchParams(globalThis.location?.search||'').get('train');
  const trimmed=String(raw||'').trim();
  if(trimmed&&/^[A-Za-z0-9]{1,10}$/.test(trimmed)){
   setSpotTrain(trimmed);
   setPreviousTab('explore');
   setTab('spot');
  }
 },[]);
 const openSpotTrain=(trainNo='')=>{
  setProfileOpen(false);
  setMenuOpen(false);
  setNotificationsOpen(false);
  setAssistant(false);
  if(tab!=='spot')setPreviousTab(tab);
  if(trainNo)setSpotTrain(String(trainNo).trim());
  setTab('spot');
 };
 const navigateTab=id=>{
  if(id==='spot'){openSpotTrain('');return;}
  setProfileOpen(false);
  setMenuOpen(false);
  setTab(id);
 };
 const openSearch=seed=>{setSearchSeed(seed||'');setProfileOpen(false);setMenuOpen(false);setTab('explore');};
 const openJourney=()=>{setProfileOpen(false);setMenuOpen(false);setTab('journey');};
 const trackFromHome=train=>{setProfileOpen(false);setMenuOpen(false);openSpotTrain(train);};
 const unreadAlerts=alerts.filter(a=>!a.read);
 const hasCriticalAlert=unreadAlerts.some(a=>a.level==='HIGH RISK'||a.level==='MISSED'||a.kind==='delay-surge');
 return <AppShell activeTab={tab} onNavigate={navigateTab} hasRisk={Boolean(activeJourney&&riskSummary.worst.level!=='LOW')} unreadCount={unreadAlerts.length} hasCriticalAlert={hasCriticalAlert} notificationsOpen={notificationsOpen} assistantOpen={assistant} profileOpen={profileOpen} setProfileOpen={setProfileOpen} menuOpen={menuOpen} setMenuOpen={setMenuOpen} onNotifications={toggleNotifications} onToggleMonitoring={()=>setMonitoringEnabled(v=>!v)} monitoringEnabled={monitoringEnabled} onHelp={()=>{setNotificationsOpen(false);setProfileOpen(false);setMenuOpen(false);setAssistant(v=>!v);}}>
 {tab==='spot'?<SpotTrainView initialTrain={spotTrain} activeJourney={activeJourney} onBack={()=>setTab(previousTab==='spot'?'home':previousTab)} onOpenMenu={()=>{setProfileOpen(false);setNotificationsOpen(false);setAssistant(false);setMenuOpen(true);}} onSave={plan=>{const id=(typeof crypto!=='undefined'&&crypto.randomUUID)?crypto.randomUUID():`trip-${Date.now()}`;setJourney({id,source:plan.source,destination:plan.destination,date:plan.date,legs:plan.legs,buffer:activeJourney?.buffer||8});setTab('journey')}} onNotify={setAlert}/>:tab==='home'?<HomeView journey={activeJourney} statusData={statusData} monitoringEnabled={monitoringEnabled} onOpenSearch={openSearch} onOpenJourney={openJourney} onQuickTrack={trackFromHome}/>:tab==='history'?<HistoryView journeys={history}/>:tab==='explore'?<LiveHub initialSearch={searchSeed} onInitialSearchUsed={()=>setSearchSeed('')} initialTrain={trackSeed} onInitialTrainUsed={()=>setTrackSeed('')} onOpenSpotTrain={openSpotTrain} onSave={plan=>{const id=(typeof crypto!=='undefined'&&crypto.randomUUID)?crypto.randomUUID():`trip-${Date.now()}`;setJourney({id,source:plan.source,destination:plan.destination,date:plan.date,legs:plan.legs,buffer:activeJourney?.buffer||8});setTab('journey')}} onTrack={train=>{openSpotTrain(train);}}/>:<JourneyDashboard journey={activeJourney} setJourney={setJourney} risk={risk} lastUpdate={lastUpdate} statusData={statusData} alternatives={alternatives} onFindAlternatives={fetchAlternatives} onSelectAlternative={applyAlternative} onSwitchFogTrain={switchFogTrain} previousFogTrain={previousJourneys.at(-1)?.legs?.[0]||null} onUndoFogSwitch={undoFogSwitch} refreshing={refreshing} refreshStatus={refreshStatus} quota={quota} awsInfo={awsInfo} weather={weather} saveHistory={saveHistory} updateLeg={updateLeg} setEditing={setEditing} onOpenPlanner={()=>openSearch('')} onOpenLiveStatus={openSpotTrain} onQuickTrack={quickTrackTrain} quickTracking={quickTracking} onClearJourney={clearJourney} monitoringEnabled={monitoringEnabled}/>}
 {editing&&<JourneyEditor journey={activeJourney} onSave={draft=>setJourney(draft)} onClose={()=>setEditing(false)}/>}{alarmState.ringingAlarm&&<div className="alarm-ringing-banner" role="alertdialog" aria-live="assertive" aria-label="Station approach alarm"><div className="alarm-ringing-info"><BellRing size={18}/><div><b>Train {alarmState.ringingAlarm.train} approaching {alarmState.ringingAlarm.stopName} ({alarmState.ringingAlarm.stopCode})</b><small>{alarmState.ringingAlarm.minutesBefore} min before scheduled arrival · Loud train alert</small></div></div><button type="button" className="alarm-stop-btn" onClick={dismissRingingAlarm}>Stop alarm</button></div>}{alert&&<div className="toast"><Check size={15}/>{alert}<button onClick={()=>setAlert('')}><X size={14}/></button></div>}<NotificationCenter open={notificationsOpen} onClose={()=>setNotificationsOpen(false)} alerts={alerts} onMarkAllRead={()=>setAlerts(prev=>prev.map(a=>a.read?a:{...a,read:true}))} onClear={()=>setAlerts([])} prefs={notifyPrefs} onUpdatePrefs={setNotifyPrefs} permission={permission} pushStatus={pushStatus} onEnablePermission={enableNotifications} onSendTest={sendTestNotification} onOpenSummary={openAlertSummary} awsInfo={awsInfo} passengerPhone={passengerPhone} onSavePhone={saveCloudPhone} onTestSms={sendTestSms}/><TravelAssistant open={assistant} mode={assistantMode} onChangeMode={setAssistantMode} onClose={()=>setAssistant(false)} journey={activeJourney} riskSummary={riskSummary} statusData={statusData} weather={weather} alternatives={alternatives} alerts={alerts} onAction={handleAssistantAction}/></AppShell>
}






