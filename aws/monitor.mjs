import { createStore, createNotifier } from '../backend/aws.js';
import { createFcmClient } from '../backend/fcm.js';
import { createNtesClient, isValidTrainIdentifier } from '../backend/ntes.js';
import { repairItinerary, DEFAULT_NOTIFY_PREFS, evaluateRiskNotifications, getJourneyRiskSummary } from '../ui/domain/journey.js';
import { evaluateJourneyAlerts, isFogRerouteAlertKind, normalizeConnectionRiskAlert } from '../ui/domain/journeyAlerts.js';

function isWithinTravelWindow(dateStr, nowMs) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return true;
  const target = new Date(`${dateStr}T12:00:00Z`).getTime();
  return Math.abs(target - nowMs) <= 2 * 86400000;
}

function resolveAndroidChannel(alert) {
  if (
    alert?.level === 'MISSED' ||
    alert?.level === 'HIGH RISK' ||
    alert?.kind === 'delay-surge' ||
    alert?.kind === 'delay-threshold' ||
    alert?.kind === 'leg-cancelled' ||
    alert?.kind === 'leg-rescheduled' ||
    alert?.kind === 'arriving-soon'
  ) {
    return { channelId: 'railrelay_risk_critical', priority: 'high' };
  }
  return { channelId: 'railrelay_risk_updates', priority: 'normal' };
}

function resolveDeepLink(alert) {
  if (alert?.targetTab === 'spot' && alert?.train) {
    return `railrelay://spot?train=${encodeURIComponent(alert.train)}`;
  }
  if (alert?.action === 'fog-reroute' || isFogRerouteAlertKind(alert?.kind)) {
    return 'railrelay://journey?fog=1';
  }
  return 'railrelay://journey';
}

/**
 * Execute one scheduled monitoring pass across all active journeys:
 * 1. Load active journeys from DynamoDB (or local store).
 * 2. Fetch live NTES train status for supported train identifiers.
 * 3. Recalculate delay & connection risk and store status snapshots.
 * 4. Persist risk-change alerts to DynamoDB and dispatch SNS + FCM notifications with deduplication.
 */
export async function runMonitorCycle({
  store = createStore(),
  notifier = createNotifier(),
  fcm = createFcmClient(),
  fetchStatus = null,
  fetchWeather = null,
  now = Date.now(),
  forceAll = false,
} = {}) {
  const rail = fetchStatus ? null : createNtesClient();
  const getLiveStatus = fetchStatus || (params => rail.fetchTrainLiveStatus(params));

  const activeJourneys = await store.listActiveJourneys();
  const summary = {
    checkedAt: new Date(now).toISOString(),
    storeMode: store.mode,
    fcmConfigured: Boolean(fcm?.configured),
    activeCount: activeJourneys.length,
    checkedJourneys: 0,
    updatedLegs: 0,
    alertsEmitted: 0,
    notificationsSent: 0,
    fcmSent: 0,
    fcmCleaned: 0,
    results: [],
  };

  for (const savedJourney of activeJourneys) {
    const journey = repairItinerary(savedJourney);
    if (!forceAll && !isWithinTravelWindow(journey.date, now)) continue;
    const legs = Array.isArray(journey.legs) ? journey.legs : [];
    const trackedLegs = legs.filter(l => isValidTrainIdentifier(l.train));
    if (trackedLegs.length === 0) continue;

    summary.checkedJourneys += 1;
    const legStatuses = [];
    const updates = new Map();

    for (const leg of trackedLegs) {
      try {
        const status = await getLiveStatus({
          train: leg.train,
          ...(leg.boardingDate ? { boardingDate: leg.boardingDate } : {}),
          fromCode: leg.stationFromCode || leg.fromCode || '',
          toCode: leg.stationToCode || leg.toCode || '',
        });
        legStatuses.push({ legId: leg.id, train: leg.train, ...status });
        if (status?.available && status?.source === 'ntes') {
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
      now,
    });

    let weatherData = null;
    if (typeof fetchWeather === 'function') {
      try {
        weatherData = await fetchWeather(updatedJourney, legStatuses);
      } catch {}
    }

    const journeyAlertResult = evaluateJourneyAlerts({
      journey: updatedJourney,
      legStatuses,
      previousState: journey.lastAlertState || null,
      weather: weatherData,
      existingAlerts,
      prefs: journey.notifyPrefs || DEFAULT_NOTIFY_PREFS,
      now,
    });

    const combinedAlerts = [
      ...evalResult.alerts.map(a => {
        const normalized = normalizeConnectionRiskAlert(a);
        const isFog = isFogRerouteAlertKind(normalized.kind);
        return {
          ...normalized,
          action: isFog ? 'fog-reroute' : 'open-journey',
          targetTab: 'journey',
        };
      }),
      ...journeyAlertResult.alerts,
    ];

    await store.saveTrainStatus(journey.id, {
      legs: legStatuses,
      worstRisk: riskSummary.worst,
      updatedAt: new Date(now).toISOString(),
    });

    await store.saveJourney({
      ...updatedJourney,
      lastBaseline: evalResult.nextBaseline,
      lastAlertState: journeyAlertResult.nextAlertState,
      lastRisk: riskSummary.worst,
    });

    const cooldownSeconds = Math.max(60, Number(updatedJourney.notifyPrefs?.cooldownMinutes ?? 10) * 60);
    const devices = fcm?.configured && store.listJourneyDevices
      ? await store.listJourneyDevices(journey.id)
      : [];

    for (const alert of combinedAlerts) {
      if (store.claimAlertDedupe) {
        const claimed = await store.claimAlertDedupe(journey.id, alert.dedupeKey || alert.id, cooldownSeconds, now);
        if (!claimed) continue;
      }

      summary.alertsEmitted += 1;
      const notifyResult = await notifier.sendNotification({
        subject: `RailRelay: ${alert.title}`,
        message: `${alert.title} — ${alert.body}`,
        phoneNumber: updatedJourney.passengerPhone || '',
      });
      if (notifyResult.sent) summary.notificationsSent += 1;

      let fcmSent = 0;
      let fcmFailed = 0;
      let fcmCleaned = 0;

      if (fcm?.configured && devices.length > 0) {
        const { channelId, priority } = resolveAndroidChannel(alert);
        const dispatchResults = await Promise.all(
          devices.map(async device => {
            const res = await fcm.sendToToken({
              token: device.fcmToken,
              title: `RailRelay: ${alert.title}`,
              body: alert.body,
              channelId,
              priority,
              data: {
                journeyId: journey.id,
                alertId: alert.id,
                dedupeKey: alert.dedupeKey || '',
                level: alert.level,
                kind: alert.kind,
                action: alert.action || 'open-journey',
                targetTab: alert.targetTab || 'journey',
                train: alert.train || '',
                legIndex: alert.legIndex != null ? String(alert.legIndex) : '0',
                createdAt: alert.createdAt || new Date(now).toISOString(),
                deepLink: resolveDeepLink(alert),
              },
            });
            return { device, res };
          })
        );

        for (const { device, res } of dispatchResults) {
          if (res.ok) {
            fcmSent += 1;
            summary.fcmSent += 1;
          } else {
            fcmFailed += 1;
            if (res.permanentInvalidToken) {
              const invalidated = await store.invalidateDeviceToken?.(
                device.deviceId,
                res.errorCode || 'UNREGISTERED',
                { clearToken: true, expectedToken: device.fcmToken }
              );
              if (invalidated) {
                fcmCleaned += 1;
                summary.fcmCleaned += 1;
                await store.unbindJourneyDevice?.(journey.id, device.deviceId);
              }
            } else {
              await store.invalidateDeviceToken?.(
                device.deviceId,
                res.errorCode || 'TRANSIENT_ERROR',
                { clearToken: false, expectedToken: device.fcmToken }
              );
            }
          }
        }
      }

      await store.saveAlert(journey.id, {
        ...alert,
        snsSent: notifyResult.sent,
        snsChannels: notifyResult.channels,
        snsMessageIds: notifyResult.messageIds,
        fcmSent,
        fcmFailed,
        fcmCleaned,
      });
    }

    summary.results.push({
      journeyId: journey.id,
      risk: riskSummary.worst.level,
      legChanges,
      alertsEmitted: combinedAlerts.length,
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
    body: result,
  };
}
