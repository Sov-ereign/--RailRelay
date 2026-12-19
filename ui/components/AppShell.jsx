import React, { useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { Activity, ArrowLeft, Bell, ChevronRight, History, Home, LocateFixed, Menu, Search, Sparkles, TrainFront, X } from 'lucide-react';

const BASE_URL = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.BASE_URL) || '/';
const BRAND_LOGO_URL = `${BASE_URL.endsWith('/') ? BASE_URL : `${BASE_URL}/`}images/railrelay-logo-192.png`;

const navItems=[['home',Home,'Home'],['explore',Search,'Search'],['journey',TrainFront,'My Journey'],['history',History,'History']];
const menuItems=[
 ['home',Home,'Home','Overview & quick search'],
 ['spot',LocateFixed,'Spot Train','Full-screen live GPS & route view'],
 ['explore',Search,'Find & Track','Trains, planner & station boards'],
 ['journey',TrainFront,'My Journey','Active route & risk alerts'],
 ['history',History,'Journey History','Saved trips & outcomes'],
];
const titles={explore:'Find & Track',journey:'My Journey',history:'Journey History'};

export default function AppShell({activeTab,onNavigate,hasRisk,unreadCount=0,hasCriticalAlert=false,notificationsOpen=false,assistantOpen=false,profileOpen=false,setProfileOpen=()=>{},menuOpen=false,setMenuOpen=()=>{},monitoringEnabled=true,onToggleMonitoring,onNotifications,onHelp,children}){
 const nativeClass=Capacitor.isNativePlatform()?` native-shell native-${Capacitor.getPlatform()}`:'';
 const isSpot=activeTab==='spot';
 const modeClass=activeTab==='home'?' layout-home':isSpot?' layout-spot':'';
 useEffect(()=>{
  if(!menuOpen)return undefined;
  const onKey=e=>{if(e.key==='Escape')setMenuOpen(false);};
  window.addEventListener('keydown',onKey);
  return ()=>window.removeEventListener('keydown',onKey);
 },[menuOpen,setMenuOpen]);
 const go=id=>{setMenuOpen(false);setProfileOpen(false);onNavigate(id);};
 return <div className={`layout${modeClass}${nativeClass}`}>
  <main className="main">
   {!isSpot&&<header className={`topbar ${activeTab==='home'?'topbar-home':''}`}>
    {activeTab==='home'?<a className="brand" href="#home" onClick={e=>{e.preventDefault();go('home')}}><span className="brand-mark brand-mark-logo"><img src={BRAND_LOGO_URL} alt="RailRelay logo"/></span><span>RailRelay</span></a>:<div className="screen-title"><button type="button" className="header-back" onClick={()=>go('home')} aria-label="Back to home"><ArrowLeft size={18}/></button><h1>{titles[activeTab]||'RailRelay'}</h1></div>}
    <div className="top-actions">
     <button type="button" className={`icon-button monitor-toggle ${monitoringEnabled?'enabled':'paused'}`} onClick={onToggleMonitoring} aria-pressed={monitoringEnabled} title={monitoringEnabled?'Pause automatic journey monitoring':'Resume automatic journey monitoring'} aria-label={monitoringEnabled?'Pause live monitoring':'Resume live monitoring'}><Activity size={17}/></button>
     <button type="button" className={`icon-button notify-trigger ${notificationsOpen?'active':''}`} title="Smart notifications" aria-label="Smart notifications" onClick={onNotifications}><Bell size={17}/>{unreadCount>0&&<span className={`notify-count ${hasCriticalAlert?'critical':''}`}>{unreadCount>9?'9+':unreadCount}</span>}</button>
     <button type="button" className={`icon-button assistant-trigger ${assistantOpen?'active':''}`} title="AI Travel Assistant" aria-label="AI Travel Assistant" onClick={onHelp}><Sparkles size={17}/></button>
     <button type="button" className={`profile-trigger ${profileOpen?'active':''}`} aria-label="Open profile" aria-expanded={profileOpen} onClick={()=>{setMenuOpen(false);setProfileOpen(v=>!v);}}>S</button>
     <button type="button" className={`icon-button menu-trigger ${menuOpen?'active':''}`} aria-label="Open menu" aria-expanded={menuOpen} onClick={()=>{setProfileOpen(false);setMenuOpen(v=>!v);}}><Menu size={18}/></button>
    </div>
   </header>}
   <div className={`screen screen-${activeTab}`}>{children}</div>
   {!isSpot&&<nav className="bottom-nav" aria-label="Main navigation">
    {navItems.map(([id,Icon,label])=><button type="button" key={id} className={`bottom-nav-item ${activeTab===id?'active':''}`} aria-current={activeTab===id?'page':undefined} onClick={()=>go(id)}><Icon size={19}/><span>{label}</span>{id==='journey'&&hasRisk&&<i className="nav-risk-dot"/>}</button>)}
   </nav>}
  </main>
  {menuOpen&&<div className="nav-drawer-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setMenuOpen(false)}>
   <aside className="nav-drawer" aria-label="Navigation menu">
    <div className="nav-drawer-head">
     <div className="nav-drawer-brand"><span className="brand-mark brand-mark-logo"><img src={BRAND_LOGO_URL} alt="RailRelay logo"/></span><div><b>RailRelay</b><small>Connecting Transit</small></div></div>
     <button type="button" className="icon-button" onClick={()=>setMenuOpen(false)} aria-label="Close menu"><X size={17}/></button>
    </div>
    <nav className="nav-drawer-list" aria-label="App views">
     {menuItems.map(([id,Icon,label,desc])=><button key={id} type="button" className={`nav-drawer-item ${activeTab===id?'active':''} ${id==='spot'?'is-featured':''}`} aria-current={activeTab===id?'page':undefined} onClick={()=>go(id)}>
      <span className="nav-drawer-icon"><Icon size={18} aria-hidden="true"/></span>
      <span className="nav-drawer-copy"><b>{label}{id==='spot'&&<span className="nav-live-badge">LIVE</span>}</b><small>{desc}</small></span>
      {id==='journey'&&hasRisk&&<i className="nav-drawer-risk"/>}
      <ChevronRight size={16} className="nav-drawer-arrow" aria-hidden="true"/>
     </button>)}
    </nav>
    <div className="nav-drawer-divider"/>
    <div className="nav-drawer-utils">
     <button type="button" className="nav-drawer-util" onClick={onToggleMonitoring}><Activity size={16}/><span>Live monitoring</span><small className={monitoringEnabled?'is-on':''}>{monitoringEnabled?'On':'Paused'}</small></button>
     <button type="button" className="nav-drawer-util" onClick={()=>{setMenuOpen(false);onNotifications();}}><Bell size={16}/><span>Notifications</span>{unreadCount>0&&<span className="nav-drawer-count">{unreadCount>9?'9+':unreadCount}</span>}</button>
     <button type="button" className="nav-drawer-util" onClick={()=>{setMenuOpen(false);onHelp();}}><Sparkles size={16}/><span>Travel assistant</span></button>
    </div>
   </aside>
  </div>}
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
