import React from 'react';
import { Capacitor } from '@capacitor/core';
import { Activity, ArrowLeft, Bell, ChevronRight, History, Home, Search, Sparkles, TrainFront, X } from 'lucide-react';

const navItems=[['home',Home,'Home'],['explore',Search,'Search'],['journey',TrainFront,'My Journey'],['history',History,'History']];
const titles={explore:'Find & Track',journey:'My Journey',history:'Journey History'};

export default function AppShell({activeTab,onNavigate,mobile,setMobile,hasRisk,unreadCount=0,hasCriticalAlert=false,notificationsOpen=false,assistantOpen=false,profileOpen=false,setProfileOpen=()=>{},monitoringEnabled=true,onToggleMonitoring,onNotifications,onHelp,children}){
 const nativeClass=Capacitor.isNativePlatform()?` native-shell native-${Capacitor.getPlatform()}`:'';
 const homeClass=activeTab==='home'?' layout-home':'';
 return <div className={`layout${homeClass}${nativeClass}`}>
  <main className="main">
   <header className={`topbar ${activeTab==='home'?'topbar-home':''}`}>
    {activeTab==='home'?<a className="brand" href="#home" onClick={e=>{e.preventDefault();onNavigate('home')}}><span className="brand-mark"><TrainFront size={28}/></span><span>RailRelay</span><Sparkles className="brand-sparkle" size={14}/></a>:<div className="screen-title"><button type="button" className="header-back" onClick={()=>onNavigate('home')} aria-label="Back to home"><ArrowLeft size={18}/></button><h1>{titles[activeTab]||'RailRelay'}</h1></div>}
    <div className="top-actions">
     <button type="button" className={`icon-button monitor-toggle ${monitoringEnabled?'enabled':'paused'}`} onClick={onToggleMonitoring} aria-pressed={monitoringEnabled} title={monitoringEnabled?'Pause automatic journey monitoring':'Resume automatic journey monitoring'} aria-label={monitoringEnabled?'Pause live monitoring':'Resume live monitoring'}><Activity size={17}/></button>
     <button type="button" className={`icon-button notify-trigger ${notificationsOpen?'active':''}`} title="Smart notifications" aria-label="Smart notifications" onClick={onNotifications}><Bell size={17}/>{unreadCount>0&&<span className={`notify-count ${hasCriticalAlert?'critical':''}`}>{unreadCount>9?'9+':unreadCount}</span>}</button>
     <button type="button" className={`icon-button assistant-trigger ${assistantOpen?'active':''}`} title="AI Travel Assistant" aria-label="AI Travel Assistant" onClick={onHelp}><Sparkles size={17}/></button>
     <button type="button" className={`profile-trigger ${profileOpen?'active':''}`} aria-label="Open profile" aria-expanded={profileOpen} onClick={()=>setProfileOpen(v=>!v)}>S</button>
    </div>
   </header>
   <div className={`screen screen-${activeTab}`}>{children}</div>
   <nav className="bottom-nav" aria-label="Main navigation">
    {navItems.map(([id,Icon,label])=><button type="button" key={id} className={`bottom-nav-item ${activeTab===id?'active':''}`} aria-current={activeTab===id?'page':undefined} onClick={()=>onNavigate(id)}><Icon size={19}/><span>{label}</span>{id==='journey'&&hasRisk&&<i className="nav-risk-dot"/>}</button>)}
   </nav>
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
