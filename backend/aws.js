import { createHash, randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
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
 region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-south-1'
} = {}) {
 const fcmConfigured = Boolean(
  process.env.FIREBASE_PROJECT_ID &&
  process.env.FIREBASE_CLIENT_EMAIL &&
  process.env.FIREBASE_PRIVATE_KEY
 );
 return {
  region,
  dynamoConfigured: Boolean(tableName),
  tableName: tableName || null,
  snsConfigured: Boolean(topicArn || smsEnabled),
  snsTopicConfigured: Boolean(topicArn),
  smsEnabled: Boolean(smsEnabled || topicArn),
  fcmConfigured
 };
}

function stripKeys(item) {
 if (!item) return null;
 const { PK, SK, GSI1PK, GSI1SK, ttl, entityType, ...rest } = item;
 return rest;
}

/**
 * Create a journey/status/alert store backed by DynamoDB when configured,
 * falling back to in-memory Maps for local development.
 */
export function createStore({
 tableName = process.env.DYNAMODB_TABLE || '',
 region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-south-1',
 docClient = null
} = {}) {
 const useDynamo = Boolean(tableName);
 const db = docClient || (useDynamo
  ? DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } })
  : null);

 const memJourneys = new Map();
 const memStatuses = new Map();
 const memAlerts = new Map();
 const memPushTokens = new Map();
 const tokenHash = token => createHash('sha256').update(String(token || '')).digest('hex').slice(0, 32);

 async function saveJourney(journey) {
  const id = journey.id || randomUUID();
  const now = new Date().toISOString();
  const existing = await getJourney(id);
  const item = {
   ...journey,
   id,
   monitoringEnabled: journey.monitoringEnabled !== false,
   passengerPhone: normalizePhone(journey.passengerPhone) || journey.passengerPhone || '',
   createdAt: journey.createdAt || existing?.createdAt || now,
   updatedAt: now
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
     GSI1SK: now
    }
   }));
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
    Key: { PK: `JOURNEY#${id}`, SK: 'META' }
   }));
   return stripKeys(res.Item);
  }
  return memJourneys.get(id) || null;
 }

 async function listActiveJourneys() {
  if (db) {
   const res = await db.send(new QueryCommand({
    TableName: tableName,
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk',
    ExpressionAttributeValues: { ':pk': 'ACTIVE_JOURNEYS' },
    ScanIndexForward: false,
    Limit: 50
   }));
   return (res.Items || []).map(stripKeys);
  }
  return [...memJourneys.values()].filter(j => j.monitoringEnabled !== false);
 }

 async function saveTrainStatus(journeyId, statusSnapshot) {
  const now = new Date().toISOString();
  const item = {
   ...statusSnapshot,
   journeyId,
   updatedAt: statusSnapshot.updatedAt || now
  };
  if (db) {
   await db.send(new PutCommand({
    TableName: tableName,
    Item: {
     ...item,
     PK: `JOURNEY#${journeyId}`,
     SK: 'STATUS#LATEST',
     entityType: 'status',
     ttl: Math.floor(Date.now() / 1000) + 14 * 86400
    }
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
    Key: { PK: `JOURNEY#${journeyId}`, SK: 'STATUS#LATEST' }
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
   createdAt
  };
  if (db) {
   await db.send(new PutCommand({
    TableName: tableName,
    Item: {
     ...item,
     PK: `JOURNEY#${journeyId}`,
     SK: `ALERT#${createdAt}#${id}`,
     entityType: 'alert',
     ttl: Math.floor(Date.now() / 1000) + 30 * 86400
    }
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
    Limit: limit
   }));
   return (res.Items || []).map(stripKeys);
  }
  return (memAlerts.get(journeyId) || []).slice(0, limit);
 }

 async function savePushToken({ token, platform = 'android', journeyId = '' } = {}) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return null;
  const now = new Date().toISOString();
  const id = tokenHash(cleanToken);
  const item = {
   token: cleanToken,
   platform: String(platform || 'android').slice(0, 20),
   journeyId: String(journeyId || '').slice(0, 120),
   updatedAt: now
  };
  if (db) {
   await db.send(new PutCommand({
    TableName: tableName,
    Item: {
     ...item,
     PK: 'PUSH_TOKENS',
     SK: `TOKEN#${id}`,
     entityType: 'push_token',
     ttl: Math.floor(Date.now() / 1000) + 90 * 86400
    }
   }));
   return item;
  }
  memPushTokens.set(id, item);
  return item;
 }

 async function listPushTokens({ journeyId = '', limit = 50 } = {}) {
  let items = [];
  if (db) {
   const res = await db.send(new QueryCommand({
    TableName: tableName,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': 'PUSH_TOKENS', ':prefix': 'TOKEN#' },
    Limit: limit
   }));
   items = (res.Items || []).map(stripKeys);
  } else {
   items = [...memPushTokens.values()].slice(0, limit);
  }
  if (!journeyId) return items;
  return items.filter(t => !t.journeyId || t.journeyId === journeyId);
 }

 async function deletePushToken(token) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return;
  const id = tokenHash(cleanToken);
  if (db) {
   await db.send(new DeleteCommand({
    TableName: tableName,
    Key: { PK: 'PUSH_TOKENS', SK: `TOKEN#${id}` }
   }));
   return;
  }
  memPushTokens.delete(id);
 }

 return {
  mode: useDynamo ? 'dynamodb' : 'memory',
  saveJourney,
  getJourney,
  listActiveJourneys,
  saveTrainStatus,
  getTrainStatus,
  saveAlert,
  listAlerts,
  savePushToken,
  listPushTokens,
  deletePushToken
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
 snsClient = null
} = {}) {
 const canPublish = Boolean(snsClient || topicArn || smsEnabled);
 const client = snsClient || (canPublish ? new SNSClient({ region }) : null);

 async function sendNotification({ subject = 'RailRelay Alert', message, phoneNumber = '' } = {}) {
  const cleanMsg = String(message || '').trim();
  const validPhone = normalizePhone(phoneNumber);
  if (!cleanMsg) return { sent: false, channels: [], messageIds: [], skippedReason: 'Empty message' };
  if (!client) {
   return { sent: false, channels: [], messageIds: [], skippedReason: 'SNS is not configured (set SNS_TOPIC_ARN or SNS_SMS_ENABLED=true).' };
  }

  const channels = [];
  const messageIds = [];
  const errors = [];

  if (validPhone && (smsEnabled || topicArn || snsClient)) {
   try {
    const res = await client.send(new PublishCommand({
     PhoneNumber: validPhone,
     Message: cleanMsg.slice(0, 160),
     MessageAttributes: {
      'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' }
     }
    }));
    channels.push('sms');
    if (res?.MessageId) messageIds.push(res.MessageId);
   } catch (e) {
    errors.push(`SMS: ${e.message}`);
   }
  }

  if (topicArn) {
   try {
    const res = await client.send(new PublishCommand({
     TopicArn: topicArn,
     Subject: String(subject || 'RailRelay Alert').slice(0, 100),
     Message: cleanMsg
    }));
    channels.push('topic');
    if (res?.MessageId) messageIds.push(res.MessageId);
   } catch (e) {
    errors.push(`Topic: ${e.message}`);
   }
  }

  return {
   sent: channels.length > 0,
   channels,
   messageIds,
   errors: errors.length ? errors : undefined,
   skippedReason: channels.length === 0 && !errors.length ? 'No valid phone number or SNS topic configured.' : undefined
  };
 }

 return {
  configured: Boolean(topicArn || smsEnabled),
  sendNotification
 };
}
