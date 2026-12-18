import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createFcmSender, createServiceAccountJwt, getFcmConfig } from '../backend/fcm.js';
import { createStore } from '../backend/aws.js';

const { privateKey: testPrivateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

describe('Firebase Cloud Messaging (HTTP v1)', () => {
  it('detects configuration status and unescapes newline sequences in private keys', () => {
    const escaped = testPrivateKey.replace(/\n/g, '\\n');
    const cfg = getFcmConfig({
      projectId: 'railrelay-test',
      clientEmail: 'svc@railrelay-test.iam.gserviceaccount.com',
      privateKey: `"${escaped}"`,
    });
    assert.equal(cfg.configured, true);
    assert.ok(cfg.privateKey.includes('\n'));

    const missing = getFcmConfig({ projectId: 'railrelay-test', clientEmail: '', privateKey: '' });
    assert.equal(missing.configured, false);
  });

  it('signs a valid 3-part RS256 JWT for Google OAuth2', () => {
    const jwt = createServiceAccountJwt({
      clientEmail: 'svc@railrelay-test.iam.gserviceaccount.com',
      privateKey: testPrivateKey,
      nowSec: 1700000000,
    });
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    assert.equal(payload.iss, 'svc@railrelay-test.iam.gserviceaccount.com');
    assert.equal(payload.aud, 'https://oauth2.googleapis.com/token');
    assert.equal(payload.exp - payload.iat, 3600);
  });

  it('exchanges OAuth token, sends FCM HTTP v1 notification, caches token, and flags unregistered tokens', async () => {
    const calls = [];
    const sender = createFcmSender({
      projectId: 'railrelay-test',
      clientEmail: 'svc@railrelay-test.iam.gserviceaccount.com',
      privateKey: testPrivateKey,
      now: () => 1700000000000,
      fetchImpl: async (url, options) => {
        calls.push({ url: String(url), options });
        if (String(url).includes('oauth2.googleapis.com/token')) {
          return new Response(JSON.stringify({ access_token: 'mock-access-token', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const body = JSON.parse(options.body);
        if (body.message.token === 'dead-token-123456789012345') {
          return new Response(
            JSON.stringify({ error: { status: 'NOT_FOUND', message: 'NotRegistered', details: [{ errorCode: 'UNREGISTERED' }] } }),
            { status: 404, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ name: 'projects/railrelay-test/messages/msg-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const result = await sender.sendToTokens({
      tokens: ['live-token-123456789012345', 'dead-token-123456789012345'],
      title: 'RailRelay Delay Alert',
      body: 'Train 31628 delayed by 12 min',
      channelId: 'railrelay_risk_critical',
      data: { journeyId: 'j1', delay: 12 },
    });

    assert.equal(result.sent, true);
    assert.equal(result.sentCount, 1);
    assert.deepEqual(result.messageIds, ['projects/railrelay-test/messages/msg-1']);
    assert.deepEqual(result.invalidTokens, ['dead-token-123456789012345']);

    // Second send reuses cached OAuth token (no second call to oauth2.googleapis.com).
    await sender.sendToTokens({ tokens: ['live-token-123456789012345'], title: 'Follow-up', body: 'On time' });
    const oauthCalls = calls.filter(c => c.url.includes('oauth2.googleapis.com/token'));
    assert.equal(oauthCalls.length, 1);
  });

  it('stores, filters, and deletes push tokens in memory store mode', async () => {
    const store = createStore({ tableName: '' });
    await store.savePushToken({ token: 'tok-a-12345678901234567890', platform: 'android', journeyId: 'j1' });
    await store.savePushToken({ token: 'tok-b-12345678901234567890', platform: 'android', journeyId: 'j2' });
    await store.savePushToken({ token: 'tok-g-12345678901234567890', platform: 'android', journeyId: '' });

    const forJ1 = await store.listPushTokens({ journeyId: 'j1' });
    assert.equal(forJ1.length, 2); // j1 + global
    await store.deletePushToken('tok-a-12345678901234567890');
    const afterDelete = await store.listPushTokens({ journeyId: 'j1' });
    assert.equal(afterDelete.length, 1);
  });
});
