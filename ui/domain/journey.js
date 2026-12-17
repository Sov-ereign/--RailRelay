export const sampleJourney = { id:'demo',source:'Manchester Piccadilly',destination:'Newcastle',date:new Date().toISOString().slice(0,10),buffer:8,legs:[{id:1,from:'Manchester Piccadilly',to:'York',operator:'TransPennine Express',train:'1P42',departure:'14:12',arrival:'16:03',delay:8,platform:'5'},{id:2,from:'York',to:'Newcastle',operator:'LNER',train:'1D34',departure:'16:15',arrival:'17:08',delay:0,platform:'9'}]};
export const minutesOfDay = value => {const [h,m]=String(value||'00:00').split(':').map(Number);return h*60+m};
export const formatMinutes = value => `${String(Math.floor(Math.max(0,value)/60)).padStart(2,'0')}:${String(Math.max(0,value)%60).padStart(2,'0')}`;
export const levelClass = value => value.toLowerCase().replace(' ','-');
export function buildTimeline(journey){
 return journey.legs.flatMap((leg,index)=>[
  {id:`${leg.id}-departure`,time:leg.departure||'—',title:`${leg.from} · depart`,detail:`Train ${leg.train||'service'}${leg.operator?` · ${leg.operator}`:''}`,tone:'scheduled'},
  {id:`${leg.id}-arrival`,time:formatMinutes(minutesOfDay(leg.arrival||'00:00')+Number(leg.delay||0)),title:`${leg.to} · arrive`,detail:Number(leg.delay||0)>0?`Expected ${leg.delay} min late`:'Scheduled arrival',tone:Number(leg.delay||0)>0?'expected':'scheduled'}
 ]);
}
export function getRisk(journey,index=0){
 if(index>=journey.legs.length-1)return{level:'LOW',slack:null,text:'Final leg of your journey.'};
 const leg=journey.legs[index],next=journey.legs[index+1];let gap=minutesOfDay(next.departure)-minutesOfDay(leg.arrival);if(gap<0)gap+=1440;
 const actual=gap-Number(leg.delay||0),reserve=Math.max(2,Math.ceil(journey.buffer*.3)),slack=actual-journey.buffer;
 if(actual<=0)return{level:'MISSED',slack,text:`Your train is expected ${Math.abs(actual)} minutes after the next service leaves.`};
 if(slack<reserve)return{level:'HIGH RISK',slack,text:`Only ${actual} minutes to change. Your personal buffer is ${journey.buffer} minutes.`};
 if(slack<journey.buffer+8)return{level:'MODERATE',slack,text:`You have ${actual} minutes to change, a little less room than your usual buffer.`};
 return{level:'LOW',slack,text:`You have ${actual} minutes to change at ${next.from}.`};
}
