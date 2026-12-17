export const sampleJourney = { id:'demo',source:'Manchester Piccadilly',destination:'Newcastle',date:new Date().toISOString().slice(0,10),buffer:8,legs:[{id:1,from:'Manchester Piccadilly',to:'York',operator:'TransPennine Express',train:'1P42',departure:'14:12',arrival:'16:03',delay:8,platform:'5'},{id:2,from:'York',to:'Newcastle',operator:'LNER',train:'1D34',departure:'16:15',arrival:'17:08',delay:0,platform:'9'}]};
export const minutesOfDay = value => {const [h,m]=String(value||'00:00').split(':').map(Number);return h*60+m};
export const formatMinutes = value => {
 const m = ((Math.round(Number(value) || 0) % 1440) + 1440) % 1440;
 return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
export const levelClass = value => value.toLowerCase().replace(' ','-');
export function getRisk(journey,index=0){
 if(index>=journey.legs.length-1)return{level:'LOW',slack:null,actual:null,gap:null,text:'Final leg of your journey.'};
 const leg=journey.legs[index],next=journey.legs[index+1];let gap=minutesOfDay(next.departure)-minutesOfDay(leg.arrival);if(gap<0)gap+=1440;
 const actual=gap-Number(leg.delay||0),reserve=Math.max(2,Math.ceil(journey.buffer*.3)),slack=actual-journey.buffer;
 if(actual<=0)return{level:'MISSED',slack,actual,gap,text:`Your train is expected ${Math.abs(actual)} minutes after the next service leaves.`};
 if(slack<reserve)return{level:'HIGH RISK',slack,actual,gap,text:`Only ${actual} minutes to change. Your personal buffer is ${journey.buffer} minutes.`};
 if(slack<journey.buffer+8)return{level:'MODERATE',slack,actual,gap,text:`You have ${actual} minutes to change, a little less room than your usual buffer.`};
 return{level:'LOW',slack,actual,gap,text:`You have ${actual} minutes to change at ${next.from}.`};
}
export function buildTimeline(journey){
 const legs=journey?.legs||[];
 const items=[];
 legs.forEach((leg,i)=>{
  const delay=Math.max(0,Number(leg.delay||0));
  const isFirst=i===0;
  const isLast=i===legs.length-1;
  const next=legs[i+1];
  const transfer=next?getRisk(journey,i):null;
  const prevTransfer=i>0?getRisk(journey,i-1):null;
  const trainLabel=leg.train?` · ${leg.train}`:'';
  const opMeta=[leg.operator,leg.platform?`Platform ${leg.platform}`:null].filter(Boolean).join(' · ');

  items.push({
   id:`dep-${leg.id||i}`,
   time:leg.departure||'--:--',
   tone:prevTransfer?.level==='MISSED'?'missed':prevTransfer?.level==='HIGH RISK'?'expected':'ok',
   title:`${legs.length===1?'Train departs':`Train ${i+1} departs`}${trainLabel}`,
   detail:[leg.from,opMeta].filter(Boolean).join(' · ')
  });

  const transferNote=transfer
   ?(transfer.actual<=0
    ?`Misses ${next.departure} connection by ${Math.abs(transfer.actual)} min`
    :`${transfer.actual} min to change (${journey.buffer} min buffer)`)
   :null;

  if(delay>0){
   const expectedTime=formatMinutes(minutesOfDay(leg.arrival)+delay);
   items.push({
    id:`arr-sched-${leg.id||i}`,
    time:leg.arrival||'--:--',
    tone:'scheduled',
    title:isLast?'Scheduled final arrival':'Scheduled arrival',
    detail:leg.to
   });
   items.push({
    id:`arr-exp-${leg.id||i}`,
    time:expectedTime,
    tone:transfer?.level==='MISSED'?'missed':'expected',
    title:`Expected arrival (+${delay}m)`,
    detail:[leg.to,transferNote].filter(Boolean).join(' · ')
   });
  }else{
   items.push({
    id:`arr-${leg.id||i}`,
    time:leg.arrival||'--:--',
    tone:'ok',
    title:isLast?'Final arrival':'Arrives on time',
    detail:[leg.to,transferNote].filter(Boolean).join(' · ')
   });
  }
 });
 return items;
}

export const RISK_RANK = { LOW: 0, MODERATE: 1, 'HIGH RISK': 2, MISSED: 3 };
export const DEFAULT_NOTIFY_PREFS = { enabled: true, mode: 'smart', delaySurge: true, delayJumpMinutes: 10, cooldownMinutes: 10 };

export function getJourneyRiskSummary(journey){
 const legs=journey?.legs||[];
 if(legs.length<=1){
  const single=getRisk(journey,0);
  return { worst: single, connections: [] };
 }
 const connections=[];
 for(let i=0;i<legs.length-1;i++){
  const r=getRisk(journey,i);
  connections.push({ index: i, fromLeg: legs[i], toLeg: legs[i+1], station: legs[i+1].from || legs[i].to, ...r });
 }
 const worst=[...connections].sort((a,b)=>(RISK_RANK[b.level]??0)-(RISK_RANK[a.level]??0)||(a.slack??999)-(b.slack??999))[0];
 return { worst, connections };
}

export function getJourneySignature(journey){
 const legs=(journey?.legs||[]).map(l=>`${l.train||''}:${l.from||''}->${l.to||''}@${l.departure||''}-${l.arrival||''}`).join('|');
 return `${journey?.id||'active'}::${legs}`;
}

export function snapshotRiskState(journey){
 const summary=getJourneyRiskSummary(journey);
 const connections={};
 for(const c of summary.connections){
  const key=`${c.fromLeg.train||c.index}->${c.toLeg.train||c.index+1}@${c.station}`;
  connections[key]={
   level: c.level,
   delay: Math.max(0, Number(c.fromLeg.delay || 0)),
   actual: c.actual,
   slack: c.slack,
   station: c.station,
   train: c.fromLeg.train || `Train ${c.index+1}`,
   nextTrain: c.toLeg.train || `Train ${c.index+2}`,
   nextDeparture: c.toLeg.departure || '--:--'
  };
 }
 return { journeyKey: getJourneySignature(journey), connections };
}

export function evaluateRiskNotifications({ journey, previousBaseline, prefs = DEFAULT_NOTIFY_PREFS, existingAlerts = [], now = Date.now() }){
 const nextBaseline=snapshotRiskState(journey);
 if(!previousBaseline||previousBaseline.journeyKey!==nextBaseline.journeyKey){
  return { nextBaseline, alerts: [] };
 }
 if(!prefs?.enabled){
  return { nextBaseline, alerts: [] };
 }
 const cooldownMs=Math.max(1,Number(prefs.cooldownMinutes??10))*60000;
 const emitted=[];
 for(const [connKey,next] of Object.entries(nextBaseline.connections)){
  const prev=previousBaseline.connections?.[connKey];
  if(!prev)continue;
  const prevRank=RISK_RANK[prev.level]??0;
  const nextRank=RISK_RANK[next.level]??0;
  let candidate=null;
  if(nextRank>prevRank){
   if(prefs.mode==='critical'&&next.level==='MODERATE')continue;
   const kind=next.level==='MISSED'?'missed':next.level==='HIGH RISK'?'high-risk':'moderate';
   const title=next.level==='MISSED'
    ?`Missed connection at ${next.station}`
    :next.level==='HIGH RISK'
    ?`High connection risk at ${next.station}`
    :`Tighter connection at ${next.station}`;
   const body=next.level==='MISSED'
    ?`${next.train} (+${next.delay}m) arrives after ${next.nextTrain} departs (${next.nextDeparture}).`
    :`${next.level}: only ${next.actual} min to change (buffer ${journey.buffer} min).`;
   candidate={ kind, level: next.level, previousLevel: prev.level, title, body };
  }else if(nextRank<prevRank){
   if(prefs.mode==='critical')continue;
   if(prevRank>=2||nextRank===0){
    candidate={
     kind: 'recovered',
     level: next.level,
     previousLevel: prev.level,
     title: `Connection improved at ${next.station}`,
     body: `${prev.level} → ${next.level}. You now have ${next.actual} min to change.`
    };
   }
  }else if(prefs.delaySurge!==false){
   const delta=next.delay-prev.delay;
   const threshold=nextRank>=1?Number(prefs.delayJumpMinutes||10):15;
   if(delta>=threshold){
    candidate={
     kind: 'delay-surge',
     level: next.level,
     previousLevel: prev.level,
     title: `Delay increased on ${next.train}`,
     body: `Delay rose from +${prev.delay}m to +${next.delay}m. ${next.actual<=0?`Missed by ${Math.abs(next.actual)} min`:`${next.actual} min left at ${next.station}`}.`
    };
   }
  }
  if(!candidate)continue;
  const dedupeKey=candidate.kind==='delay-surge'
   ?`${nextBaseline.journeyKey}::${connKey}::${candidate.kind}::${Math.floor(next.delay/10)}`
   :`${nextBaseline.journeyKey}::${connKey}::${candidate.kind}::${candidate.level}`;
  const recentlySent=existingAlerts.some(a=>a.dedupeKey===dedupeKey&&now-new Date(a.createdAt).getTime()<cooldownMs);
  if(recentlySent)continue;
  emitted.push({
   id: `${now}-${Math.random().toString(36).slice(2,7)}`,
   dedupeKey,
   connKey,
   station: next.station,
   train: next.train,
   ...candidate,
   read: false,
   createdAt: new Date(now).toISOString()
  });
 }
 return { nextBaseline, alerts: emitted };
}
