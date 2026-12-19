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
        ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
      }));
      return sanitizeDeviceRecord(item);
    }

    if (memDevices.has(deviceId)) {
      const err = new Error('Conditional check failed');
      err.name = 'ConditionalCheckFailedException';
      throw err;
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
    if (!deviceId) return null;
    const now = new Date().toISOString();
    const ttl = Math.floor(Date.now() / 1000) + 90 * 86400;

    if (db) {
      const key = { PK: `DEVICE#${deviceId}`, SK: 'META' };

      // Helper to run atomic conditional UpdateCommand returning sanitized record or null on condition miss.
      const runConditionalUpdate = async params => {
        try {
          const res = await db.send(new UpdateCommand({
            TableName: tableName,
            Key: key,
            ReturnValues: 'ALL_NEW',
            ...params,
          }));
          return sanitizeDeviceRecord(res?.Attributes);
        } catch (err) {
          if (err?.name === 'ConditionalCheckFailedException') return null;
          throw err;
        }
      };

      // Case 1: token omitted — update metadata without clobbering fcmToken, failureCount, or invalidation state.
      if (fcmToken === undefined) {
        const setParts = ['lastSeenAt = :now', 'updatedAt = :now', '#ttl = :ttl'];
        const exprNames = { '#ttl': 'ttl' };
        const exprValues = { ':now': now, ':ttl': ttl };
        if (platform) {
          setParts.push('platform = :platform');
          exprValues[':platform'] = platform;
        }
        if (pushEnabled === false) {
          setParts.push('pushEnabled = :false');
          exprValues[':false'] = false;
        } else if (pushEnabled === true) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const enabledRes = await runConditionalUpdate({
              UpdateExpression: `SET ${[...setParts, 'pushEnabled = :true'].join(', ')}`,
              ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK) AND attribute_exists(fcmToken) AND fcmToken <> :empty',
              ExpressionAttributeNames: exprNames,
              ExpressionAttributeValues: { ...exprValues, ':true': true, ':empty': '' },
            });
            if (enabledRes) return enabledRes;
            // Device exists with empty token -> keep pushEnabled false atomically; missing device returns null.
            const disabledRes = await runConditionalUpdate({
              UpdateExpression: `SET ${[...setParts, 'pushEnabled = :false'].join(', ')}`,
              ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK) AND (attribute_not_exists(fcmToken) OR fcmToken = :empty)',
              ExpressionAttributeNames: exprNames,
              ExpressionAttributeValues: { ...exprValues, ':false': false, ':empty': '' },
            });
            if (disabledRes) return disabledRes;
          }
          return null;
        }
        return runConditionalUpdate({
          UpdateExpression: `SET ${setParts.join(', ')}`,
          ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK)',
          ExpressionAttributeNames: exprNames,
          ExpressionAttributeValues: exprValues,
        });
      }

      const nextToken = String(fcmToken || '');
      const baseSet = ['fcmToken = :fcmToken', 'pushEnabled = :pushEnabled', 'lastSeenAt = :now', 'updatedAt = :now', '#ttl = :ttl'];
      const baseNames = { '#ttl': 'ttl' };
      const baseValues = {
        ':fcmToken': nextToken,
        ':pushEnabled': pushEnabled !== undefined ? Boolean(pushEnabled && nextToken) : Boolean(nextToken),
        ':now': now,
        ':ttl': ttl,
      };
      if (platform) {
        baseSet.push('platform = :platform');
        baseValues[':platform'] = platform;
      }

      // Case 2: explicitly clearing token — never resurrect missing device, preserve failure/invalidation metadata.
      if (!nextToken) {
        return runConditionalUpdate({
          UpdateExpression: `SET ${baseSet.join(', ')}`,
          ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK)',
          ExpressionAttributeNames: baseNames,
          ExpressionAttributeValues: baseValues,
        });
      }

      // Case 3: setting a non-empty token.
      // First attempt conditional update when token actually changes (resets failureCount & invalidation metadata).
      // Bounded retry handles a concurrent token flip between the two conditional attempts.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const changedRes = await runConditionalUpdate({
          UpdateExpression: `SET ${[...baseSet, 'failureCount = :zero', 'invalidReason = :empty', 'invalidatedAt = :empty', 'tokenUpdatedAt = :now'].join(', ')}`,
          ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK) AND (attribute_not_exists(fcmToken) OR fcmToken <> :fcmToken)',
          ExpressionAttributeNames: baseNames,
          ExpressionAttributeValues: { ...baseValues, ':zero': 0, ':empty': '' },
        });
        if (changedRes) return changedRes;

        // Otherwise token already matches nextToken (preserve failureCount/tokenUpdatedAt) or device is missing.
        const sameRes = await runConditionalUpdate({
          UpdateExpression: `SET ${[...baseSet, 'invalidReason = :empty', 'invalidatedAt = :empty'].join(', ')}`,
          ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK) AND fcmToken = :fcmToken',
          ExpressionAttributeNames: baseNames,
          ExpressionAttributeValues: { ...baseValues, ':empty': '' },
        });
        if (sameRes) return sameRes;
      }
      return null;
    }

    const existing = memDevices.get(deviceId);
    if (!existing) return null;

    const nextToken = fcmToken !== undefined ? String(fcmToken || '') : (existing.fcmToken || '');
    const nextPushEnabled = pushEnabled !== undefined
      ? Boolean(pushEnabled && nextToken)
      : (fcmToken !== undefined ? Boolean(nextToken) : existing.pushEnabled);

    const tokenChanged = fcmToken !== undefined && Boolean(nextToken) && nextToken !== existing.fcmToken;
    const updated = {
      ...existing,
      platform: platform || existing.platform,
      fcmToken: nextToken,
      pushEnabled: nextPushEnabled,
      failureCount: tokenChanged ? 0 : (existing.failureCount || 0),
      invalidReason: fcmToken !== undefined && nextToken ? '' : (existing.invalidReason || ''),
      invalidatedAt: fcmToken !== undefined && nextToken ? '' : (existing.invalidatedAt || ''),
      tokenUpdatedAt: tokenChanged ? now : (existing.tokenUpdatedAt || ''),
      lastSeenAt: now,
      updatedAt: now,
    };

    memDevices.set(deviceId, updated);
    return sanitizeDeviceRecord(updated);
  }

  async function invalidateDeviceToken(deviceId, reason = 'UNREGISTERED', { clearToken = true, expectedToken = undefined } = {}) {
    if (!deviceId) return null;
    const now = new Date().toISOString();
    const cleanReason = String(reason || 'UNREGISTERED').slice(0, 80);

    if (db) {
      const ttl = Math.floor(Date.now() / 1000) + 90 * 86400;
      const hasExpected = expectedToken !== undefined;
      const setParts = clearToken
        ? ['fcmToken = :empty', 'pushEnabled = :false', 'invalidReason = :reason', 'invalidatedAt = :now', 'updatedAt = :now', '#ttl = :ttl']
        : ['invalidReason = :reason', 'updatedAt = :now', '#ttl = :ttl'];
      const exprValues = {
        ':reason': cleanReason,
        ':now': now,
        ':ttl': ttl,
        ':one': 1,
        ...(clearToken ? { ':empty': '', ':false': false } : {}),
        ...(hasExpected ? { ':expectedToken': String(expectedToken || '') } : {}),
      };
      const condition = hasExpected
        ? 'attribute_exists(PK) AND attribute_exists(SK) AND fcmToken = :expectedToken'
        : 'attribute_exists(PK) AND attribute_exists(SK)';

      try {
        const res = await db.send(new UpdateCommand({
          TableName: tableName,
          Key: { PK: `DEVICE#${deviceId}`, SK: 'META' },
          UpdateExpression: `SET ${setParts.join(', ')} ADD failureCount :one`,
          ConditionExpression: condition,
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: exprValues,
          ReturnValues: 'ALL_NEW',
        }));
        return sanitizeDeviceRecord(res?.Attributes);
      } catch (err) {
        if (err?.name === 'ConditionalCheckFailedException') return null;
        throw err;
      }
    }

    const existing = memDevices.get(deviceId);
    if (!existing) return null;
    if (
      expectedToken !== undefined &&
      (!Object.hasOwn(existing, 'fcmToken') || existing.fcmToken !== String(expectedToken || ''))
    ) {
      return null;
    }

    const updated = {
      ...existing,
      fcmToken: clearToken ? '' : existing.fcmToken,
      pushEnabled: clearToken ? false : existing.pushEnabled,
      failureCount: Number(existing.failureCount || 0) + 1,
      invalidReason: cleanReason,
      invalidatedAt: clearToken ? now : (existing.invalidatedAt || ''),
      updatedAt: now,
    };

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
    if (!entry && memRateLimits.size >= 2000) {
      for (const [storedKey, storedValue] of memRateLimits) {
        if (storedValue.expiresAtMs <= nowMs) memRateLimits.delete(storedKey);
      }
      if (memRateLimits.size >= 2000) {
        throw new Error('In-memory rate-limit store is at capacity.');
      }
    }
    memRateLimits.set(key, { count, expiresAtMs: windowStart + windowMs });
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
