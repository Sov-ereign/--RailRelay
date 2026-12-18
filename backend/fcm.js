import { createSign } from 'node:crypto';

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function normalizePrivateKey(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  return value.replace(/^["']|["']$/g, '').replace(/\\n/g, '\n');
}

export function getFcmConfig({
  projectId = process.env.FIREBASE_PROJECT_ID || '',
  clientEmail = process.env.FIREBASE_CLIENT_EMAIL || '',
  privateKey = process.env.FIREBASE_PRIVATE_KEY || '',
} = {}) {
  const cleanProjectId = String(projectId || '').trim();
  const cleanEmail = String(clientEmail || '').trim();
  const cleanKey = normalizePrivateKey(privateKey);
  const configured = Boolean(cleanProjectId && cleanEmail && cleanKey.includes('BEGIN PRIVATE KEY'));
  return {
    configured,
    projectId: cleanProjectId,
    clientEmail: cleanEmail,
    privateKey: cleanKey,
  };
}

/**
 * Sign a short-lived RS256 service-account JWT for Google OAuth2 token exchange.
 */
export function createServiceAccountJwt({ clientEmail, privateKey, nowSec = Math.floor(Date.now() / 1000) }) {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      iss: clientEmail,
      scope: FCM_SCOPE,
      aud: OAUTH_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const unsigned = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = base64Url(signer.sign(privateKey));
  return `${unsigned}.${signature}`;
}

/**
 * Create a lightweight zero-dependency Firebase Cloud Messaging (HTTP v1) sender.
 * Caches the OAuth2 access token in memory until shortly before expiry.
 */
export function createFcmSender({
  projectId = process.env.FIREBASE_PROJECT_ID || '',
  clientEmail = process.env.FIREBASE_CLIENT_EMAIL || '',
  privateKey = process.env.FIREBASE_PRIVATE_KEY || '',
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  const config = getFcmConfig({ projectId, clientEmail, privateKey });
  let cachedAccessToken = '';
  let cachedExpiresAtMs = 0;

  async function getAccessToken() {
    if (cachedAccessToken && now() < cachedExpiresAtMs - 60_000) {
      return cachedAccessToken;
    }
    const assertion = createServiceAccountJwt({
      clientEmail: config.clientEmail,
      privateKey: config.privateKey,
      nowSec: Math.floor(now() / 1000),
    });
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
    const resp = await fetchImpl(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(10000),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json?.access_token) {
      throw new Error(json?.error_description || json?.error || `Google OAuth token exchange failed (${resp.status}).`);
    }
    cachedAccessToken = json.access_token;
    cachedExpiresAtMs = now() + Number(json.expires_in || 3600) * 1000;
    return cachedAccessToken;
  }

  async function sendToTokens({
    tokens = [],
    title = 'RailRelay Alert',
    body = '',
    data = {},
    channelId = 'railrelay_risk_updates',
    priority = 'high',
  } = {}) {
    const cleanTokens = [...new Set((Array.isArray(tokens) ? tokens : [tokens]).map(t => String(t || '').trim()).filter(Boolean))];
    if (!config.configured) {
      return {
        sent: false,
        sentCount: 0,
        messageIds: [],
        invalidTokens: [],
        skippedReason: 'Firebase FCM credentials are not configured.',
      };
    }
    if (!cleanTokens.length) {
      return {
        sent: false,
        sentCount: 0,
        messageIds: [],
        invalidTokens: [],
        skippedReason: 'No registered device push tokens.',
      };
    }

    const accessToken = await getAccessToken();
    const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`;
    const stringData = Object.fromEntries(
      Object.entries(data || {}).map(([k, v]) => [String(k), String(v ?? '')])
    );

    const messageIds = [];
    const invalidTokens = [];
    const errors = [];

    for (const token of cleanTokens) {
      try {
        const resp = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token,
              notification: {
                title: String(title || 'RailRelay Alert').slice(0, 120),
                body: String(body || '').slice(0, 400),
              },
              data: stringData,
              android: {
                priority: priority === 'normal' ? 'NORMAL' : 'HIGH',
                notification: {
                  channel_id: channelId || 'railrelay_risk_updates',
                  sound: 'default',
                },
              },
            },
          }),
          signal: AbortSignal.timeout(10000),
        });
        const json = await resp.json().catch(() => ({}));
        if (resp.ok && json?.name) {
          messageIds.push(json.name);
        } else {
          const errCode = json?.error?.details?.find(d => d?.errorCode)?.errorCode || json?.error?.status || '';
          if (errCode === 'UNREGISTERED' || resp.status === 404) {
            invalidTokens.push(token);
          }
          errors.push(json?.error?.message || `FCM HTTP ${resp.status}`);
        }
      } catch (err) {
        errors.push(err?.message || 'FCM request failed.');
      }
    }

    return {
      sent: messageIds.length > 0,
      sentCount: messageIds.length,
      messageIds,
      invalidTokens,
      errors: errors.length ? errors : undefined,
    };
  }

  return {
    configured: config.configured,
    projectId: config.projectId || null,
    sendToTokens,
  };
}
