import express from 'express';
import { randomUUID } from 'node:crypto';

const app=express();app.use(express.json({limit:'64kb'}));
const port=Number(process.env.PORT||4000),base='https://api.railradar.in/v1';
const journeys=new Map(), alerts=new Map(), cache=new Map();
async function rail(path,options={}){
 if(!process.env.RAILRADAR_API_KEY) {const e=new Error('RailRadar is not configured. Set RAILRADAR_API_KEY in .env.');e.status=503;throw e}
 const url=new URL(base+path);for(const [k,v] of Object.entries(options.query||{}))if(v!==undefined&&v!=='')url.searchParams.set(k,String(v));
 const key=url.toString();const cached=cache.get(key);if(cached&&Date.now()-cached.time<Number(process.env.RAILRADAR_CACHE_MS||20000))return {...cached.body,_cached:true};
 const response=await fetch(url,{method:options.method||'GET',headers:{Authorization:`Bearer ${process.env.RAILRADAR_API_KEY}`,Accept:'application/json','Content-Type':'application/json'},body:options.body?JSON.stringify(options.body):undefined,signal:AbortSignal.timeout(12000)});
 const body=await response.json().catch(()=>({success:false,error:{message:'Invalid response from RailRadar'}}));
 if(!response.ok){const e=new Error(body.error?.message||body.message||`RailRadar error (${response.status})`);e.status=response.status;e.details=body.error||body;throw e}
 cache.set(key,{time:Date.now(),body});return body;
}
const route=fn=>(req,res)=>Promise.resolve(fn(req,res)).catch(e=>res.status(e.status||502).json({error:e.message,details:e.details||null,source:'railradar'}));
app.get('/api/health',(_req,res)=>res.json({ok:true,provider:process.env.RAILRADAR_API_KEY?'railradar':'unconfigured'}));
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
app.get('/api/weather',(_req,res)=>res.json({available:false,summary:'Weather provider not configured',advisory:'Weather updates are not currently available.'}));
app.post('/api/journeys',(req,res)=>{const j=req.body;if(!j?.source||!j?.destination||!Array.isArray(j.legs)||!j.legs.length)return res.status(400).json({error:'source, destination, and at least one leg are required'});const id=j.id||randomUUID(),saved={...j,id,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};journeys.set(id,saved);res.status(201).json(saved)});
app.get('/api/journeys/:id',(req,res)=>{const j=journeys.get(req.params.id);j?res.json(j):res.status(404).json({error:'Journey not found'})});
app.put('/api/journeys/:id',(req,res)=>{if(!journeys.has(req.params.id))return res.status(404).json({error:'Journey not found'});const j={...req.body,id:req.params.id,updatedAt:new Date().toISOString()};journeys.set(req.params.id,j);res.json(j)});
app.post('/api/alerts',(req,res)=>{const {journeyId,status,message}=req.body||{};if(!journeyId||!status)return res.status(400).json({error:'journeyId and status are required'});const list=alerts.get(journeyId)||[];const a={id:randomUUID(),journeyId,status,message:String(message||'').slice(0,500),createdAt:new Date().toISOString()};list.unshift(a);alerts.set(journeyId,list.slice(0,30));res.status(201).json(a)});
app.get('/api/alerts/:id',(req,res)=>res.json({alerts:alerts.get(req.params.id)||[]}));
app.listen(port,()=>console.log(`RailRelay API listening on ${port} (${process.env.RAILRADAR_API_KEY?'RailRadar':'provider not configured'})`));
