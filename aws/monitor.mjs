import { createStore, createNotifier } from '../backend/aws.js';
import { createFcmSender } from '../backend/fcm.js';
import { createRailRadarClient } from '../backend/railradar.js';
import { DEFAULT_NOTIFY_PREFS, evaluateRiskNotifications, getJourneyRiskSummary } from '../ui/domain/journey.js';

const isIndianTrain = t => /^\d{5}$/.test(String(t || '').trim());

function isWithinTravelWindow(dateStr, nowMs) {
 if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return true;
 const target = new Date(`${dateStr}T12:00:00Z`).getTime();
 return Math.abs(target - nowMs) <= 2 * 86400000;
}

/**
 * Execute one scheduled monitoring pass across all active journeys:
 * 1. Load active journeys from DynamoDB (or local store).
 * 2. Fetch live RailRadar train status for supported train identifiers.
 * 3. Recalculate delay & connection risk and store status snapshots.
 * 4. Persist risk-change alerts to DynamoDB and publish SMS/notifications via SNS.
 */
export async function runMonitorCycle({
 store = createStore(),
 notifier = createNotifier(),
 fcm = createFcmSender(),
 fetchStatus = null,
 now = Date.now(),
 forceAll = false
} = {}) {
 const rail = fetchStatus ? null : createRailRadarClient();
 const getLiveStatus = fetchStatus || (params => rail.fetchTrainLiveStatus(params));

 const activeJourneys = await store.listActiveJourneys();
 const summary = {
  checkedAt: new Date(now).toISOString(),
  storeMode: store.mode,
  activeCount: activeJourneys.length,
  checkedJourneys: 0,
  updatedLegs: 0,
  alertsEmitted: 0,
  notificationsSent: 0,
  results: []
 };

 for (const journey of activeJourneys) {
  if (!forceAll && !isWithinTravelWindow(journey.date, now)) continue;
  const legs = Array.isArray(journey.legs) ? journey.legs : [];
  const indianLegs = legs.filter(l => isIndianTrain(l.train));
  if (indianLegs.length === 0) continue;

  summary.checkedJourneys += 1;
  const legStatuses = [];
  const updates = new Map();

  for (const leg of indianLegs) {
   try {
    const status = await getLiveStatus({
     train: leg.train,
     fromCode: leg.stationFromCode || leg.fromCode || '',
     toCode: leg.stationToCode || leg.toCode || ''
    });
    legStatuses.push({ legId: leg.id, train: leg.train, ...status });
    if (status?.available && status?.source === 'railradar') {
     updates.set(leg.id, status);
    }
   } catch (err) {
    legStatuses.push({ legId: leg.id, train: leg.train, available: false, error: err.message });
   }
  }

  let legChanges = 0;
  const nextLegs = legs.map(leg => {
   const u = updates.get(leg.id);
   if (!u) return leg;
   const nextDelay = (u.isLive || u.toStop?.delayArrival != null) ? Number(u.delayMinutes || 0) : Number(leg.delay || 0);
   const nextPlatform = u.platform || leg.platform || '';
   if (nextDelay !== Number(leg.delay || 0) || nextPlatform !== (leg.platform || '')) {
    legChanges += 1;
   }
   return { ...leg, delay: nextDelay, platform: nextPlatform };
  });
  summary.updatedLegs += legChanges;

  const updatedJourney = { ...journey, legs: nextLegs };
  const riskSummary = getJourneyRiskSummary(updatedJourney);
  const existingAlerts = await store.listAlerts(journey.id, 30);
  const evalResult = evaluateRiskNotifications({
   journey: updatedJourney,
   previousBaseline: journey.lastBaseline || null,
   prefs: journey.notifyPrefs || DEFAULT_NOTIFY_PREFS,
   existingAlerts,
   now
  });

  await store.saveTrainStatus(journey.id, {
   legs: legStatuses,
   worstRisk: riskSummary.worst,
   updatedAt: new Date(now).toISOString()
  });

  await store.saveJourney({
   ...updatedJourney,
   lastBaseline: evalResult.nextBaseline,
   lastRisk: riskSummary.worst
  });

  for (const alert of evalResult.alerts) {
   summary.alertsEmitted += 1;
   const notifyResult = await notifier.sendNotification({
    subject: `RailRelay: ${alert.title}`,
    message: `${alert.title} — ${alert.body}`,
    phoneNumber: updatedJourney.passengerPhone || ''
   });
   let fcmResult = { sent: false, sentCount: 0, invalidTokens: [] };
   if (fcm?.configured && typeof store.listPushTokens === 'function') {
    const tokenRecords = await store.listPushTokens({ journeyId: journey.id });
    const channelId = ['MISSED', 'HIGH RISK'].includes(alert.level) || alert.kind === 'delay-surge'
     ? 'railrelay_risk_critical'
     : 'railrelay_risk_updates';
    fcmResult = await fcm.sendToTokens({
     tokens: tokenRecords.map(t => t.token),
     title: `RailRelay: ${alert.title}`,
     body: alert.body || alert.title,
     channelId,
     data: { journeyId: String(journey.id), level: String(alert.level || ''), kind: String(alert.kind || '') }
    });
    for (const bad of fcmResult.invalidTokens || []) {
     await store.deletePushToken?.(bad).catch(() => {});
    }
   }
   if (notifyResult.sent || fcmResult.sent) summary.notificationsSent += 1;
   await store.saveAlert(journey.id, {
    ...alert,
    snsSent: notifyResult.sent,
    snsChannels: notifyResult.channels,
    snsMessageIds: notifyResult.messageIds,
    fcmSent: fcmResult.sent,
    fcmSentCount: fcmResult.sentCount
   });
  }

  summary.results.push({
   journeyId: journey.id,
   risk: riskSummary.worst.level,
   legChanges,
   alertsEmitted: evalResult.alerts.length
  });
 }

 return summary;
}

/**
 * AWS Lambda entrypoint triggered by EventBridge scheduled rule.
 */
export async function handler(event = {}) {
 const result = await runMonitorCycle({ forceAll: Boolean(event.forceAll) });
 console.log('RailRelay monitor cycle:', JSON.stringify(result));
 return {
  statusCode: 200,
  body: result
 };
}
