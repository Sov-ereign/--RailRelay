import express from 'express';
import { randomUUID } from 'node:crypto';

const app=express(); app.use(express.json({limit:'64kb'}));
const port=Number(process.env.PORT||4000);
const journeys=new Map();
const updates=new Map();

// The demo provider intentionally labels its data as simulated. Configure a provider adapter
// before representing these responses as live rail status or verified alternatives.
const demoStatus=(leg)=>({train:leg.train||null,operator:leg.operator||null,delayMinutes:Number(leg.delayMinutes||0),scheduledArrival:leg.arrival||null,expectedArrival:leg.arrival||null,status:'DEMO',source:'simulated',updatedAt:new Date().toISOString()});
app.get('/api/health',(_req,res)=>res.json({ok:true,service:'railrelay-api',mode:process.env.TRAIN_API_URL?'provider-configured':'demo'}));
app.post('/api/journeys',(req,res)=>{const j=req.body;if(!j||!j.source||!j.destination||!Array.isArray(j.legs)||!j.legs.length)return res.status(400).json({error:'source, destination, and at least one leg are required'});const id=j.id||randomUUID();const saved={...j,id,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};journeys.set(id,saved);res.status(201).json(saved)});
app.get('/api/journeys/:id',(req,res)=>{const j=journeys.get(req.params.id);j?res.json(j):res.status(404).json({error:'Journey not found'})});
app.put('/api/journeys/:id',(req,res)=>{if(!journeys.has(req.params.id))return res.status(404).json({error:'Journey not found'});const saved={...req.body,id:req.params.id,updatedAt:new Date().toISOString()};journeys.set(req.params.id,saved);res.json(saved)});
app.get('/api/journeys/:id/status',async(req,res)=>{const j=journeys.get(req.params.id);if(!j)return res.status(404).json({error:'Journey not found'});const statuses=j.legs.map(demoStatus);res.json({journeyId:j.id,source:'simulated',updatedAt:new Date().toISOString(),legs:statuses})});
app.get('/api/status',(req,res)=>{const leg={train:req.query.train,operator:req.query.operator,delayMinutes:req.query.delay,arrival:req.query.arrival};res.json(demoStatus(leg))});
app.get('/api/alternatives',(req,res)=>res.json({verified:false,source:'none',message:'Alternative schedules require a verified timetable provider.',alternatives:[]}));
app.get('/api/weather',(req,res)=>res.json({station:String(req.query.station||'').slice(0,100),available:false,summary:'Weather unavailable',advisory:'Configure a weather provider to enable local advisories.',source:'none',updatedAt:new Date().toISOString()}));
app.post('/api/alerts',(req,res)=>{const {journeyId,status,message}=req.body||{};if(!journeyId||!status)return res.status(400).json({error:'journeyId and status are required'});const list=updates.get(journeyId)||[];const alert={id:randomUUID(),journeyId,status,message:String(message||'').slice(0,500),createdAt:new Date().toISOString(),delivery:'in-app'};list.unshift(alert);updates.set(journeyId,list.slice(0,30));res.status(201).json(alert)});
app.get('/api/alerts/:journeyId',(req,res)=>res.json({alerts:updates.get(req.params.journeyId)||[]}));

// Periodic monitor hook: re-evaluate saved trips on this interval. Deployments can wire
// this handler to EventBridge and persist journeys/notifications in DynamoDB/SNS.
setInterval(()=>{for(const [id,j] of journeys){const leg=j.legs?.[0],next=j.legs?.[1];if(!leg||!next)continue;let gap=(Number(next.departure?.slice(0,2))*60+Number(next.departure?.slice(3,5)))-(Number(leg.arrival?.slice(0,2))*60+Number(leg.arrival?.slice(3,5)));if(gap<0)gap+=1440;const usable=gap-Number(leg.delayMinutes||leg.delay||0);const status=usable<=0?'MISSED':usable<Number(j.buffer||8)+2?'HIGH RISK':usable<Number(j.buffer||8)+8?'MODERATE':'LOW';const key=`${id}:${status}`;if(status!=='LOW'&&!updates.has(key)){updates.set(key,[{journeyId:id,status,message:`Connection status is ${status.toLowerCase()}.`,createdAt:new Date().toISOString(),delivery:'in-app'}]);}}},60000).unref();

app.listen(port,()=>console.log(`RailRelay API listening on ${port} (${process.env.TRAIN_API_URL?'provider configured':'demo mode'})`));
