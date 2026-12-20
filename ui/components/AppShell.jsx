import React from 'react';
import { Capacitor } from '@capacitor/core';
import { Activity, ArrowLeft, Bell, ChevronRight, History, Map, Search, Sparkles, TrainFront, X } from 'lucide-react';

const BASE_URL = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.BASE_URL) || '/';
const BRAND_LOGO_URL = `${BASE_URL.endsWith('/') ? BASE_URL : `${BASE_URL}/`}images/railrelay-logo-192.png`;

const navItems=[['home',Map,'Journey Planner'],['explore',Search,'Search'],['journey',TrainFront,'My Journey'],['history',History,'History']];
const titles={explore:'Search',journey:'My Journey',history:'Journey History'};

export default function AppShell({activeTab,onNavigate,hasRisk,unreadCount=0,hasCriticalAlert=false,notificationsOpen=false,assistantOpen=false,profileOpen=false,setProfileOpen=()=>{},monitoringEnabled=true,onToggleMonitoring,onNotifications,onHelp,children}){
 const nativeClass=Capacitor.isNativePlatform()?` native-shell native-${Capacitor.getPlatform()}`:'';
 const isSpot=activeTab==='spot';
 const modeClass=isSpot?' layout-spot':'';
 const go=id=>{setProfileOpen(false);onNavigate(id);};
 const activeNavIndex=navItems.findIndex(([id])=>id===activeTab);
 return <div className={`layout${modeClass}${nativeClass}`}>
  <main className="main">
   {!isSpot&&<header className={`topbar${activeTab==='home'?' topbar-planner':activeTab==='explore'?' topbar-explore':activeTab==='history'?' topbar-history':activeTab==='journey'?' topbar-journey':''}`}>
    {activeTab==='home'?<a className="brand" href="#home" onClick={e=>{e.preventDefault();go('home')}}><span className="brand-mark brand-mark-logo"><img src={BRAND_LOGO_URL} alt="RailRelay logo"/></span><span>RailRelay</span></a>:<div className="screen-title"><button type="button" className="header-back" onClick={()=>go('home')} aria-label="Back to Journey Planner"><ArrowLeft size={18}/></button><h1>{titles[activeTab]||'RailRelay'}</h1></div>}
    <div className="top-actions">
     <button type="button" className={`icon-button monitor-toggle ${monitoringEnabled?'enabled':'paused'}`} onClick={onToggleMonitoring} aria-pressed={monitoringEnabled} title={monitoringEnabled?'Pause automatic journey monitoring':'Resume automatic journey monitoring'} aria-label={monitoringEnabled?'Pause live monitoring':'Resume live monitoring'}><Activity size={17}/></button>
     <button type="button" className={`icon-button notify-trigger ${notificationsOpen?'active':''}`} title="Smart notifications" aria-label="Smart notifications" onClick={onNotifications}><Bell size={17}/>{unreadCount>0&&<span className={`notify-count ${hasCriticalAlert?'critical':''}`}>{unreadCount>9?'9+':unreadCount}</span>}</button>
     <button type="button" className={`icon-button assistant-trigger ${assistantOpen?'active':''}`} title="AI Travel Assistant" aria-label="AI Travel Assistant" onClick={onHelp}><Sparkles size={17}/></button>
     <button type="button" className={`profile-trigger ${profileOpen?'active':''}`} aria-label="Open profile" aria-expanded={profileOpen} onClick={()=>setProfileOpen(v=>!v)}>S</button>
    </div>
   </header>}
   <div key={activeTab} className={`screen screen-${activeTab==='home'?'planner':activeTab}`}>{children}</div>
   {!isSpot&&<nav className={`bottom-nav${activeTab==='home'?' bottom-nav-planner':activeTab==='explore'?' bottom-nav-explore':activeTab==='history'?' bottom-nav-history':activeTab==='journey'?' bottom-nav-journey':''}`} aria-label="Main navigation" style={{'--nav-index':activeNavIndex>=0?activeNavIndex:0}}>
    {activeNavIndex>=0&&<span className="bottom-nav-indicator" aria-hidden="true"/>}
    {navItems.map(([id,Icon,label])=><button type="button" key={id} className={`bottom-nav-item ${activeTab===id?'active':''}`} aria-current={activeTab===id?'page':undefined} onClick={()=>go(id)}><Icon size={19}/><span>{label}</span>{id==='journey'&&hasRisk&&<i className="nav-risk-dot"/>}</button>)}
   </nav>}
  </main>
  {profileOpen&&<div className="profile-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setProfileOpen(false)}>
   <section className="profile-sheet" aria-label="Profile and travel settings">
    <div className="profile-sheet-head"><div className="profile-avatar">S</div><div><span className="label">YOUR ACCOUNT</span><h2>Traveler</h2></div><button type="button" className="icon-button" onClick={()=>setProfileOpen(false)} aria-label="Close profile"><X size={16}/></button></div>
    <div className="profile-setting"><span className={`monitor-dot ${monitoringEnabled?'is-on':'is-off'}`}/><div><b>Live monitoring</b><small>{monitoringEnabled?'Updates are on':'Updates are paused'}</small></div><button type="button" className="text-action" onClick={onToggleMonitoring}>{monitoringEnabled?'Pause':'Resume'}</button></div>
    <button type="button" className="profile-action" onClick={()=>{setProfileOpen(false);onNotifications()}}><span><Bell size={17}/> Notification settings</span><ChevronRight size={17}/></button>
    <button type="button" className="profile-action" onClick={()=>{setProfileOpen(false);onHelp()}}><span><Sparkles size={17}/> Travel assistant</span><ChevronRight size={17}/></button>
   </section>
  </div>}
 </div>
}
