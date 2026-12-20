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

const BASE_URL = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.BASE_URL) || '/';
export const WEB_NOTIFICATION_ICON_URL = `${BASE_URL.endsWith('/') ? BASE_URL : `${BASE_URL}/`}images/railrelay-logo-192.png`;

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
let activePushHandles = [];
let pushSetupSeq = 0;
let activeLocalHandles = [];
let localSetupSeq = 0;

function cleanupHandles(handles) {
  for (const h of handles) {
    try {
      h.remove();
    } catch {}
  }
}

function cleanupPushListeners() {
  cleanupHandles(activePushHandles);
  activePushHandles = [];
}

function cleanupLocalListeners() {
  cleanupHandles(activeLocalHandles);
  activeLocalHandles = [];
}

export const isNative = () => Capacitor.isNativePlatform();
export const getNativePlatform = () => Capacitor.getPlatform();

const FOG_REROUTE_NOTIFICATION_KINDS = new Set([
  'delay-threshold',
  'delay-surge',
  'high-risk',
  'missed',
  'leg-cancelled',
  'leg-rescheduled',
  'fog-advisory',
]);

export function resolveRiskNotificationChannel(level, kind = '') {
  if (
    level === 'MISSED' ||
    level === 'HIGH RISK' ||
    kind === 'delay-surge' ||
    kind === 'delay-threshold' ||
    kind === 'leg-cancelled' ||
    kind === 'leg-rescheduled' ||
    kind === 'arriving-soon'
  ) {
    return NOTIFICATION_CHANNELS.RISK_CRITICAL;
  }
  return NOTIFICATION_CHANNELS.RISK_UPDATES;
}

export function resolveNotificationNavigation(extra = {}) {
  const safeExtra = extra && typeof extra === 'object' ? extra : {};
  const kind = String(safeExtra.kind || '').trim();
  const action = String(safeExtra.action || '').trim();
  const targetTab = String(safeExtra.targetTab || '').trim();
  const rawTrain = String(safeExtra.train || '').trim();
  const train = /^[0-9A-Za-z\s_/-]{1,20}$/.test(rawTrain) ? rawTrain : '';
  const rawLegIndex = Number(safeExtra.legIndex);
  const legIndex = Number.isInteger(rawLegIndex) && rawLegIndex >= 0 ? rawLegIndex : 0;

  if (targetTab === 'spot' || kind === 'approaching-station' || kind === 'arriving-soon') {
    return {
      tab: 'spot',
      openNotifications: false,
      openFogMode: false,
      refreshAlternatives: false,
      train,
      journeyId: '',
      legIndex,
    };
  }

  if (kind === 'station-alarm' || targetTab === 'explore') {
    return {
      tab: 'explore',
      openNotifications: false,
      openFogMode: false,
      refreshAlternatives: false,
      train,
      journeyId: '',
      legIndex,
    };
  }

  const rawJourneyId = String(safeExtra.journeyId || '').trim();
  const shouldOpenFog = action === 'fog-reroute' || FOG_REROUTE_NOTIFICATION_KINDS.has(kind);
  return {
    tab: 'journey',
    openNotifications: !shouldOpenFog && kind !== 'leg-handoff' && kind !== 'platform-change' && kind !== 'boarding-reminder' && kind !== 'connection-saved',
    openFogMode: shouldOpenFog,
    refreshAlternatives: shouldOpenFog,
    train: '',
    journeyId: rawJourneyId.length <= 128 ? rawJourneyId : '',
    legIndex,
  };
}

/**
 * Create Android notification channels idempotently so push and local alerts route properly.
 */
export async function ensureNotificationChannels(deps = {}) {
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const platform = typeof deps.getPlatform === 'function' ? deps.getPlatform() : Capacitor.getPlatform();
  const pushNotifications = deps.pushNotifications || PushNotifications;
  const localNotifications = deps.localNotifications || LocalNotifications;
  if (!nativePlatform || platform !== 'android') return;
  try {
    await localNotifications.deleteChannel({ id: 'railrelay_station_alarms' });
  } catch {}
  for (const channel of ANDROID_NOTIFICATION_CHANNELS) {
    try {
      await pushNotifications.createChannel(channel);
    } catch {}
    if (channel.id === NOTIFICATION_CHANNELS.STATION_ALARMS) {
      try {
        await localNotifications.createChannel(channel);
      } catch {}
    }
  }
}

export async function initializeNativeShell() {
  if (!isNative()) return;
  try {
    await StatusBar.setStyle({ style: Style.Dark });
    await StatusBar.setBackgroundColor({ color: '#0B111F' });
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

export async function getNotificationPermission(deps = {}) {
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const localNotifications = deps.localNotifications || LocalNotifications;
  if (nativePlatform) {
    try {
      const p = await localNotifications.checkPermissions();
      return p.display;
    } catch {
      return 'prompt';
    }
  }
  const win = deps.win ?? globalThis;
  if (!win || !('Notification' in win)) return 'unsupported';
  return win.Notification.permission;
}

export async function requestNotificationAccess(deps = {}) {
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const localNotifications = deps.localNotifications || LocalNotifications;
  if (nativePlatform) {
    let p = await localNotifications.checkPermissions();
    if (p.display !== 'granted') p = await localNotifications.requestPermissions();
    return p.display === 'granted';
  }
  const win = deps.win ?? globalThis;
  if (!win || !('Notification' in win)) return false;
  let p = win.Notification.permission;
  if (p === 'default') p = await win.Notification.requestPermission();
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
      cleanupHandles(handles);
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
          cleanupHandles(handles);
        }
      },
    };
  } catch (err) {
    onError?.(err);
    return { supported: true, granted: false, cleanup: () => {} };
  }
}

/**
 * Attach a duplicate-safe listener for Capacitor LocalNotifications taps.
 */
export async function registerLocalNotificationActionHandler({ onAction } = {}, deps = {}) {
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const localNotifications = deps.localNotifications || LocalNotifications;
  if (!nativePlatform || typeof onAction !== 'function') {
    return { supported: false, cleanup: () => {} };
  }

  const seq = ++localSetupSeq;
  cleanupLocalListeners();

  try {
    const handle = await localNotifications.addListener('localNotificationActionPerformed', event => {
      onAction({
        actionId: event?.actionId || 'tap',
        notification: event?.notification || null,
        extra: event?.notification?.extra || {},
      });
    });

    if (seq !== localSetupSeq) {
      cleanupHandles([handle]);
      return { supported: true, cleanup: () => {} };
    }

    activeLocalHandles = [handle];
    return {
      supported: true,
      cleanup: () => {
        if (seq === localSetupSeq) {
          cleanupLocalListeners();
        } else {
          cleanupHandles([handle]);
        }
      },
    };
  } catch {
    return { supported: true, cleanup: () => {} };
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

export async function scheduleDeviceNotification(
  {
    id,
    title,
    body,
    at,
    channelId = NOTIFICATION_CHANNELS.RISK_UPDATES,
    sound = undefined,
    allowWhileIdle = true,
    requireSystemPermission = true,
    onTrigger = undefined,
    extra = undefined,
  },
  deps = {}
) {
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const localNotifications = deps.localNotifications || LocalNotifications;
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const numericId = id !== undefined && id !== null && id !== '' && Number.isFinite(Number(id))
    ? Number(id)
    : (nowFn() % 2147483647) + 1;

  const targetMs = at === undefined || at === null ? nowFn() : new Date(at).getTime();
  if (!Number.isFinite(targetMs)) {
    throw new Error('A valid notification timestamp is required.');
  }
  const delay = targetMs - nowFn();

  if (nativePlatform) {
    await ensureNotificationChannels(deps);
    const allowed = typeof deps.requestAccess === 'function'
      ? await deps.requestAccess()
      : await requestNotificationAccess({ isNativePlatform: () => true, localNotifications });
    if (!allowed) throw new Error('Notification permission was not granted.');

    const payload = {
      id: numericId,
      title,
      body,
      channelId: channelId || NOTIFICATION_CHANNELS.RISK_UPDATES,
      smallIcon: 'ic_stat_railrelay',
      largeIcon: 'ic_notification_large',
      iconColor: '#1E88FF',
      autoCancel: true,
      ...(sound ? { sound } : {}),
      ...(extra !== undefined ? { extra } : {}),
    };

    // Only attach a scheduled trigger when target time is in the future; past/immediate timestamps post immediately.
    if (delay > 0) {
      payload.schedule = {
        at: new Date(targetMs),
        isExactNotification: false,
        ...(allowWhileIdle ? { allowWhileIdle: true } : {}),
      };
    }

    return localNotifications.schedule({ notifications: [payload] });
  }

  const win = deps.win ?? globalThis;
  const NotificationCtor = deps.notificationCtor ?? win?.Notification;
  let hasSystemPermission = false;
  if (NotificationCtor) {
    let p = NotificationCtor.permission;
    if (p === 'default') {
      try {
        p = await NotificationCtor.requestPermission();
      } catch {}
    }
    hasSystemPermission = p === 'granted';
  }

  if (requireSystemPermission) {
    if (!NotificationCtor) throw new Error('Notifications are not supported in this browser.');
    if (!hasSystemPermission) throw new Error('Notification permission was not granted.');
  }

  clearBrowserNotificationTimer(numericId);

  const notifOptions = {
    body,
    icon: WEB_NOTIFICATION_ICON_URL,
    badge: WEB_NOTIFICATION_ICON_URL,
    ...(extra !== undefined ? { data: extra } : {}),
  };
  const fire = () => {
    clearBrowserNotificationTimer(numericId);
    if (hasSystemPermission && NotificationCtor) {
      try {
        new NotificationCtor(title, notifOptions);
      } catch {}
    }
    onTrigger?.();
  };

  if (delay <= 0) {
    fire();
    return { inAppOnly: !hasSystemPermission };
  }

  const cancel = scheduleLongTimeout(fire, delay);
  browserNotificationTimers.set(numericId, cancel);
  return { inAppOnly: !hasSystemPermission };
}

export async function cancelDeviceNotification(id, deps = {}) {
  if (id === undefined || id === null || id === '' || !Number.isFinite(Number(id))) {
    throw new Error('A valid notification ID is required to cancel.');
  }
  const numericId = Number(id);
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const localNotifications = deps.localNotifications || LocalNotifications;
  clearBrowserNotificationTimer(numericId);

  if (nativePlatform) {
    return localNotifications.cancel({ notifications: [{ id: numericId }] });
  }
}

export async function listenForLocalNotifications(onReceived, deps = {}) {
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const localNotifications = deps.localNotifications || LocalNotifications;
  if (!nativePlatform || typeof onReceived !== 'function') return () => {};
  try {
    const handle = await localNotifications.addListener('localNotificationReceived', notification => {
      onReceived(notification);
    });
    return () => {
      try { handle.remove(); } catch {}
    };
  } catch {
    return () => {};
  }
}
