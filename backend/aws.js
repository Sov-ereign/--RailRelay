import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';

const E164_RE = /^\+[1-9]\d{6,14}$/;

export function normalizePhone(phone) {
  const cleaned = String(phone || '').replace(/[\s\-()]/g, '').trim();
  return E164_RE.test(cleaned) ? cleaned : '';
}

export function getAwsStatus({
  tableName = process.env.DYNAMODB_TABLE || '',
  topicArn = process.env.SNS_TOPIC_ARN || '',
  smsEnabled = process.env.SNS_SMS_ENABLED === 'true',
  region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-south-1',
} = {}) {
  const explicitSmsEnabled = smsEnabled === true;
  return {
    region,
    dynamoConfigured: Boolean(tableName),
    tableName: tableName || null,
    snsConfigured: Boolean(topicArn || explicitSmsEnabled),
    snsTopicConfigured: Boolean(topicArn),
    smsEnabled: explicitSmsEnabled,
  };
}

function stripKeys(item) {
  if (!item) return null;
  const { PK, SK, GSI1PK, GSI1SK, ttl, entityType, ...rest } = item;
  return rest;
}

function sanitizeDeviceRecord(item, { includeSecrets = false, includeToken = false } = {}) {
  const clean = stripKeys(item);
  if (!clean) return null;
  if (includeSecrets && includeToken) return clean;
  const out = { ...clean };
  if (!includeSecrets) {
    delete out.secretHash;
    delete out.secretSalt;
  }
  if (!includeToken) {
    out.hasFcmToken = Boolean(out.fcmToken);
    delete out.fcmToken;
  }
  return out;
}

/**
 * Create a journey/status/alert/device store backed by DynamoDB when configured,
 * falling back to in-memory Maps for local development.
 */
export function createStore({
  tableName = process.env.DYNAMODB_TABLE || '',
  region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-south-1',
  docClient = null,
} = {}) {
  const useDynamo = Boolean(tableName);
  const db = docClient || (useDynamo
    ? DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } })
    : null);

  const memJourneys = new Map();
  const memStatuses = new Map();
  const memAlerts = new Map();
  const memDevices = new Map();
  const memBindings = new Map(); // `${journeyId}::${deviceId}` -> binding
  const memDedupes = new Map(); // `${journeyId}::${dedupeKey}` -> expiresAtMs
  const memRateLimits = new Map(); // `${bucketId}:${windowStart}` -> { count, expiresAtMs }

  async function saveJourney(journey) {
    const id = journey.id || randomUUID();
    const now = new Date().toISOString();
    const existing = await getJourney(id);
    const ownerDeviceId = journey.ownerDeviceId || existing?.ownerDeviceId || '';
    const item = {
      ...journey,
      id,
      ownerDeviceId,
      monitoringEnabled: journey.monitoringEnabled !== false,
      passengerPhone: normalizePhone(journey.passengerPhone) || journey.passengerPhone || '',
      createdAt: journey.createdAt || existing?.createdAt || now,
      updatedAt: now,
    };

    if (db) {
      await db.send(new PutCommand({
        TableName: tableName,
        Item: {
          ...item,
          PK: `JOURNEY#${id}`,
          SK: 'META',
          entityType: 'journey',
          GSI1PK: item.monitoringEnabled ? 'ACTIVE_JOURNEYS' : 'PAUSED_JOURNEYS',
          GSI1SK: now,
        },
      }));
      if (ownerDeviceId) {
        await db.send(new PutCommand({
          TableName: tableName,
          Item: {
            PK: `DEVICE#${ownerDeviceId}`,
            SK: `JOURNEY#${id}`,
            entityType: 'device_journey',
            journeyId: id,
            deviceId: ownerDeviceId,
            updatedAt: now,
          },
        }));
      }
      return item;
    }

    memJourneys.set(id, item);
    return item;
  }

  async function getJourney(id) {
    if (!id) return null;
    if (db) {
      const res = await db.send(new GetCommand({
        TableName: tableName,
        Key: { PK: `JOURNEY#${id}`, SK: 'META' },
      }));
      return stripKeys(res.Item);
    }
    return memJourneys.get(id) || null;
  }

  async function listActiveJourneys() {
    if (db) {
      const items = [];
      let exclusiveStartKey;
      do {
        const res = await db.send(new QueryCommand({
          TableName: tableName,
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :pk',
          ExpressionAttributeValues: { ':pk': 'ACTIVE_JOURNEYS' },
          ScanIndexForward: false,
          Limit: 100,
          ExclusiveStartKey: exclusiveStartKey,
        }));
        for (const row of res.Items || []) {
          items.push(stripKeys(row));
        }
        exclusiveStartKey = res.LastEvaluatedKey;
      } while (exclusiveStartKey);
      return items;
    }
    return [...memJourneys.values()].filter(j => j.monitoringEnabled !== false);
  }

  async function listDeviceJourneys(deviceId) {
    if (!deviceId) return [];
    if (db) {
      const res = await db.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': `DEVICE#${deviceId}`, ':prefix': 'JOURNEY#' },
        ScanIndexForward: false,
        Limit: 50,
      }));
      const ids = (res.Items || []).map(row => row.journeyId).filter(Boolean);
      const loaded = await Promise.all(ids.map(id => getJourney(id)));
      return loaded.filter(j => j && j.ownerDeviceId === deviceId);
    }
    return [...memJourneys.values()].filter(j => j.ownerDeviceId === deviceId);
  }

  async function saveTrainStatus(journeyId, statusSnapshot) {
    const now = new Date().toISOString();
    const item = {
      ...statusSnapshot,
      journeyId,
      updatedAt: statusSnapshot.updatedAt || now,
    };
    if (db) {
      await db.send(new PutCommand({
        TableName: tableName,
        Item: {
          ...item,
          PK: `JOURNEY#${journeyId}`,
          SK: 'STATUS#LATEST',
          entityType: 'status',
          ttl: Math.floor(Date.now() / 1000) + 14 * 86400,
        },
      }));
      return item;
    }
    memStatuses.set(journeyId, item);
    return item;
  }

  async function getTrainStatus(journeyId) {
    if (!journeyId) return null;
    if (db) {
      const res = await db.send(new GetCommand({
        TableName: tableName,
        Key: { PK: `JOURNEY#${journeyId}`, SK: 'STATUS#LATEST' },
      }));
      return stripKeys(res.Item);
    }
    return memStatuses.get(journeyId) || null;
  }

  async function saveAlert(journeyId, alert) {
    const createdAt = alert.createdAt || new Date().toISOString();
    const id = alert.id || randomUUID();
    const item = {
      ...alert,
      id,
      journeyId,
      createdAt,
    };
    if (db) {
      await db.send(new PutCommand({
        TableName: tableName,
        Item: {
          ...item,
          PK: `JOURNEY#${journeyId}`,
          SK: `ALERT#${createdAt}#${id}`,
          entityType: 'alert',
          ttl: Math.floor(Date.now() / 1000) + 30 * 86400,
        },
      }));
      return item;
    }
    const list = memAlerts.get(journeyId) || [];
    list.unshift(item);
    memAlerts.set(journeyId, list.slice(0, 30));
    return item;
  }

  async function listAlerts(journeyId, limit = 30) {
    if (!journeyId) return [];
    if (db) {
      const res = await db.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': `JOURNEY#${journeyId}`, ':prefix': 'ALERT#' },
        ScanIndexForward: false,
        Limit: limit,
      }));
      return (res.Items || []).map(stripKeys);
    }
    return (memAlerts.get(journeyId) || []).slice(0, limit);
  }

  async function registerDevice({
    deviceId,
    platform,
    fcmToken = '',
    secretHash,
    secretSalt,
    pushEnabled = Boolean(fcmToken),
  }) {
    const now = new Date().toISOString();
    const item = {
      deviceId,
      platform,
      fcmToken: fcmToken || '',
      secretHash,
      secretSalt,
      pushEnabled: Boolean(pushEnabled && fcmToken),
      failureCount: 0,
      invalidReason: '',
      invalidatedAt: '',
      createdAt: now,
      updatedAt: now,
      tokenUpdatedAt: fcmToken ? now : '',
      lastSeenAt: now,
    };

    if (db) {
      await db.send(new PutCommand({
        TableName: tableName,
        Item: {
          ...item,
          PK: `DEVICE#${deviceId}`,
          SK: 'META',
          entityType: 'device',
          ttl: Math.floor(Date.now() / 1000) + 90 * 86400,
        },
      }));
      return sanitizeDeviceRecord(item);
    }

    memDevices.set(deviceId, item);
    return sanitizeDeviceRecord(item);
  }

  async function getDevice(deviceId, { includeSecrets = false, includeToken = false } = {}) {
    if (!deviceId) return null;
    if (db) {
      const res = await db.send(new GetCommand({
        TableName: tableName,
        Key: { PK: `DEVICE#${deviceId}`, SK: 'META' },
      }));
      return sanitizeDeviceRecord(res.Item, { includeSecrets, includeToken });
    }
    const existing = memDevices.get(deviceId);
    return sanitizeDeviceRecord(existing, { includeSecrets, includeToken });
  }

  async function updateDeviceToken({ deviceId, platform, fcmToken, pushEnabled }) {
    const existing = await getDevice(deviceId, { includeSecrets: true, includeToken: true });
    if (!existing) return null;

    const now = new Date().toISOString();
    const nextToken = fcmToken !== undefined ? String(fcmToken || '') : (existing.fcmToken || '');
    const nextPushEnabled = pushEnabled !== undefined
      ? Boolean(pushEnabled && nextToken)
      : Boolean(nextToken);

    const updated = {
      ...existing,
      platform: platform || existing.platform,
      fcmToken: nextToken,
      pushEnabled: nextPushEnabled,
      failureCount: nextToken && nextToken !== existing.fcmToken ? 0 : (existing.failureCount || 0),
      invalidReason: nextToken ? '' : (existing.invalidReason || ''),
      invalidatedAt: nextToken ? '' : (existing.invalidatedAt || ''),
      tokenUpdatedAt: nextToken && nextToken !== existing.fcmToken ? now : (existing.tokenUpdatedAt || ''),
      lastSeenAt: now,
      updatedAt: now,
    };

    if (db) {
      await db.send(new PutCommand({
        TableName: tableName,
        Item: {
          ...updated,
          PK: `DEVICE#${deviceId}`,
          SK: 'META',
          entityType: 'device',
          ttl: Math.floor(Date.now() / 1000) + 90 * 86400,
        },
      }));
      return sanitizeDeviceRecord(updated);
    }

    memDevices.set(deviceId, updated);
    return sanitizeDeviceRecord(updated);
  }

  async function invalidateDeviceToken(deviceId, reason = 'UNREGISTERED', { clearToken = true } = {}) {
    const existing = await getDevice(deviceId, { includeSecrets: true, includeToken: true });
    if (!existing) return null;

    const now = new Date().toISOString();
    const updated = {
      ...existing,
      fcmToken: clearToken ? '' : existing.fcmToken,
      pushEnabled: clearToken ? false : existing.pushEnabled,
      failureCount: Number(existing.failureCount || 0) + 1,
      invalidReason: String(reason || 'UNREGISTERED').slice(0, 80),
      invalidatedAt: clearToken ? now : (existing.invalidatedAt || ''),
      updatedAt: now,
    };

    if (db) {
      await db.send(new PutCommand({
        TableName: tableName,
        Item: {
          ...updated,
          PK: `DEVICE#${deviceId}`,
          SK: 'META',
          entityType: 'device',
          ttl: Math.floor(Date.now() / 1000) + 90 * 86400,
        },
      }));
      return sanitizeDeviceRecord(updated);
    }

    memDevices.set(deviceId, updated);
    return sanitizeDeviceRecord(updated);
  }

  async function bindJourneyDevice(journeyId, deviceId) {
    if (!journeyId || !deviceId) return null;
    const now = new Date().toISOString();
    const binding = {
      journeyId,
      deviceId,
      createdAt: now,
      updatedAt: now,
    };

    if (db) {
      await db.send(new PutCommand({
        TableName: tableName,
        Item: {
          ...binding,
          PK: `JOURNEY#${journeyId}`,
          SK: `DEVICE#${deviceId}`,
          entityType: 'journey_device',
          GSI1PK: `DEVICE_SUBS#${deviceId}`,
          GSI1SK: `JOURNEY#${journeyId}`,
          ttl: Math.floor(Date.now() / 1000) + 14 * 86400,
        },
      }));
      return binding;
    }

    memBindings.set(`${journeyId}::${deviceId}`, binding);
    return binding;
  }

  async function unbindJourneyDevice(journeyId, deviceId) {
    if (!journeyId || !deviceId) return;
    if (db) {
      await db.send(new DeleteCommand({
        TableName: tableName,
        Key: { PK: `JOURNEY#${journeyId}`, SK: `DEVICE#${deviceId}` },
      }));
      return;
    }
    memBindings.delete(`${journeyId}::${deviceId}`);
  }

  async function listJourneyDevices(journeyId) {
    if (!journeyId) return [];
    let deviceIds = [];
    if (db) {
      const res = await db.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': `JOURNEY#${journeyId}`, ':prefix': 'DEVICE#' },
        Limit: 50,
      }));
      deviceIds = (res.Items || []).map(row => row.deviceId).filter(Boolean);
    } else {
      for (const binding of memBindings.values()) {
        if (binding.journeyId === journeyId) deviceIds.push(binding.deviceId);
      }
    }

    const devices = await Promise.all(
      [...new Set(deviceIds)].map(id => getDevice(id, { includeSecrets: false, includeToken: true }))
    );
    return devices.filter(d => d && d.pushEnabled && d.fcmToken);
  }

  async function claimAlertDedupe(journeyId, dedupeKey, ttlSeconds = 600, nowMs = Date.now()) {
    if (!journeyId || !dedupeKey) return true;
    const cleanKey = String(dedupeKey).slice(0, 180);
    const nowEpoch = Math.floor(nowMs / 1000);

    if (db) {
      try {
        await db.send(new PutCommand({
          TableName: tableName,
          Item: {
            PK: `JOURNEY#${journeyId}`,
            SK: `DEDUPE#${cleanKey}`,
            entityType: 'alert_dedupe',
            createdAt: new Date(nowMs).toISOString(),
            ttl: nowEpoch + Math.max(60, Number(ttlSeconds || 600)),
          },
          ConditionExpression: 'attribute_not_exists(PK) OR #ttl <= :nowEpoch',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':nowEpoch': nowEpoch },
        }));
        return true;
      } catch (err) {
        if (err?.name === 'ConditionalCheckFailedException') {
          return false;
        }
        throw err;
      }
    }

    const memKey = `${journeyId}::${cleanKey}`;
    const existingExpiry = memDedupes.get(memKey);
    if (existingExpiry && existingExpiry > nowMs) {
      return false;
    }
    memDedupes.set(memKey, nowMs + Math.max(60, Number(ttlSeconds || 600)) * 1000);
    return true;
  }

  async function consumeRateLimit(bucketId, { windowMs = 60000, maxRequests = 30, nowMs = Date.now() } = {}) {
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - nowMs) / 1000));

    if (db) {
      const ttlEpoch = Math.floor((windowStart + windowMs) / 1000) + 60;
      const res = await db.send(new UpdateCommand({
        TableName: tableName,
        Key: { PK: `RATELIMIT#${bucketId}`, SK: `WINDOW#${windowStart}` },
        UpdateExpression: 'ADD #count :one SET #ttl = :ttl, entityType = :type',
        ExpressionAttributeNames: { '#count': 'count', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':ttl': ttlEpoch, ':type': 'rate_limit' },
        ReturnValues: 'UPDATED_NEW',
      }));
      const count = Number(res?.Attributes?.count || 1);
      return {
        allowed: count <= maxRequests,
        remaining: Math.max(0, maxRequests - count),
        retryAfterSeconds,
      };
    }

    const key = `${bucketId}:${windowStart}`;
    const entry = memRateLimits.get(key);
    const count = (entry && entry.expiresAtMs > nowMs ? entry.count : 0) + 1;
    memRateLimits.set(key, { count, expiresAtMs: windowStart + windowMs });
    if (memRateLimits.size > 2000) {
      for (const [k, v] of memRateLimits.entries()) {
        if (v.expiresAtMs <= nowMs) memRateLimits.delete(k);
      }
    }
    return {
      allowed: count <= maxRequests,
      remaining: Math.max(0, maxRequests - count),
      retryAfterSeconds,
    };
  }

  return {
    mode: useDynamo ? 'dynamodb' : 'memory',
    saveJourney,
    getJourney,
    listActiveJourneys,
    listDeviceJourneys,
    saveTrainStatus,
    getTrainStatus,
    saveAlert,
    listAlerts,
    registerDevice,
    getDevice,
    updateDeviceToken,
    invalidateDeviceToken,
    bindJourneyDevice,
    unbindJourneyDevice,
    listJourneyDevices,
    claimAlertDedupe,
    consumeRateLimit,
  };
}

/**
 * Create an SNS notifier that sends SMS (when E.164 phoneNumber is provided)
 * and/or publishes to an SNS topic (for email/push/webhook subscribers).
 */
export function createNotifier({
  topicArn = process.env.SNS_TOPIC_ARN || '',
  smsEnabled = process.env.SNS_SMS_ENABLED === 'true',
  region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-south-1',
  snsClient = null,
} = {}) {
  const explicitSmsEnabled = smsEnabled === true;
  const topicConfigured = Boolean(topicArn);
  const canPublish = Boolean(snsClient || topicConfigured || explicitSmsEnabled);
  const client = snsClient || (canPublish ? new SNSClient({ region }) : null);

  async function sendNotification({ subject = 'RailRelay Alert', message, phoneNumber = '' } = {}) {
    const cleanMsg = String(message || '').trim();
    const validPhone = normalizePhone(phoneNumber);
    if (!cleanMsg) return { sent: false, channels: [], messageIds: [], skippedReason: 'Empty message' };
    if (!client) {
      return {
        sent: false,
        channels: [],
        messageIds: [],
        skippedReason: 'SNS is not configured (set SNS_TOPIC_ARN or SNS_SMS_ENABLED=true).',
      };
    }

    const channels = [];
    const messageIds = [];
    const errors = [];

    if (validPhone && explicitSmsEnabled) {
      try {
        const res = await client.send(new PublishCommand({
          PhoneNumber: validPhone,
          Message: cleanMsg.slice(0, 160),
          MessageAttributes: {
            'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' },
          },
        }));
        channels.push('sms');
        if (res?.MessageId) messageIds.push(res.MessageId);
      } catch (e) {
        errors.push(`SMS: ${e.message}`);
      }
    }

    if (topicConfigured) {
      try {
        const res = await client.send(new PublishCommand({
          TopicArn: topicArn,
          Subject: String(subject || 'RailRelay Alert').slice(0, 100),
          Message: cleanMsg,
        }));
        channels.push('topic');
        if (res?.MessageId) messageIds.push(res.MessageId);
      } catch (e) {
        errors.push(`Topic: ${e.message}`);
      }
    }

    let skippedReason;
    if (channels.length === 0 && !errors.length) {
      skippedReason = validPhone && !explicitSmsEnabled && !topicConfigured
        ? 'SMS delivery is disabled (set SNS_SMS_ENABLED=true) and no SNS topic is configured.'
        : 'No valid phone number or SNS topic configured.';
    }

    return {
      sent: channels.length > 0,
      channels,
      messageIds,
      errors: errors.length ? errors : undefined,
      skippedReason,
    };
  }

  return {
    configured: Boolean(topicConfigured || explicitSmsEnabled),
    topicConfigured,
    smsEnabled: explicitSmsEnabled,
    sendNotification,
  };
}
