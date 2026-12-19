import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const PERMANENT_TOKEN_ERRORS = new Set(['UNREGISTERED', 'SENDER_ID_MISMATCH']);

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function normalizePrivateKey(key) {
  return String(key || '').replace(/\\n/g, '\n').trim();
}

function parseServiceAccountJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }
}

/**
 * Load Firebase service-account credentials from private server-side configuration.
 * Never throws when credentials are missing or invalid; returns null instead.
 */
export function loadFirebaseCredentials({
  serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
  serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || '',
  projectId = process.env.FIREBASE_PROJECT_ID || '',
  clientEmail = process.env.FIREBASE_CLIENT_EMAIL || '',
  privateKey = process.env.FIREBASE_PRIVATE_KEY || '',
} = {}) {
  let parsed = parseServiceAccountJson(serviceAccountJson);

  if (!parsed && serviceAccountPath) {
    try {
      parsed = parseServiceAccountJson(readFileSync(String(serviceAccountPath).trim(), 'utf8'));
    } catch {
      parsed = null;
    }
  }

  const finalProjectId = String(parsed?.project_id || projectId || '').trim();
  const finalClientEmail = String(parsed?.client_email || clientEmail || '').trim();
  const finalPrivateKey = normalizePrivateKey(parsed?.private_key || privateKey);

  if (
    !finalProjectId ||
    !finalClientEmail ||
    !finalPrivateKey ||
    !finalPrivateKey.includes('BEGIN') ||
    !finalPrivateKey.includes('PRIVATE KEY')
  ) {
    return null;
  }

  return {
    projectId: finalProjectId,
    clientEmail: finalClientEmail,
    privateKey: finalPrivateKey,
  };
}

function createSignedJwtAssertion(credentials, nowSeconds) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64UrlEncode(
    JSON.stringify({
      iss: credentials.clientEmail,
      scope: FCM_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    })
  );
  const unsigned = `${header}.${claims}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(credentials.privateKey).toString('base64url');
  return `${unsigned}.${signature}`;
}

export function classifyFcmError(status, body) {
  const details = Array.isArray(body?.error?.details) ? body.error.details : [];
  const fcmDetail = details.find(d => typeof d?.errorCode === 'string');
  const errorCode = fcmDetail?.errorCode || body?.error?.status || `HTTP_${status || 0}`;
  const message = String(body?.error?.message || `FCM error (${status})`).slice(0, 240);

  const isInvalidTokenArg =
    errorCode === 'INVALID_ARGUMENT' &&
    /registration token|not a valid fcm|requested entity was not found/i.test(message);

  const permanentInvalidToken =
    status === 404 ||
    PERMANENT_TOKEN_ERRORS.has(errorCode) ||
    isInvalidTokenArg;

  return {
    errorCode,
    message,
    permanentInvalidToken,
  };
}

function stringifyDataPayload(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v === undefined || v === null) continue;
    out[String(k)] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

/**
 * Create a lightweight FCM HTTP v1 client using Google OAuth2 service-account JWTs.
 * Safe when Firebase credentials are unavailable (`configured: false`).
 */
const DEFAULT_NOTIFICATION_IMAGE_URL = 'https://rail-relay.vercel.app/images/railrelay-logo.png';

function resolveNotificationImageUrl(overrideUrl) {
  const candidate = String(
    overrideUrl ??
      process.env.FCM_NOTIFICATION_IMAGE_URL ??
      DEFAULT_NOTIFICATION_IMAGE_URL
  ).trim();
  return /^https:\/\/.+/i.test(candidate) ? candidate : null;
}

export function createFcmClient({
  credentials = undefined,
  imageUrl = undefined,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const resolved = credentials === undefined ? loadFirebaseCredentials() : credentials;
  const resolvedImageUrl = resolveNotificationImageUrl(imageUrl);
  if (!resolved || typeof fetchImpl !== 'function') {
    return {
      configured: false,
      projectId: null,
      async sendToToken() {
        return {
          ok: false,
          skipped: true,
          permanentInvalidToken: false,
          errorCode: 'FCM_UNCONFIGURED',
          error: 'Firebase credentials are not configured.',
        };
      },
    };
  }

  let cachedToken = '';
  let cachedExpiresAtMs = 0;
  let inflightTokenPromise = null;

  async function getAccessToken() {
    const currentMs = now();
    if (cachedToken && currentMs < cachedExpiresAtMs - 60000) {
      return cachedToken;
    }
    if (inflightTokenPromise) return inflightTokenPromise;

    inflightTokenPromise = (async () => {
      try {
        const assertion = createSignedJwtAssertion(resolved, Math.floor(currentMs / 1000));
        const res = await fetchImpl(GOOGLE_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion,
          }).toString(),
          signal: AbortSignal.timeout(8000),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || !body?.access_token) {
          throw new Error(`OAuth token exchange failed (${res.status})`);
        }
        const ttlSec = Math.max(120, Number(body.expires_in || 3600));
        cachedToken = body.access_token;
        cachedExpiresAtMs = currentMs + ttlSec * 1000;
        return cachedToken;
      } finally {
        inflightTokenPromise = null;
      }
    })();

    return inflightTokenPromise;
  }

  async function sendToToken({
    token,
    title,
    body,
    data = {},
    channelId = 'railrelay_risk_updates',
    priority = 'normal',
    ttlSeconds = 3600,
  } = {}) {
    if (!token || typeof token !== 'string') {
      return {
        ok: false,
        permanentInvalidToken: true,
        errorCode: 'INVALID_ARGUMENT',
        error: 'Missing device token.',
      };
    }

    let accessToken;
    try {
      accessToken = await getAccessToken();
    } catch (err) {
      return {
        ok: false,
        permanentInvalidToken: false,
        errorCode: 'AUTH_ERROR',
        error: err?.message || 'Failed to obtain Firebase access token.',
      };
    }

    const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(resolved.projectId)}/messages:send`;
    const isHigh = String(priority).toLowerCase() === 'high';
    const payload = {
      message: {
        token,
        notification: {
          title: String(title || 'RailRelay Alert').slice(0, 120),
          body: String(body || '').slice(0, 500),
          ...(resolvedImageUrl ? { image: resolvedImageUrl } : {}),
        },
        data: stringifyDataPayload(data),
        android: {
          priority: isHigh ? 'HIGH' : 'NORMAL',
          ttl: `${Math.max(60, Number(ttlSeconds || 3600))}s`,
          notification: {
            channel_id: String(channelId || 'railrelay_risk_updates'),
            icon: 'ic_stat_railrelay',
            color: '#1E88FF',
            ...(resolvedImageUrl ? { image: resolvedImageUrl } : {}),
            sound: 'default',
            default_light_settings: true,
          },
        },
        apns: {
          headers: {
            'apns-priority': isHigh ? '10' : '5',
          },
          payload: {
            aps: { sound: 'default' },
          },
          ...(resolvedImageUrl ? { fcm_options: { image: resolvedImageUrl } } : {}),
        },
      },
    };

    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      const resBody = await res.json().catch(() => ({}));
      if (res.ok) {
        return {
          ok: true,
          messageId: resBody?.name || null,
          permanentInvalidToken: false,
        };
      }

      if (res.status === 401) {
        cachedToken = '';
        cachedExpiresAtMs = 0;
      }

      const classified = classifyFcmError(res.status, resBody);
      return {
        ok: false,
        status: res.status,
        ...classified,
      };
    } catch (err) {
      return {
        ok: false,
        permanentInvalidToken: false,
        errorCode: 'NETWORK_ERROR',
        error: err?.message || 'FCM request failed.',
      };
    }
  }

  return {
    configured: true,
    projectId: resolved.projectId,
    sendToToken,
  };
}
