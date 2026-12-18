import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Share } from '@capacitor/share';
import { StatusBar, Style } from '@capacitor/status-bar';
import { Keyboard, KeyboardResize } from '@capacitor/keyboard';

const browserNotificationTimers = new Map();

export const isNative = () => Capacitor.isNativePlatform();
export async function initializeNativeShell() { if (!isNative()) return; try { await StatusBar.setStyle({ style: Style.Dark }); await StatusBar.setBackgroundColor({ color: '#101412' }); await Keyboard.setResizeMode({ mode: KeyboardResize.Native }); } catch {} }
export async function listenForNativeResume(callback) { if (!isNative()) return () => {}; try { const subscription = await App.addListener('appStateChange', ({ isActive }) => { if (isActive) callback(); }); return () => subscription.remove(); } catch { return () => {}; } }
export async function shareContent({ title, text, url }) { if (isNative()) return Share.share({ title, text, url }); if (navigator.share) return navigator.share({ title, text, url }); if (navigator.clipboard) { await navigator.clipboard.writeText(url || text); return; } throw new Error('Sharing is unavailable on this device.'); }
export async function getNotificationPermission() { if (isNative()) { try { const p = await LocalNotifications.checkPermissions(); return p.display; } catch { return 'prompt'; } } if (!('Notification' in window)) return 'unsupported'; return Notification.permission; }
export async function requestNotificationAccess() { if (isNative()) { let p = await LocalNotifications.checkPermissions(); if (p.display !== 'granted') p = await LocalNotifications.requestPermissions(); return p.display === 'granted'; } if (!('Notification' in window)) return false; let p = Notification.permission; if (p === 'default') p = await Notification.requestPermission(); return p === 'granted'; }

export async function scheduleDeviceNotification({ id, title, body, at }) {
  const numericId = id !== undefined && id !== null && id !== '' && Number.isFinite(Number(id))
    ? Number(id)
    : Date.now() % 2147483647;

  if (isNative()) {
    const allowed = await requestNotificationAccess();
    if (!allowed) throw new Error('Notification permission was not granted.');
    return LocalNotifications.schedule({ notifications: [{ id: numericId, title, body, schedule: { at: new Date(at) } }] });
  }

  if (!('Notification' in window)) throw new Error('Notifications are not supported in this browser.');
  let p = Notification.permission;
  if (p === 'default') p = await Notification.requestPermission();
  if (p !== 'granted') throw new Error('Notification permission was not granted.');

  const existingTimer = browserNotificationTimers.get(numericId);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    browserNotificationTimers.delete(numericId);
  }

  const delay = new Date(at).getTime() - Date.now();
  if (delay <= 0) {
    new Notification(title, { body });
    return;
  }

  const timerId = setTimeout(() => {
    if (browserNotificationTimers.get(numericId) === timerId) {
      browserNotificationTimers.delete(numericId);
      new Notification(title, { body });
    }
  }, delay);
  browserNotificationTimers.set(numericId, timerId);
}

export async function cancelDeviceNotification(id) {
  if (id === undefined || id === null || id === '' || !Number.isFinite(Number(id))) {
    throw new Error('A valid notification ID is required to cancel.');
  }
  const numericId = Number(id);

  if (isNative()) {
    return LocalNotifications.cancel({ notifications: [{ id: numericId }] });
  }

  const timerId = browserNotificationTimers.get(numericId);
  if (timerId !== undefined) {
    clearTimeout(timerId);
    browserNotificationTimers.delete(numericId);
  }
}
