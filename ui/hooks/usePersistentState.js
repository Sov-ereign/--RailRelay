import { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

export function usePersistentState(key,fallback){
 const [value,setValue]=useState(()=>{try{const raw=globalThis.localStorage?.getItem(key);return raw?JSON.parse(raw):fallback}catch{return fallback}});
 const [hydrated,setHydrated]=useState(!Capacitor.isNativePlatform());
 useEffect(()=>{let active=true;(async()=>{try{if(Capacitor.isNativePlatform()){const saved=await Preferences.get({key});if(active&&saved.value!=null)setValue(JSON.parse(saved.value))}}catch{}finally{if(active)setHydrated(true)}})();return()=>{active=false}},[key]);
 useEffect(()=>{if(!hydrated)return;const serialized=JSON.stringify(value);try{globalThis.localStorage?.setItem(key,serialized)}catch{}if(Capacitor.isNativePlatform())Preferences.set({key,value:serialized}).catch(()=>{})},[key,value,hydrated]);
 return [value,setValue];
}
