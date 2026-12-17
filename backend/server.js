import express from 'express';
import { randomUUID } from 'node:crypto';

const app=express();
const corsOrigins=new Set((process.env.CORS_ORIGINS||'http://localhost:5173,http://localhost:8100,capacitor://localhost,http://localhost,https://localhost').split(',').map(x=>x.trim()).filter(Boolean));
app.use((req,res,next)=>{const origin=req.headers.origin;if(origin&&corsOrigins.has(origin)){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT,OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type,Authorization');}if(req.method==='OPTIONS')return res.sendStatus(204);next()});
app.use(express.json({limit:'64kb'}));
const port=Number(process.env.PORT||4000),base='https://api.railradar.in/v1';
const cacheMs=Number(process.env.RAILRADAR_CACHE_MS||180000);
const journeys=new Map(), alerts=new Map(), cache=new Map(), weatherCache=new Map(), weatherPlaces=new Map();
let quota=null;
async function rail(path,options={}){
 if(!process.env.RAILRADAR_API_KEY) {const e=new Error('RailRadar is not configured. Set RAILRADAR_API_KEY in .env.');e.status=503;throw e}
 const url=new URL(base+path);for(const [k,v] of Object.entries(options.query||{}))if(v!==undefined&&v!=='')url.searchParams.set(k,String(v));
 const key=url.toString();const cached=cache.get(key);
 const minFreshAge=options.bypassCache?15000:cacheMs;
 if(cached&&Date.now()-cached.time<minFreshAge)return {...cached.body,_cached:true,_cachedAt:cached.time,_quota:quota};
 const response=await fetch(url,{method:options.method||'GET',headers:{Authorization:`Bearer ${process.env.RAILRADAR_API_KEY}`,Accept:'application/json','Content-Type':'application/json'},body:options.body?JSON.stringify(options.body):undefined,signal:AbortSignal.timeout(12000)});
 const limitMonth=response.headers.get('x-ratelimit-limit-month'),remainingMonth=response.headers.get('x-ratelimit-remaining-month'),limitMin=response.headers.get('x-ratelimit-limit-min'),remainingMin=response.headers.get('x-ratelimit-remaining-min');
 if(limitMonth!==null||remainingMonth!==null)quota={limitMonth:Number(limitMonth),remainingMonth:Number(remainingMonth),limitMin:limitMin!==null?Number(limitMin):null,remainingMin:remainingMin!==null?Number(remainingMin):null,updatedAt:new Date().toISOString()};
 const body=await response.json().catch(()=>({success:false,error:{message:'Invalid response from RailRadar'}}));
 if(!response.ok){const e=new Error(body.error?.message||body.message||`RailRadar error (${response.status})`);e.status=response.status;e.details=body.error||body;throw e}
 const now=Date.now();cache.set(key,{time:now,body});return {...body,_cached:false,_cachedAt:now,_quota:quota};
}
const route=(fn,source='railradar')=>(req,res)=>Promise.resolve(fn(req,res)).catch(e=>res.status(e.status||502).json({error:e.message,details:e.details||null,source,quota}));
app.get('/api/health',(_req,res)=>res.json({ok:true,provider:process.env.RAILRADAR_API_KEY?'railradar':'unconfigured',cacheMs,quota}));
app.get('/api/status',route(async(req,res)=>{
 const train=String(req.query.train||'').trim();
 const fromCode=String(req.query.fromCode||'').trim().toUpperCase();
 const toCode=String(req.query.toCode||'').trim().toUpperCase();
 if(!process.env.RAILRADAR_API_KEY)return res.json({available:false,source:'unconfigured',message:'RailRadar API key is not configured.',quota});
 if(!/^\d{5}$/.test(train))return res.json({available:false,source:'demo',message:'Live tracking requires a 5-digit Indian Railways train number.',quota});
 const resBody=await rail(`/trains/${encodeURIComponent(train)}/live`,{query:{authoritative:'true'},bypassCache:req.query.fresh==='1'});
 const data=resBody.data||{};
 const routeStops=Array.isArray(data.route)?data.route:[];
 const toStop=toCode?routeStops.find(s=>s.stationCode===toCode):null;
 const fromStop=fromCode?routeStops.find(s=>s.stationCode===fromCode):null;
 const rawDelay=toStop?.delayArrival??toStop?.delayDeparture??data.delayMinutes??data.currentLocation?.delayMinutes??0;
 const delayMinutes=Number.isFinite(Number(rawDelay))?Math.max(0,Number(rawDelay)):0;
 const platform=toStop?.platform||fromStop?.platform||'';
 res.json({
  available:true,
  source:'railradar',
  cached:Boolean(resBody._cached),
  cachedAt:resBody._cachedAt?new Date(resBody._cachedAt).toISOString():new Date().toISOString(),
  trainNumber:data.trainNumber||train,
  trainName:data.trainName||data.train?.name||'',
  isLive:Boolean(data.isLive),
  trackingMode:data.trackingMode||null,
  delayMinutes,
  overallDelayMinutes:Number.isFinite(Number(data.delayMinutes))?Math.max(0,Number(data.delayMinutes)):0,
  platform,
  status:data.status||data.currentLocation?.status||(data.isLive?'running':'scheduled'),
  currentLocation:data.currentLocation||null,
  nextHalt:data.nextHalt||null,
  toStop:toStop?{stationCode:toStop.stationCode,stationName:toStop.stationName,scheduledArrival:toStop.scheduledArrival,expectedArrival:toStop.expectedArrival,actualArrival:toStop.actualArrival,delayArrival:toStop.delayArrival??null,platform:toStop.platform||null,status:toStop.status||null}:null,
  fromStop:fromStop?{stationCode:fromStop.stationCode,stationName:fromStop.stationName,scheduledDeparture:fromStop.scheduledDeparture,expectedDeparture:fromStop.expectedDeparture,actualDeparture:fromStop.actualDeparture,delayDeparture:fromStop.delayDeparture??null,platform:fromStop.platform||null,status:fromStop.status||null}:null,
  lastUpdatedAt:data.lastUpdatedAt||null,
  quota:resBody._quota||quota
 });
}));
app.get('/api/stations',route(async(req,res)=>res.json(await rail('/lookup/search/stations',{query:{q:String(req.query.q||'').slice(0,100),limit:10}}))));
app.get('/api/trains/between/:from/:to',route(async(req,res)=>res.json(await rail(`/trains/between/${encodeURIComponent(req.params.from)}/${encodeURIComponent(req.params.to)}`,{query:{date:req.query.date,live:req.query.live||'true',byCity:req.query.byCity}}))));
app.get('/api/trains/:number/live',route(async(req,res)=>res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/live`,{query:{authoritative:req.query.authoritative||'true'}}))));
app.get('/api/trains/:number/schedule',route(async(req,res)=>res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}`))));
app.get('/api/trains/:number/route',route(async(req,res)=>res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/route`))));
app.get('/api/trains/:number/coaches',route(async(req,res)=>res.json(await rail(`/trains/${encodeURIComponent(req.params.number)}/coaches`))));
app.get('/api/stations/:code/live',route(async(req,res)=>res.json(await rail(`/stations/${encodeURIComponent(req.params.code)}/live`,{query:{hours:req.query.hours||4}}))));
app.get('/api/stations/:code/trains',route(async(req,res)=>res.json(await rail(`/stations/${encodeURIComponent(req.params.code)}/trains`))));
app.post('/api/journeys/plan',route(async(req,res)=>res.json(await rail('/journeys/plan',{method:'POST',body:req.body}))));
app.get('/api/alternatives',route(async(req,res)=>res.json(await rail('/trains/between/'+encodeURIComponent(req.query.from||'')+'/'+encodeURIComponent(req.query.to||''),{query:{date:req.query.date,live:true}}))));
app.get('/api/weather',route(async(req,res)=>{
 const station=String(req.query.station||'').trim().slice(0,120);
 if(!station)return res.status(400).json({available:false,error:'A station name is required.'});
 if(!process.env.OPENWEATHER_API_KEY)return res.status(503).json({available:false,source:'unconfigured',error:'OpenWeather API key is not configured.'});
 const cacheKey=station.toLocaleLowerCase();const old=weatherCache.get(cacheKey);
 if(old&&Date.now()-old.cachedAt<600000)return res.json({...old.data,cached:true});
 let place=weatherPlaces.get(cacheKey);
 if(!place){
  const q=station.includes('·')?station.split('·').slice(1).join('·').trim():station;
  const geoUrl=new URL('https://api.openweathermap.org/geo/1.0/direct');geoUrl.searchParams.set('q',`${q},IN`);geoUrl.searchParams.set('limit','1');geoUrl.searchParams.set('appid',process.env.OPENWEATHER_API_KEY);
  const gr=await fetch(geoUrl,{signal:AbortSignal.timeout(10000)});if(!gr.ok){const e=new Error(gr.status===401?'OpenWeather rejected the API key. Check that the key is active.':`OpenWeather geocoding failed (${gr.status}).`);e.status=gr.status===401?503:502;throw e}
  const matches=await gr.json();place=matches?.[0];if(!place)return res.status(404).json({available:false,source:'openweather',station,error:'Could not locate this station for weather lookup.'});weatherPlaces.set(cacheKey,place);
 }
 const weatherUrl=new URL('https://api.openweathermap.org/data/2.5/weather');weatherUrl.searchParams.set('lat',place.lat);weatherUrl.searchParams.set('lon',place.lon);weatherUrl.searchParams.set('units','metric');weatherUrl.searchParams.set('appid',process.env.OPENWEATHER_API_KEY);
 const wr=await fetch(weatherUrl,{signal:AbortSignal.timeout(10000)});if(!wr.ok){const e=new Error(wr.status===401?'OpenWeather rejected the API key. Check that the key is active.':`OpenWeather current-weather request failed (${wr.status}).`);e.status=wr.status===401?503:502;throw e}
 const raw=await wr.json(),condition=raw.weather?.[0],visibilityKm=raw.visibility==null?null:Number((raw.visibility/1000).toFixed(1));
 const isFog=[701,711,721,731,741].includes(condition?.id),poorVisibility=visibilityKm!==null&&visibilityKm<=2;
 const severity=visibilityKm!==null&&visibilityKm<=0.5?'high':isFog?'moderate':poorVisibility?'caution':['Thunderstorm','Rain','Snow'].includes(condition?.main)?'caution':'clear';
 let advisory='No fog or severe visibility issue reported near this station.';
 if(isFog)advisory=visibilityKm!==null&&visibilityKm<=0.5?'Very low visibility reported nearby. Allow extra time around the station and check railway announcements.':'Fog, mist, or haze reported nearby. Allow extra time for outdoor transfers.';
 else if(severity==='caution')advisory=`${condition.main} reported nearby. Allow extra time for outdoor transfers and check railway announcements.`;
 const data={available:true,source:'openweather',station,location:place.name,country:place.country,latitude:place.lat,longitude:place.lon,summary:condition?.description||condition?.main||'Current conditions',condition:condition?.main||'Unknown',conditionId:condition?.id??null,icon:condition?.icon||null,isFog,poorVisibility,visibility:visibilityKm,temperatureC:raw.main?.temp??null,feelsLikeC:raw.main?.feels_like??null,humidity:raw.main?.humidity??null,windSpeedMs:raw.wind?.speed??null,severity,advisory,observedAt:raw.dt?new Date(raw.dt*1000).toISOString():null,updatedAt:new Date().toISOString()};
 weatherCache.set(cacheKey,{cachedAt:Date.now(),data});res.json(data);
},'openweather'));
app.get('/api/weather/forecast',route(async(req,res)=>{
 const station=String(req.query.station||'').trim().slice(0,120),date=String(req.query.date||'').trim();
 if(!station)return res.status(400).json({available:false,error:'A station name is required.'});
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return res.status(400).json({available:false,error:'A journey date is required.'});
 if(!process.env.OPENWEATHER_API_KEY)return res.status(503).json({available:false,source:'unconfigured',error:'OpenWeather API key is not configured.'});
 const key=station.toLocaleLowerCase();let place=weatherPlaces.get(key);
 if(!place){const q=station.includes('·')?station.split('·').slice(1).join('·').trim():station;const geo=new URL('https://api.openweathermap.org/geo/1.0/direct');geo.searchParams.set('q',`${q},IN`);geo.searchParams.set('limit','1');geo.searchParams.set('appid',process.env.OPENWEATHER_API_KEY);const gr=await fetch(geo,{signal:AbortSignal.timeout(10000)});if(!gr.ok)throw Object.assign(new Error(`OpenWeather geocoding failed (${gr.status}).`),{status:502});place=(await gr.json())?.[0];if(!place)return res.status(404).json({available:false,source:'openweather',error:'Could not locate this station for forecast lookup.'});weatherPlaces.set(key,place)}
 const url=new URL('https://api.openweathermap.org/data/2.5/forecast');url.searchParams.set('lat',place.lat);url.searchParams.set('lon',place.lon);url.searchParams.set('units','metric');url.searchParams.set('appid',process.env.OPENWEATHER_API_KEY);const response=await fetch(url,{signal:AbortSignal.timeout(10000)});
 if(!response.ok){const msg=response.status===401?'OpenWeather rejected the API key.':response.status===429?'OpenWeather forecast quota is unavailable.':'OpenWeather forecast is unavailable for this account or request.';return res.status(200).json({available:false,source:'openweather',message:msg})}
 const raw=await response.json(),items=(raw.list||[]).filter(x=>new Date(x.dt*1000).toISOString().slice(0,10)===date).map(x=>({time:new Date(x.dt*1000).toISOString(),temperatureC:x.main?.temp??null,condition:x.weather?.[0]?.description||'Unknown',icon:x.weather?.[0]?.icon||null,conditionId:x.weather?.[0]?.id??null,visibility:x.visibility==null?null:Number((x.visibility/1000).toFixed(1)),windSpeedMs:x.wind?.speed??null}));
 res.json({available:items.length>0,source:'openweather',station,date,items,message:items.length?null:'Forecast is outside the available forecast window.'});
},'openweather'));
app.post('/api/journeys',(req,res)=>{const j=req.body;if(!j?.source||!j?.destination||!Array.isArray(j.legs)||!j.legs.length)return res.status(400).json({error:'source, destination, and at least one leg are required'});const id=j.id||randomUUID(),saved={...j,id,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};journeys.set(id,saved);res.status(201).json(saved)});
app.get('/api/journeys/:id',(req,res)=>{const j=journeys.get(req.params.id);j?res.json(j):res.status(404).json({error:'Journey not found'})});
app.put('/api/journeys/:id',(req,res)=>{if(!journeys.has(req.params.id))return res.status(404).json({error:'Journey not found'});const j={...req.body,id:req.params.id,updatedAt:new Date().toISOString()};journeys.set(req.params.id,j);res.json(j)});
app.post('/api/alerts',(req,res)=>{const {journeyId,status,message}=req.body||{};if(!journeyId||!status)return res.status(400).json({error:'journeyId and status are required'});const list=alerts.get(journeyId)||[];const a={id:randomUUID(),journeyId,status,message:String(message||'').slice(0,500),createdAt:new Date().toISOString()};list.unshift(a);alerts.set(journeyId,list.slice(0,30));res.status(201).json(a)});
app.get('/api/alerts/:id',(req,res)=>res.json({alerts:alerts.get(req.params.id)||[]}));
app.listen(port,()=>console.log(`RailRelay API listening on ${port} (${process.env.RAILRADAR_API_KEY?'RailRadar':'provider not configured'})`));
