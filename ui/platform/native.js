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
  STATION_ALARMS: 'railrelay_station_alarms',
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
    name: 'Station Approach Reminders',
    description: 'Local reminders scheduled before arrival at your selected station.',
    importance: 4,
    visibility: 1,
    lights: true,
    lightColor: '#C7F36B',
    vibration: true,
  },
];

const browserNotificationTimers = new Map();
let activePushHandles = [];
let pushSetupSeq = 0;

function cleanupPushListeners() {
  for (const h of activePushHandles) {
    try {
      h.remove();
    } catch {}
  }
  activePushHandles = [];
}

export const isNative = () => Capacitor.isNativePlatform();
export const getNativePlatform = () => Capacitor.getPlatform();

/**
 * Create Android notification channels idempotently so push and local alerts route properly.
 */
export async function ensureNotificationChannels() {
  if (!isNative() || Capacitor.getPlatform() !== 'android') return;
  for (const channel of ANDROID_NOTIFICATION_CHANNELS) {
    try {
      await PushNotifications.createChannel(channel);
    } catch {}
  }
}

export async function initializeNativeShell() {
  if (!isNative()) return;
  try {
    await StatusBar.setStyle({ style: Style.Dark });
    await StatusBar.setBackgroundColor({ color: '#101412' });
    await Keyboard.setResizeMode({ mode: KeyboardResize.Native });
    await ensureNotificationChannels();
  } catch {}
}

export async function listenForNativeResume(callback) {
  if (!isNative()) return () => {};
  try {
    const subscription = await App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) callback();
    });
    return () => subscription.remove();
  } catch {
    return () => {};
  }
}

export async function shareContent({ title, text, url }) {
  if (isNative()) return Share.share({ title, text, url });
  if (navigator.share) return navigator.share({ title, text, url });
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(url || text);
    return;
  }
  throw new Error('Sharing is unavailable on this device.');
}

export async function getNotificationPermission() {
  if (isNative()) {
    try {
      const p = await LocalNotifications.checkPermissions();
      return p.display;
    } catch {
      return 'prompt';
    }
  }
  if (!('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

export async function requestNotificationAccess() {
  if (isNative()) {
    let p = await LocalNotifications.checkPermissions();
    if (p.display !== 'granted') p = await LocalNotifications.requestPermissions();
    return p.display === 'granted';
  }
  if (!('Notification' in window)) return false;
  let p = Notification.permission;
  if (p === 'default') p = await Notification.requestPermission();
  return p === 'granted';
}

/**
 * Request push permissions (when promptable), attach FCM listeners, and register with Capacitor PushNotifications.
 * Safe no-op on non-native web browsers.
 */
export async function registerNativePush({
  requestPermission = false,
  onToken,
  onError,
  onPushReceived,
  onPushAction,
} = {}) {
  if (!isNative()) {
    return { supported: false, granted: false, cleanup: () => {} };
  }

  const seq = ++pushSetupSeq;
  cleanupPushListeners();

  try {
    let perm = await PushNotifications.checkPermissions();
    if (perm.receive !== 'granted' && requestPermission) {
      perm = await PushNotifications.requestPermissions();
    }
    if (seq !== pushSetupSeq || perm.receive !== 'granted') {
      return { supported: true, granted: false, cleanup: () => {} };
    }

    const handles = [];
    if (onToken) {
      handles.push(await PushNotifications.addListener('registration', token => onToken(token?.value || '')));
    }
    if (onError) {
      handles.push(await PushNotifications.addListener('registrationError', err => onError(err)));
    }
    if (onPushReceived) {
      handles.push(await PushNotifications.addListener('pushNotificationReceived', notif => onPushReceived(notif)));
    }
    if (onPushAction) {
      handles.push(await PushNotifications.addListener('pushNotificationActionPerformed', action => onPushAction(action)));
    }

    if (seq !== pushSetupSeq) {
      for (const h of handles) {
        try { h.remove(); } catch {}
      }
      return { supported: true, granted: false, cleanup: () => {} };
    }

    activePushHandles = handles;
    await PushNotifications.register();

    return {
      supported: true,
      granted: true,
      cleanup: () => {
        if (seq === pushSetupSeq) {
          cleanupPushListeners();
        } else {
          for (const h of handles) {
            try { h.remove(); } catch {}
          }
        }
      },
    };
  } catch (err) {
    onError?.(err);
    return { supported: true, granted: false, cleanup: () => {} };
  }
}

export async function refreshNativePushToken() {
  if (!isNative()) return false;
  try {
    const perm = await PushNotifications.checkPermissions();
    if (perm.receive !== 'granted') return false;
    await PushNotifications.register();
    return true;
  } catch {
    return false;
  }
}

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
