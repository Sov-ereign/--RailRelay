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
  const response = await fetch(apiUrl(path), options);
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new Error('The RailRelay API returned a webpage instead of train data. Check the API base URL and deployment settings.');
  }
  return response;
}

let memoryAuthCache = null;
let inflightRegistration = null;

function getClientPlatform() {
  try {
    const p = Capacitor.getPlatform();
    if (p === 'android' || p === 'ios') return p;
  } catch {}
  return 'web';
}

export async function loadStoredDeviceAuth() {
  if (memoryAuthCache?.deviceId && memoryAuthCache?.deviceSecret) return memoryAuthCache;
  try {
    if (Capacitor.isNativePlatform()) {
      const saved = await Preferences.get({ key: DEVICE_AUTH_KEY });
      if (saved?.value) {
        const parsed = JSON.parse(saved.value);
        if (parsed?.deviceId && parsed?.deviceSecret) {
          memoryAuthCache = parsed;
          return parsed;
        }
      }
    }
  } catch {}
  try {
    const raw = globalThis.localStorage?.getItem(DEVICE_AUTH_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.deviceId && parsed?.deviceSecret) {
        memoryAuthCache = parsed;
        return parsed;
      }
    }
  } catch {}
  return null;
}

async function saveStoredDeviceAuth(auth) {
  memoryAuthCache = auth;
  const serialized = JSON.stringify(auth);
  try {
    globalThis.localStorage?.setItem(DEVICE_AUTH_KEY, serialized);
  } catch {}
  try {
    if (Capacitor.isNativePlatform()) {
      await Preferences.set({ key: DEVICE_AUTH_KEY, value: serialized });
    }
  } catch {}
}

export async function clearStoredDeviceAuth() {
  memoryAuthCache = null;
  try {
    globalThis.localStorage?.removeItem(DEVICE_AUTH_KEY);
  } catch {}
  try {
    if (Capacitor.isNativePlatform()) {
      await Preferences.remove({ key: DEVICE_AUTH_KEY });
    }
  } catch {}
}

async function registerFreshDevice({ fcmToken = '', pushEnabled = Boolean(fcmToken) } = {}) {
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
  await saveStoredDeviceAuth(auth);
  return { auth, response: body };
}

export async function ensureDeviceAuth() {
  const existing = await loadStoredDeviceAuth();
  if (existing) return existing;
  if (inflightRegistration) return inflightRegistration;

  inflightRegistration = (async () => {
    try {
      const { auth } = await registerFreshDevice();
      return auth;
    } finally {
      inflightRegistration = null;
    }
  })();
  return inflightRegistration;
}

/**
 * Register or refresh the device's FCM token with the authenticated backend endpoint.
 */
export async function syncDevicePushToken(fcmToken, pushEnabled = true) {
  const cleanToken = String(fcmToken || '').trim();
  const desiredActive = Boolean(pushEnabled && cleanToken);
  const existing = await ensureDeviceAuth();

  if (existing.lastToken === cleanToken && Boolean(existing.pushActive) === desiredActive) {
    return { registered: true, deviceId: existing.deviceId, pushActive: desiredActive, unchanged: true };
  }

  const r = await apiFetch('/api/devices/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': existing.deviceId,
      Authorization: `Bearer ${existing.deviceSecret}`,
    },
    body: JSON.stringify({
      platform: getClientPlatform(),
      fcmToken: cleanToken,
      pushEnabled: desiredActive,
    }),
  });

  if (r.status === 401) {
    await clearStoredDeviceAuth();
    const { auth, response } = await registerFreshDevice({ fcmToken: cleanToken, pushEnabled: desiredActive });
    return { ...response, deviceId: auth.deviceId };
  }

  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(body?.error || `Token sync failed (${r.status})`);
  }
  await saveStoredDeviceAuth({
    ...existing,
    lastToken: cleanToken || existing.lastToken || '',
    pushActive: Boolean(body.pushActive),
    updatedAt: Date.now(),
  });
  return body;
}

/**
 * Fetch wrapper that attaches `X-Device-Id` and `Authorization: Bearer <deviceSecret>`,
 * automatically re-registering once if the backend reports unknown/stale device credentials.
 */
export async function authenticatedApiFetch(path, options = {}) {
  const auth = await ensureDeviceAuth();
  const headers = new Headers(options.headers || {});
  headers.set('X-Device-Id', auth.deviceId);
  headers.set('Authorization', `Bearer ${auth.deviceSecret}`);

  let res = await apiFetch(path, { ...options, headers });
  if (res.status === 401) {
    const prevToken = auth.lastToken || '';
    await clearStoredDeviceAuth();
    const { auth: fresh } = await registerFreshDevice({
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
  if (status === 404 || code === 'TRAIN_NOT_FOUND') return 'RailRadar could not find this train number.';
  if (status === 429 || code === 'TOO_MANY_REQUESTS') return 'RailRadar rate limit or monthly quota reached. Try again after the limit resets.';
  if (status === 504 || code === 'NETWORK_TIMEOUT') return 'RailRadar request timed out. Try again shortly.';
  return (typeof body?.error === 'string' ? body.error : nested?.message) || body?.message || `Rail data request failed${status ? ` (${status})` : ''}.`;
}
