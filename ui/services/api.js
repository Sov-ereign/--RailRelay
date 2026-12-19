import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

// Vercel serves the React app, while the live API is deployed separately to
// API Gateway. Without this production fallback, /api/* is rewritten to
// index.html and callers fail while trying to parse HTML as JSON.
const productionApiOrigin = 'https://5dqv2x5ezb.execute-api.ap-south-1.amazonaws.com';
const configuredApiOrigin = String(
  import.meta.env?.VITE_API_BASE_URL || (import.meta.env?.PROD ? productionApiOrigin : '')
).trim().replace(/\/$/, '');
const DEVICE_AUTH_KEY = 'railrelay-device-auth';

export const apiUrl = path => `${configuredApiOrigin}${path.startsWith('/') ? path : `/${path}`}`;
export async function apiFetch(path, options) {
  // Resolve station suggestions locally, including when the API is offline or throttled.
  if (path.startsWith('/api/stations?') && (!options?.method || options.method === 'GET')) {
    const params = new URLSearchParams(path.split('?')[1]);
    const { searchLocalStations } = await import('../../backend/stations.js');
    options?.signal?.throwIfAborted?.();
    const data = searchLocalStations(params.get('q'), params.get('limit') || 10);
    if (data.length) return Response.json({ success: true, data, meta: { source: 'local' } });
  }
  const response = await fetch(apiUrl(path), options);
  if (response.status === 429) return response;
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new Error('The RailRelay API returned a webpage instead of train data. Check the API base URL and deployment settings.');
  }
  return response;
}

let memoryAuthCache = null;
let authGeneration = 0;
let inflightRegistration = null;
let storageWriteQueue = Promise.resolve();
let tokenSyncQueue = Promise.resolve();
let tokenSyncSeq = 0;
let pendingPushToken = '';

function getClientPlatform() {
  try {
    const p = Capacitor.getPlatform();
    if (p === 'android' || p === 'ios') return p;
  } catch {}
  return 'web';
}

function enqueueStorageWrite(writeGen, operation) {
  storageWriteQueue = storageWriteQueue
    .then(async () => {
      if (writeGen !== authGeneration) return;
      try {
        await operation();
      } catch {}
    })
    .catch(() => {});
  return storageWriteQueue;
}

export async function loadStoredDeviceAuth() {
  if (memoryAuthCache?.deviceId && memoryAuthCache?.deviceSecret) return memoryAuthCache;
  const loadGen = authGeneration;
  try {
    if (Capacitor.isNativePlatform()) {
      const saved = await Preferences.get({ key: DEVICE_AUTH_KEY });
      if (loadGen !== authGeneration) return memoryAuthCache;
      if (saved?.value) {
        const parsed = JSON.parse(saved.value);
        if (parsed?.deviceId && parsed?.deviceSecret) {
          if (!memoryAuthCache) memoryAuthCache = parsed;
          return memoryAuthCache;
        }
      }
    }
  } catch {}
  if (loadGen !== authGeneration) return memoryAuthCache;
  try {
    const raw = globalThis.localStorage?.getItem(DEVICE_AUTH_KEY);
    if (loadGen !== authGeneration) return memoryAuthCache;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.deviceId && parsed?.deviceSecret) {
        if (!memoryAuthCache) memoryAuthCache = parsed;
        return memoryAuthCache;
      }
    }
  } catch {}
  return loadGen !== authGeneration ? memoryAuthCache : null;
}

async function saveStoredDeviceAuth(auth) {
  authGeneration += 1;
  const writeGen = authGeneration;
  memoryAuthCache = auth;
  const serialized = JSON.stringify(auth);
  try {
    globalThis.localStorage?.setItem(DEVICE_AUTH_KEY, serialized);
  } catch {}
  if (Capacitor.isNativePlatform()) {
    await enqueueStorageWrite(writeGen, () => Preferences.set({ key: DEVICE_AUTH_KEY, value: serialized }));
  }
}

export async function clearStoredDeviceAuth() {
  authGeneration += 1;
  const writeGen = authGeneration;
  memoryAuthCache = null;
  pendingPushToken = '';
  try {
    globalThis.localStorage?.removeItem(DEVICE_AUTH_KEY);
  } catch {}
  if (Capacitor.isNativePlatform()) {
    await enqueueStorageWrite(writeGen, () => Preferences.remove({ key: DEVICE_AUTH_KEY }));
  }
}

async function registerFreshDevice({ fcmToken = '', pushEnabled = Boolean(fcmToken) } = {}) {
  const startGen = authGeneration;
  const payload = {
    platform: getClientPlatform(),
    ...(fcmToken ? { fcmToken, pushEnabled } : {}),
  };
  const r = await apiFetch('/api/devices/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body?.deviceId || !body?.deviceSecret) {
    throw new Error(body?.error || `Device registration failed (${r.status})`);
  }
  const auth = {
    deviceId: body.deviceId,
    deviceSecret: body.deviceSecret,
    lastToken: fcmToken || '',
    pushActive: Boolean(body.pushActive),
    updatedAt: Date.now(),
  };
  // Prevent a stale registration result from overwriting newer credentials saved while in flight.
  if (authGeneration !== startGen) {
    if (memoryAuthCache?.deviceId && memoryAuthCache?.deviceSecret) {
      return { auth: memoryAuthCache, response: body, reusedNewer: true };
    }
    return { auth, response: body, reusedNewer: false };
  }
  await saveStoredDeviceAuth(auth);
  return { auth, response: body, reusedNewer: false };
}

function isSameAuth(a, b) {
  return Boolean(a && b && a.deviceId === b.deviceId && a.deviceSecret === b.deviceSecret);
}

async function recoverDeviceAuth(staleAuth, { fcmToken = '', pushEnabled = Boolean(fcmToken) } = {}) {
  if (inflightRegistration) {
    return inflightRegistration;
  }

  const current = await loadStoredDeviceAuth();
  if (current && !isSameAuth(current, staleAuth)) {
    return current;
  }

  if (inflightRegistration) {
    return inflightRegistration;
  }

  const preservedToken = fcmToken || pendingPushToken || current?.lastToken || staleAuth?.lastToken || '';
  const preservedPush = preservedToken ? (fcmToken ? Boolean(pushEnabled) : true) : false;

  const attempt = (async () => {
    try {
      const { auth } = await registerFreshDevice({
        fcmToken: preservedToken,
        pushEnabled: preservedPush,
      });
      return auth;
    } finally {
      if (inflightRegistration === attempt) {
        inflightRegistration = null;
      }
    }
  })();

  inflightRegistration = attempt;
  return attempt;
}

export async function ensureDeviceAuth() {
  const existing = await loadStoredDeviceAuth();
  if (existing) return existing;
  if (inflightRegistration) return inflightRegistration;

  const attempt = (async () => {
    try {
      const { auth } = await registerFreshDevice();
      return auth;
    } finally {
      if (inflightRegistration === attempt) {
        inflightRegistration = null;
      }
    }
  })();

  inflightRegistration = attempt;
  return attempt;
}

async function sendTokenUpdate(auth, cleanToken, desiredActive) {
  return apiFetch('/api/devices/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': auth.deviceId,
      Authorization: `Bearer ${auth.deviceSecret}`,
    },
    body: JSON.stringify({
      platform: getClientPlatform(),
      fcmToken: cleanToken,
      pushEnabled: desiredActive,
    }),
  });
}

/**
 * Register or refresh the device's FCM token with the authenticated backend endpoint.
 * Serialized so concurrent token syncs cannot race on 401 re-registration or overwrite newer tokens.
 */
export async function syncDevicePushToken(fcmToken, pushEnabled = true) {
  const cleanToken = String(fcmToken || '').trim();
  const desiredActive = Boolean(pushEnabled && cleanToken);
  const seq = ++tokenSyncSeq;

  const runSync = async () => {
    if (cleanToken) pendingPushToken = cleanToken;
    try {
      const existing = await ensureDeviceAuth();

      if (existing.lastToken === cleanToken && Boolean(existing.pushActive) === desiredActive) {
        return { registered: true, deviceId: existing.deviceId, pushActive: desiredActive, unchanged: true };
      }

      let r = await sendTokenUpdate(existing, cleanToken, desiredActive);
      let activeAuth = existing;

      if (r.status === 401) {
        const fresh = await recoverDeviceAuth(existing, { fcmToken: cleanToken, pushEnabled: desiredActive });
        activeAuth = fresh;
        // If another concurrent 401 recovery already registered with an older token (or none),
        // push the desired token update onto the refreshed device instead of registering again.
        if (fresh.lastToken === cleanToken && Boolean(fresh.pushActive) === desiredActive) {
          return { registered: true, deviceId: fresh.deviceId, pushActive: Boolean(fresh.pushActive) };
        }
        r = await sendTokenUpdate(fresh, cleanToken, desiredActive);
      }

      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(body?.error || `Token sync failed (${r.status})`);
      }

      if (isSameAuth(memoryAuthCache, activeAuth)) {
        await saveStoredDeviceAuth({
          ...activeAuth,
          lastToken: cleanToken || activeAuth.lastToken || '',
          pushActive: Boolean(body.pushActive),
          updatedAt: Date.now(),
        });
      }
      return body;
    } finally {
      if (seq === tokenSyncSeq) {
        pendingPushToken = '';
      }
    }
  };

  const next = tokenSyncQueue.then(runSync, runSync);
  tokenSyncQueue = next.catch(() => {});
  return next;
}

/**
 * Fetch wrapper that attaches `X-Device-Id` and `Authorization: Bearer <deviceSecret>`,
 * automatically coalescing concurrent 401 re-registrations so requests share refreshed credentials.
 */
export async function authenticatedApiFetch(path, options = {}) {
  const auth = await ensureDeviceAuth();
  const headers = new Headers(options.headers || {});
  headers.set('X-Device-Id', auth.deviceId);
  headers.set('Authorization', `Bearer ${auth.deviceSecret}`);

  let res = await apiFetch(path, { ...options, headers });
  if (res.status === 401) {
    const prevToken = auth.lastToken || '';
    const fresh = await recoverDeviceAuth(auth, {
      fcmToken: prevToken,
      pushEnabled: Boolean(prevToken),
    });
    const retryHeaders = new Headers(options.headers || {});
    retryHeaders.set('X-Device-Id', fresh.deviceId);
    retryHeaders.set('Authorization', `Bearer ${fresh.deviceSecret}`);
    res = await apiFetch(path, { ...options, headers: retryHeaders });
  }
  return res;
}

export function apiErrorMessage(body = {}, status = 0) {
  const nested = body?.error && typeof body.error === 'object' ? body.error : null;
  const code = body?.code || body?.details?.code || nested?.code;
  if (status === 401 || code === 'UNAUTHORIZED') return 'RailRadar API key is missing or invalid. Check RAILRADAR_API_KEY on the backend.';
  if (status === 403 || code === 'FORBIDDEN') return 'RailRadar access is forbidden. Check that the API key and subscription are active.';
  if (status === 404 || code === 'TRAIN_NOT_FOUND') return 'NTES could not find this train number.';
  if (status === 429 || code === 'TOO_MANY_REQUESTS') {
    const seconds = Number(body?.retryAfterSeconds);
    return Number.isFinite(seconds) && seconds > 0
      ? `Too many requests. Try again in ${Math.ceil(seconds)} seconds.`
      : 'Too many requests. Please try again shortly.';
  }
  if (status === 504 || code === 'NETWORK_TIMEOUT') return 'NTES request timed out. Try again shortly.';
  return (typeof body?.error === 'string' ? body.error : nested?.message) || body?.message || `Rail data request failed${status ? ` (${status})` : ''}.`;
}
