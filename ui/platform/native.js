import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { LocalNotifications } from '@capacitor/local-notifications';
import { PushNotifications } from '@capacitor/push-notifications';
import { Share } from '@capacitor/share';
import { StatusBar, Style } from '@capacitor/status-bar';
import { Keyboard, KeyboardResize } from '@capacitor/keyboard';

export const NOTIFICATION_CHANNELS = {
  RISK_CRITICAL: 'railrelay_risk_critical',
  RISK_UPDATES: 'railrelay_risk_updates',
  STATION_ALARMS: 'railrelay_station_alarms_v2',
};

const ANDROID_NOTIFICATION_CHANNELS = [
  {
    id: NOTIFICATION_CHANNELS.RISK_CRITICAL,
    name: 'Critical Connection Alerts',
    description: 'Urgent alerts for missed connections, high transfer risk, and major delay surges.',
    importance: 4,
    visibility: 1,
    lights: true,
    lightColor: '#C7F36B',
    vibration: true,
  },
  {
    id: NOTIFICATION_CHANNELS.RISK_UPDATES,
    name: 'Connection & Delay Updates',
    description: 'Updates for moderate transfer risk and recovered connections.',
    importance: 3,
    visibility: 1,
    lights: true,
    lightColor: '#C7F36B',
    vibration: true,
  },
  {
    id: NOTIFICATION_CHANNELS.STATION_ALARMS,
    name: 'Station Approach Alarms',
    description: 'Loud alarm alerts triggered before arrival at your selected station.',
    importance: 4,
    visibility: 1,
    lights: true,
    lightColor: '#C7F36B',
    vibration: true,
    sound: 'railrelay_loud_train_alert.wav',
  },
];

const MAX_TIMEOUT_MS = 2147483647;
const browserNotificationTimers = new Map();

export const isNative = () => Capacitor.isNativePlatform();

/**
 * Create Android notification channels idempotently so push and local alerts route properly.
 */
export async function ensureNotificationChannels() {
  if (!isNative() || Capacitor.getPlatform() !== 'android') return;
  try {
    await LocalNotifications.deleteChannel({ id: 'railrelay_station_alarms' });
  } catch {}
  for (const channel of ANDROID_NOTIFICATION_CHANNELS) {
    try {
      await PushNotifications.createChannel(channel);
    } catch {}
    if (channel.id === NOTIFICATION_CHANNELS.STATION_ALARMS) {
      try {
        await LocalNotifications.createChannel(channel);
      } catch {}
    }
  }
}

export async function initializeNativeShell() { if (!isNative()) return; try { await StatusBar.setStyle({ style: Style.Dark }); await StatusBar.setBackgroundColor({ color: '#1b286b' }); await Keyboard.setResizeMode({ mode: KeyboardResize.Native }); await ensureNotificationChannels(); } catch {} }
export async function listenForNativeResume(callback) { if (!isNative()) return () => {}; try { const subscription = await App.addListener('appStateChange', ({ isActive }) => { if (isActive) callback(); }); return () => subscription.remove(); } catch { return () => {}; } }
export async function shareContent({ title, text, url }) { if (isNative()) return Share.share({ title, text, url }); if (navigator.share) return navigator.share({ title, text, url }); if (navigator.clipboard) { await navigator.clipboard.writeText(url || text); return; } throw new Error('Sharing is unavailable on this device.'); }
export async function getNotificationPermission() { if (isNative()) { try { const p = await LocalNotifications.checkPermissions(); return p.display; } catch { return 'prompt'; } } if (!('Notification' in window)) return 'unsupported'; return Notification.permission; }
export async function requestNotificationAccess() { if (isNative()) { let p = await LocalNotifications.checkPermissions(); if (p.display !== 'granted') p = await LocalNotifications.requestPermissions(); return p.display === 'granted'; } if (!('Notification' in window)) return false; let p = Notification.permission; if (p === 'default') p = await Notification.requestPermission(); return p === 'granted'; }

function clearBrowserNotificationTimer(numericId) {
  const cancel = browserNotificationTimers.get(numericId);
  if (typeof cancel === 'function') {
    cancel();
    browserNotificationTimers.delete(numericId);
  } else if (cancel !== undefined) {
    clearTimeout(cancel);
    browserNotificationTimers.delete(numericId);
  }
}

function scheduleLongTimeout(callback, delayMs) {
  let disposed = false;
  let timerId = null;
  const arm = remaining => {
    if (disposed) return;
    if (remaining <= MAX_TIMEOUT_MS) {
      timerId = setTimeout(() => {
        if (!disposed) callback();
      }, Math.max(0, remaining));
      return;
    }
    timerId = setTimeout(() => {
      if (!disposed) arm(remaining - MAX_TIMEOUT_MS);
    }, MAX_TIMEOUT_MS);
  };
  arm(delayMs);
  return () => {
    disposed = true;
    if (timerId !== null) clearTimeout(timerId);
  };
}

export async function scheduleDeviceNotification({
  id,
  title,
  body,
  at,
  channelId,
  sound,
  allowWhileIdle = false,
  requireSystemPermission = true,
  onTrigger,
  extra,
}) {
  const numericId = id !== undefined && id !== null && id !== '' && Number.isFinite(Number(id))
    ? Number(id)
    : (Date.now() % 2147483647) + 1;

  if (isNative()) {
    await ensureNotificationChannels();
    const allowed = await requestNotificationAccess();
    if (!allowed) throw new Error('Notification permission was not granted.');
    return LocalNotifications.schedule({
      notifications: [
        {
          id: numericId,
          title,
          body,
          ...(channelId ? { channelId } : {}),
          ...(sound ? { sound } : {}),
          ...(extra ? { extra } : {}),
          schedule: {
            at: new Date(at),
            ...(allowWhileIdle ? { allowWhileIdle: true } : {}),
          },
        },
      ],
    });
  }

  let hasSystemPermission = false;
  if (typeof Notification !== 'undefined') {
    let p = Notification.permission;
    if (p === 'default') {
      try {
        p = await Notification.requestPermission();
      } catch {}
    }
    hasSystemPermission = p === 'granted';
  }

  if (requireSystemPermission) {
    if (typeof Notification === 'undefined') {
      throw new Error('Notifications are not supported in this browser.');
    }
    if (!hasSystemPermission) {
      throw new Error('Notification permission was not granted.');
    }
  }

  clearBrowserNotificationTimer(numericId);

  const fire = () => {
    clearBrowserNotificationTimer(numericId);
    if (hasSystemPermission && typeof Notification !== 'undefined') {
      try {
        new Notification(title, { body });
      } catch {}
    }
    onTrigger?.();
  };

  const delay = new Date(at).getTime() - Date.now();
  if (delay <= 0) {
    fire();
    return { inAppOnly: !hasSystemPermission };
  }

  const cancel = scheduleLongTimeout(fire, delay);
  browserNotificationTimers.set(numericId, cancel);
  return { inAppOnly: !hasSystemPermission };
}

export async function cancelDeviceNotification(id) {
  if (id === undefined || id === null || id === '' || !Number.isFinite(Number(id))) {
    throw new Error('A valid notification ID is required to cancel.');
  }
  const numericId = Number(id);
  clearBrowserNotificationTimer(numericId);

  if (isNative()) {
    return LocalNotifications.cancel({ notifications: [{ id: numericId }] });
  }
}

export async function listenForLocalNotifications(onReceived) {
  if (!isNative()) return () => {};
  try {
    const handle = await LocalNotifications.addListener('localNotificationReceived', notification => {
      onReceived?.(notification);
    });
    return () => {
      try { handle.remove(); } catch {}
    };
  } catch {
    return () => {};
  }
}

/**
 * Register the native device with FCM/APNs and listen for device tokens and foreground pushes.
 * Returns a cleanup function to detach listeners.
 */
export async function registerPushNotifications({ onToken, onNotification, onError } = {}) {
  if (!isNative()) return () => {};
  const handles = [];
  try {
    let perms = await PushNotifications.checkPermissions();
    if (perms.receive === 'prompt') {
      perms = await PushNotifications.requestPermissions();
    }
    if (perms.receive !== 'granted') {
      return () => {};
    }
    handles.push(
      await PushNotifications.addListener('registration', token => {
        if (token?.value) onToken?.(token.value, Capacitor.getPlatform());
      })
    );
    handles.push(
      await PushNotifications.addListener('registrationError', err => {
        onError?.(err?.error || 'Push registration failed.');
      })
    );
    handles.push(
      await PushNotifications.addListener('pushNotificationReceived', notification => {
        onNotification?.({
          title: notification?.title || 'RailRelay Alert',
          body: notification?.body || '',
          data: notification?.data || {},
        });
      })
    );
    await PushNotifications.register();
  } catch (err) {
    onError?.(err?.message || 'Push registration unavailable.');
  }
  return () => {
    for (const h of handles) {
      try { h.remove(); } catch {}
    }
  };
}
