import { getStopCode, getStopName } from '../domain/liveTrack.js';
import {
  cancelDeviceNotification,
  isNative,
  listenForLocalNotifications,
  NOTIFICATION_CHANNELS,
  scheduleDeviceNotification,
} from '../platform/native.js';

export const ALARM_LEADS = [5, 10, 15, 30];
export const DEFAULT_ALARM_LEAD = 15;
export const ALARM_NATIVE_SOUND = 'railrelay_loud_train_alert.wav';
export const ALARM_CHANNEL_ID = NOTIFICATION_CHANNELS.STATION_ALARMS;

const STORAGE_KEY = 'railrelay-station-alarms';
const PAST_GRACE_MS = 60_000;
const AUTO_STOP_MS = 60_000;

let sharedAudio = null;
let audioUnlocked = false;
let autoStopTimer = null;
let initialized = false;
let removeNativeListener = null;

let currentState = {
  alarms: [],
  ringingAlarm: null,
  previewPlaying: false,
};

const listeners = new Set();

export function resolveAlarmSoundUrl() {
  const base =
    (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.BASE_URL) || '/';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return `${normalizedBase}sounds/${ALARM_NATIVE_SOUND}`;
}

export function parseClockMinutes(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = String(value).trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return { hours, minutes, totalMinutes: hours * 60 + minutes };
}

export function parseIsoDateParts(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day };
}

export function getAlarmNotificationId(train, stopCode) {
  const key = `${String(train || '').trim().toUpperCase()}-${String(stopCode || '').trim().toUpperCase()}`;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
  }
  return ((hash >>> 0) % 2147483646) + 1;
}

export function getStopArrivalCandidate(stop) {
  if (!stop) return '';
  return String(
    stop.expectedArrival ||
      stop.scheduledArrival ||
      stop.arrival ||
      stop.actualArrival ||
      ''
  ).trim();
}

export function resolveAlarmEtaDate({ eta, stop, route = [], stopIndex = -1, journeyDate = '' }) {
  if (typeof eta !== 'string' || !eta.trim()) return null;
  const rawEta = eta.trim();

  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}/.test(rawEta)) {
    const parsed = new Date(rawEta);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const etaClock = parseClockMinutes(rawEta);
  if (!etaClock) return null;

  const explicitStopDate = parseIsoDateParts(stop?.date || stop?.arrivalDate);
  if (explicitStopDate) {
    return new Date(
      explicitStopDate.year,
      explicitStopDate.month - 1,
      explicitStopDate.day,
      etaClock.hours,
      etaClock.minutes,
      0,
      0
    );
  }

  const baseDate =
    parseIsoDateParts(journeyDate) ||
    parseIsoDateParts(new Date().toISOString().slice(0, 10));

  let dayOffset = 0;
  const startDay = Number(route[0]?.day);
  const stopDay = Number(stop?.day);
  if (stop?.day != null && Number.isFinite(stopDay)) {
    dayOffset = Number.isFinite(startDay) ? Math.max(0, stopDay - startDay) : Math.max(0, stopDay - 1);
  } else if (Array.isArray(route) && route.length > 0) {
    const targetIdx = stopIndex >= 0 ? stopIndex : route.length - 1;
    let prevMins = null;
    for (let i = 0; i <= targetIdx && i < route.length; i += 1) {
      const s = route[i];
      const candidates =
        i === 0
          ? [s?.scheduledDeparture || s?.expectedDeparture || s?.scheduledArrival || s?.expectedArrival]
          : i === targetIdx
            ? [s?.scheduledArrival || rawEta]
            : [s?.scheduledArrival || s?.expectedArrival, s?.scheduledDeparture || s?.expectedDeparture];

      for (const candidate of candidates) {
        const parsed = parseClockMinutes(candidate);
        if (!parsed) continue;
        if (prevMins !== null && parsed.totalMinutes < prevMins) {
          dayOffset += 1;
        }
        prevMins = parsed.totalMinutes;
      }
    }
  }

  if (stop?.expectedArrival && rawEta === String(stop.expectedArrival).trim() && stop?.scheduledArrival) {
    const schedClock = parseClockMinutes(stop.scheduledArrival);
    if (schedClock && etaClock.totalMinutes < schedClock.totalMinutes) {
      dayOffset += 1;
    }
  }

  return new Date(
    baseDate.year,
    baseDate.month - 1,
    baseDate.day + dayOffset,
    etaClock.hours,
    etaClock.minutes,
    0,
    0
  );
}

/**
 * Pick the smartest default station for the arrival alarm:
 * prefers the user's matching journey leg destination if tracking an active trip,
 * otherwise falls back to the train's final destination stop.
 */
export function pickDefaultAlarmStop(route = [], { train = '', activeJourney = null } = {}) {
  if (!Array.isArray(route) || route.length === 0) return '';
  const selectable = route.length > 1 ? route.slice(1) : route;
  const normalizedTrain = String(train || '').trim();

  if (normalizedTrain && Array.isArray(activeJourney?.legs)) {
    const matchingLeg = activeJourney.legs.find(
      leg => String(leg?.train || '').trim() === normalizedTrain
    );
    const legToCode = String(matchingLeg?.stationToCode || matchingLeg?.toCode || '')
      .trim()
      .toUpperCase();
    if (legToCode) {
      const found = selectable.find(stop => getStopCode(stop) === legToCode);
      if (found) return legToCode;
    }
  }

  const lastStop = selectable[selectable.length - 1];
  return getStopCode(lastStop) || '';
}

export function formatClockLabel(dateOrMs) {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function validateAlarmSchedule({ etaDate, minutesBefore, nowMs = Date.now(), stopName = 'this station' }) {
  if (!(etaDate instanceof Date) || Number.isNaN(etaDate.getTime())) {
    return {
      ok: false,
      reason: 'missing-eta',
      message: `No valid arrival estimate is available for ${stopName} yet.`,
    };
  }

  const lead = Number(minutesBefore);
  if (!Number.isFinite(lead) || lead <= 0) {
    return {
      ok: false,
      reason: 'invalid-lead',
      message: 'Choose how many minutes before arrival the alarm should ring.',
    };
  }

  const etaMs = etaDate.getTime();
  if (etaMs <= nowMs - PAST_GRACE_MS) {
    return {
      ok: false,
      reason: 'passed',
      message: `Train arrival at ${stopName} (${formatClockLabel(etaMs)}) has already passed.`,
    };
  }

  const triggerMs = etaMs - lead * 60_000;
  const remainingMins = Math.max(1, Math.round((etaMs - nowMs) / 60_000));
  if (triggerMs < nowMs - PAST_GRACE_MS) {
    const smallerLead = [...ALARM_LEADS].reverse().find(m => m <= remainingMins && m < lead);
    return {
      ok: false,
      reason: 'too-close',
      remainingMins,
      message: `Only ~${remainingMins} min left until ${stopName} — choose ${smallerLead ? `${smallerLead}m` : 'a later station'} instead of ${lead}m.`,
    };
  }

  const clampedTriggerMs = Math.max(nowMs + 500, triggerMs);
  return {
    ok: true,
    etaMs,
    triggerAtMs: clampedTriggerMs,
    triggerAt: new Date(clampedTriggerMs),
  };
}

function emitState() {
  const snapshot = getTrainAlarmSnapshot();
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {}
  }
}

export function getTrainAlarmSnapshot() {
  return {
    alarms: [...currentState.alarms],
    ringingAlarm: currentState.ringingAlarm,
    previewPlaying: currentState.previewPlaying,
  };
}

export function subscribeTrainAlarms(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  listener(getTrainAlarmSnapshot());
  return () => {
    listeners.delete(listener);
  };
}

function getStorage() {
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function readStoredAlarms(nowMs = Date.now()) {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(item => item && Number.isFinite(item.etaMs) && item.etaMs > nowMs - 5 * 60_000);
  } catch {
    return [];
  }
}

function persistAlarms(alarms) {
  currentState = { ...currentState, alarms };
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(alarms));
    } catch {}
  }
  emitState();
}

function getAudioElement() {
  if (typeof Audio === 'undefined') return null;
  if (!sharedAudio) {
    sharedAudio = new Audio(resolveAlarmSoundUrl());
    sharedAudio.preload = 'auto';
  }
  return sharedAudio;
}

/**
 * Prime browser audio playback inside a user gesture so scheduled alarms can ring later.
 */
export function unlockAlarmAudio() {
  if (audioUnlocked || currentState.ringingAlarm || currentState.previewPlaying) return;
  const audio = getAudioElement();
  if (!audio) return;
  try {
    audio.muted = true;
    audio.volume = 0;
    const promise = audio.play();
    if (promise && typeof promise.then === 'function') {
      promise
        .then(() => {
          audio.pause();
          audio.currentTime = 0;
          audio.muted = false;
          audio.volume = 1;
          audioUnlocked = true;
        })
        .catch(() => {
          audio.muted = false;
          audio.volume = 1;
        });
    }
  } catch {
    audio.muted = false;
    audio.volume = 1;
  }
}

export function stopAlarmSound() {
  if (autoStopTimer !== null) {
    clearTimeout(autoStopTimer);
    autoStopTimer = null;
  }
  if (sharedAudio) {
    try {
      sharedAudio.pause();
      sharedAudio.currentTime = 0;
      sharedAudio.loop = false;
    } catch {}
  }
  if (currentState.previewPlaying) {
    currentState = { ...currentState, previewPlaying: false };
    emitState();
  }
}

export async function playAlarmSound({ loop = false, preview = false } = {}) {
  const audio = getAudioElement();
  if (!audio) return { started: false, reason: 'unavailable' };

  stopAlarmSound();
  try {
    audio.src = resolveAlarmSoundUrl();
    audio.muted = false;
    audio.volume = 1;
    audio.loop = Boolean(loop);
    audio.currentTime = 0;

    if (preview) {
      audio.onended = () => {
        currentState = { ...currentState, previewPlaying: false };
        emitState();
      };
      currentState = { ...currentState, previewPlaying: true };
      emitState();
    } else {
      audio.onended = null;
    }

    await audio.play();
    audioUnlocked = true;

    if (loop) {
      autoStopTimer = setTimeout(() => {
        stopAlarmSound();
      }, AUTO_STOP_MS);
    }

    return { started: true };
  } catch (err) {
    if (preview) {
      currentState = { ...currentState, previewPlaying: false };
      emitState();
    }
    return { started: false, reason: err?.message || 'playback-blocked' };
  }
}

function triggerRingingAlarm(record) {
  const remaining = currentState.alarms.filter(a => a.id !== record.id);
  currentState = {
    ...currentState,
    ringingAlarm: {
      ...record,
      triggeredAtMs: Date.now(),
    },
  };
  persistAlarms(remaining);
  playAlarmSound({ loop: true }).catch(() => {});
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate([400, 200, 400, 200, 600]);
    } catch {}
  }
}

export function dismissRingingAlarm() {
  stopAlarmSound();
  if (currentState.ringingAlarm) {
    currentState = { ...currentState, ringingAlarm: null };
    emitState();
  }
}

export function getArmedAlarm(train, stopCode, minutesBefore = null, nowMs = Date.now()) {
  const normalizedTrain = String(train || '').trim().toUpperCase();
  const normalizedStop = String(stopCode || '').trim().toUpperCase();
  if (!normalizedTrain || !normalizedStop) return null;

  const alarms = currentState.alarms.length ? currentState.alarms : readStoredAlarms(nowMs);
  return (
    alarms.find(
      item =>
        String(item.train || '').trim().toUpperCase() === normalizedTrain &&
        String(item.stopCode || '').trim().toUpperCase() === normalizedStop &&
        item.etaMs > nowMs - PAST_GRACE_MS &&
        (minutesBefore == null || Number(item.minutesBefore) === Number(minutesBefore))
    ) || null
  );
}

export async function armTrainAlarm({
  train,
  trainName = '',
  stop,
  route = [],
  stopIndex = -1,
  journeyDate = '',
  minutesBefore = DEFAULT_ALARM_LEAD,
  targetTab = 'spot',
  nowMs = Date.now(),
}) {
  const trainNo = String(train || '').trim();
  const stopCode = getStopCode(stop);
  const stopName = getStopName(stop);
  if (!trainNo || !stop || !stopCode) {
    throw new Error('Choose a destination or intermediate stop for the alarm.');
  }

  const eta = getStopArrivalCandidate(stop);
  if (!eta) {
    throw new Error(`No arrival estimate is available for ${stopName} yet.`);
  }

  const etaDate = resolveAlarmEtaDate({ eta, stop, route, stopIndex, journeyDate });
  const validation = validateAlarmSchedule({ etaDate, minutesBefore, nowMs, stopName });
  if (!validation.ok) {
    throw new Error(validation.message);
  }

  unlockAlarmAudio();

  const id = getAlarmNotificationId(trainNo, stopCode);
  const record = {
    id,
    train: trainNo,
    trainName: String(trainName || '').trim(),
    stopCode,
    stopName,
    minutesBefore: Number(minutesBefore),
    etaMs: validation.etaMs,
    triggerAtMs: validation.triggerAtMs,
  };

  try {
    await cancelDeviceNotification(id);
  } catch {}

  const result = await scheduleDeviceNotification({
    id,
    title: `Train ${trainNo} approaching ${stopName}`,
    body: `${stopName} (${stopCode}) is about ${record.minutesBefore} min away (ETA ${formatClockLabel(record.etaMs)}).`,
    at: validation.triggerAt,
    channelId: ALARM_CHANNEL_ID,
    sound: ALARM_NATIVE_SOUND,
    allowWhileIdle: true,
    requireSystemPermission: false,
    extra: {
      kind: 'station-alarm',
      targetTab: targetTab === 'explore' ? 'explore' : 'spot',
      train: trainNo,
      stopCode,
      stopName,
      minutesBefore: record.minutesBefore,
    },
    onTrigger: () => triggerRingingAlarm(record),
  });

  const nextAlarms = [...currentState.alarms.filter(a => a.id !== id), record];
  persistAlarms(nextAlarms);
  return { ...record, inAppOnly: Boolean(result?.inAppOnly) };
}

export async function cancelTrainAlarm({ train, stopCode }) {
  const trainNo = String(train || '').trim();
  const code = String(stopCode || '').trim().toUpperCase();
  if (!trainNo || !code) {
    throw new Error('No active station alarm to cancel.');
  }

  const id = getAlarmNotificationId(trainNo, code);
  if (currentState.ringingAlarm?.id === id) {
    dismissRingingAlarm();
  }
  await cancelDeviceNotification(id);
  persistAlarms(currentState.alarms.filter(a => a.id !== id));
  return id;
}

export function initializeTrainAlarms(deps = {}) {
  if (initialized) return () => {};
  initialized = true;
  let disposed = false;

  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const listenLocal = deps.listenForLocalNotificationsImpl || listenForLocalNotifications;
  const nowMs = Date.now();
  const stored = readStoredAlarms(nowMs);
  persistAlarms(stored);

  if (!nativePlatform) {
    for (const record of stored) {
      if (record.triggerAtMs > nowMs - 2 * 60_000) {
        scheduleDeviceNotification({
          id: record.id,
          title: `Train ${record.train} approaching ${record.stopName}`,
          body: `${record.stopName} (${record.stopCode}) is about ${record.minutesBefore} min away.`,
          at: new Date(Math.max(nowMs + 500, record.triggerAtMs)),
          requireSystemPermission: false,
          onTrigger: () => triggerRingingAlarm(record),
        }).catch(() => {});
      }
    }
  } else {
    listenLocal(notification => {
      if (
        notification?.channelId === ALARM_CHANNEL_ID ||
        notification?.extra?.kind === 'station-alarm'
      ) {
        const extra = notification.extra || {};
        triggerRingingAlarm({
          id: notification.id,
          train: extra.train || '',
          trainName: '',
          stopCode: extra.stopCode || '',
          stopName: extra.stopName || 'your station',
          minutesBefore: extra.minutesBefore || DEFAULT_ALARM_LEAD,
          etaMs: Date.now(),
          triggerAtMs: Date.now(),
        });
      }
    }).then(unsub => {
      if (disposed) {
        try { unsub?.(); } catch {}
      } else {
        removeNativeListener = unsub;
      }
    }).catch(() => {});
  }

  return () => {
    disposed = true;
    initialized = false;
    removeNativeListener?.();
    removeNativeListener = null;
  };
}
