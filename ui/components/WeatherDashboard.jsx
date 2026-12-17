import React from 'react';
import { CloudFog, CloudSun, CloudRain, Cloud, Wind, Droplets, Eye, Thermometer } from 'lucide-react';

const iconFor = (condition, isFog) => isFog ? CloudFog : /rain|drizzle|thunder/i.test(condition||'') ? CloudRain : /cloud/i.test(condition||'') ? Cloud : CloudSun;
const iconUrl = code => code ? `https://openweathermap.org/img/wn/${code}@2x.png` : null;

export default function WeatherDashboard({weather,journey}) {
 const stations=weather?.stations||[];
 const forecast=weather?.forecast;
 return <section className="panel weather-dashboard">
  <div className="panel-head"><div><span className="label">WEATHER ALONG YOUR ROUTE</span><h3>Station conditions</h3></div><span className="weather-source">{stations.some(s=>s.source==='openweather')?'OPENWEATHER':'WEATHER'}</span></div>
  {!stations.length&&<p className="weather-empty">Weather updates are loading for your stations…</p>}
  <div className="weather-stations">{stations.map((w,i)=>{const Icon=iconFor(w.condition,w.isFog);return <article className={`weather-station ${w.severity==='high'?'poor-visibility':w.isFog?'foggy':w.poorVisibility?'poor-visibility':''}`} key={w.key||i}>
   <div className="weather-station-head"><div><span className="label">{i===0?'ORIGIN':i===stations.length-1?'DESTINATION':'CONNECTION'}</span><h4>{w.station}</h4></div>{w.icon&&w.available?<img className="weather-icon" src={iconUrl(w.icon)} alt={w.summary}/>:<Icon size={26} aria-hidden="true"/>}</div>
   {!w.available?<p className="weather-error">{w.error||'Current weather is unavailable.'}</p>:<><div className="weather-summary"><b>{w.temperatureC==null?'—':`${Math.round(w.temperatureC)}°`}</b><span>{w.summary}</span></div>{(w.isFog||w.poorVisibility)&&<div className={`fog-alert ${w.severity==='high'?'strong':''}`}><CloudFog size={15}/><span><b>{w.isFog?'Fog alert':'Poor visibility alert'}</b> · {w.visibility==null?'Visibility unavailable':`${w.visibility} km visibility`}</span></div>}
   <div className="weather-metrics"><span><Thermometer/>Feels {w.feelsLikeC==null?'—':`${Math.round(w.feelsLikeC)}°`}</span><span><Droplets/>{w.humidity==null?'—':`${w.humidity}%`} humidity</span><span><Wind/>{w.windSpeedMs==null?'—':`${w.windSpeedMs} m/s`}</span><span><Eye/>{w.visibility==null?'—':`${w.visibility} km`} visibility</span></div>
   <small className="weather-updated">Updated {w.updatedAt?new Date(w.updatedAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'—'}</small></>}
  </article>})}</div>
  <div className="weather-forecast"><div><span className="label">JOURNEY DAY FORECAST · {journey.date}</span></div>{!forecast?.available?<p>{forecast?.message||'Forecast data is unavailable for this journey date.'}</p>:<div className="forecast-items">{forecast.items.slice(0,6).map(item=>{const Icon=iconFor(item.condition,false);return <div className="forecast-item" key={item.time}>{item.icon?<img src={iconUrl(item.icon)} alt=""/>:<Icon size={19}/>}<b>{new Date(item.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</b><span>{item.temperatureC==null?'—':`${Math.round(item.temperatureC)}°`}</span><small>{item.condition}</small></div>})}</div>}</div>
  <p className="weather-disclaimer">Nearby weather estimates. Fog conditions do not indicate a train delay. Check railway announcements for service updates.</p>
 </section>
}
