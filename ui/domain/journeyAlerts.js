/**
 * Pure journey notification evaluator shared by the AWS EventBridge monitor Lambda
 * and client-side notification helpers.
 *
 * Emits deduplicated alerts for:
 *  1. Delay >= 20 min (prompts Fog Mode reroute check)
 *  2. Delay surge (+15 min jump above previous baseline)
 *  3. Destination approach: 1 station before destination & <= 10 min before arrival
 *  4. Connecting/leg train cancelled or rescheduled, plus "connection saved" relief
 *  5. Platform assigned or changed
 *  6. Leg handoff (previous leg arrived -> next leg details)
 *  7. Pre-departure boarding reminder (30-60 min before departure)
 *  8. Severe fog / low visibility advisory
 *
 * Intentionally excludes stale/missing live report warnings.
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const FOG_REROUTE_KINDS = new Set([
  'delay-threshold',
  'delay-surge',
  'leg-cancelled',
  'leg-rescheduled',
  'fog-advisory',
  'high-risk',
  'missed',
]);

export const DELAY_THRESHOLD_MINUTES = 20;
export const DELAY_SURGE_JUMP_MINUTES = 15;
export const ARRIVING_SOON_MAX_MINUTES = 10;
export const BOARDING_REMINDER_MIN_MINUTES = 30;
export const BOARDING_REMINDER_MAX_MINUTES = 60;
export const LOW_VISIBILITY_KM_THRESHOLD = 1.0;

export function isFogRerouteAlertKind(kind) {
  return FOG_REROUTE_KINDS.has(String(kind || '').trim());
}

function normCode(value) {
  return String(value || '').trim().toUpperCase();
}

function parseClockMinutes(value) {
  const m = String(value || '').match(/\b(\d{1,2}):(\d{2})\b/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/**
 * Convert an IST calendar date (YYYY-MM-DD) and HH:MM clock into epoch ms.
 */
function istDateTimeToMs(dateStr, hhmm, delayMinutes = 0) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return null;
  const mins = parseClockMinutes(hhmm);
  if (mins === null) return null;
  const [y, mo, d] = String(dateStr).split('-').map(Number);
  const utcMidnight = Date.UTC(y, mo - 1, d);
  return utcMidnight - IST_OFFSET_MS + (mins + Number(delayMinutes || 0)) * 60000;
}

function findStopIndexByCode(route, code) {
  const target = normCode(code);
  if (!target || !Array.isArray(route)) return -1;
  return route.findIndex(stop => normCode(stop?.stationCode || stop?.code || stop?.station_code) === target);
}

function isOneStationBeforeDestination(leg, status) {
  const destCode = normCode(leg?.stationToCode || leg?.toCode || status?.toStop?.stationCode);
  if (!destCode) return false;

  const nextCode = normCode(status?.nextStoppage?.stationCode || status?.nextHalt?.stationCode);
  if (nextCode && nextCode === destCode) return true;

  const route = Array.isArray(status?.route) ? status.route : [];
  if (!route.length) return false;

  const destIdx = findStopIndexByCode(route, destCode);
  if (destIdx <= 0) return false;

  const currentCode = normCode(status?.currentLocation?.stationCode || status?.lastReportedStation?.stationCode);
  const currentIdx = currentCode ? findStopIndexByCode(route, currentCode) : -1;
  if (currentIdx >= 0 && currentIdx === destIdx - 1) return true;

  return false;
}

function minutesUntilDestination(leg, status, nowMs) {
  const etaRaw =
    status?.toStop?.expectedArrival ||
    status?.toStop?.actualArrival ||
    status?.toStop?.scheduledArrival ||
    leg?.arrival ||
    '';
  const arrDate = leg?.arrivalDate || leg?.routeArrivalDate || leg?.boardingDate || '';
  const extraDelay = status?.toStop?.expectedArrival ? 0 : Number(status?.delayMinutes ?? leg?.delay ?? 0);
  const etaMs = istDateTimeToMs(arrDate, etaRaw, extraDelay);
  if (etaMs === null) return null;
  return Math.round((etaMs - nowMs) / 60000);
}

function minutesUntilDeparture(leg, status, nowMs) {
  const depDate = leg?.boardingDate || leg?.departureDate || '';
  const expectedDep = status?.fromStop?.expectedDeparture || '';
  const depRaw = expectedDep || leg?.departure || '';
  const extraDelay = expectedDep ? 0 : Number(status?.delayMinutes ?? leg?.delay ?? 0);
  const depMs = istDateTimeToMs(depDate, depRaw, extraDelay);
  if (depMs === null) return null;
  return Math.round((depMs - nowMs) / 60000);
}

function detectCancellationOrReschedule(status) {
  const text = `${status?.status || ''} ${status?.message || ''} ${status?.trainStatus || ''}`;
  const cancelled = Boolean(status?.cancelled || status?.isCancelled || /\bcancell?ed\b/i.test(text));
  const rescheduled = Boolean(!cancelled && (status?.rescheduled || status?.isRescheduled || /\breschedul(?:ed|ing)\b/i.test(text)));
  return { cancelled, rescheduled };
}

function detectArrivedAtLegDestination(leg, status) {
  if (!status || !status.available) return false;
  if (status.arrivedDestination === true) return true;
  if (status.toStop?.hasArrived || status.toStop?.hasDeparted) return true;
  const destCode = normCode(leg?.stationToCode || leg?.toCode);
  const currentCode = normCode(status?.currentLocation?.stationCode);
  if (destCode && currentCode && destCode === currentCode && /arrived|terminated|completed/i.test(String(status?.status || ''))) {
    return true;
  }
  return false;
}

function formatPlatform(pf) {
  const cleaned = String(pf || '').trim();
  if (!cleaned) return '';
  return /^pf\b|^platform\b/i.test(cleaned) ? cleaned : `PF ${cleaned}`;
}

export function snapshotJourneyAlertState(journey, statusByLegId = new Map()) {
  const legs = Array.isArray(journey?.legs) ? journey.legs : [];
  const legStates = {};
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const key = String(leg?.id ?? i);
    const status = statusByLegId.get(leg.id) || statusByLegId.get(key) || null;
    const delay = Number((status?.isLive || status?.toStop?.delayArrival != null) ? (status.delayMinutes ?? leg.delay ?? 0) : (leg.delay ?? 0));
    const platform = String(status?.platform || leg.platform || '').trim();
    const arrived = detectArrivedAtLegDestination(leg, status);
    const { cancelled, rescheduled } = detectCancellationOrReschedule(status);
    legStates[key] = {
      train: String(leg.train || '').trim(),
      delay: Number.isFinite(delay) ? Math.max(0, Math.round(delay)) : 0,
      platform,
      arrived,
      cancelled,
      rescheduled,
    };
  }
  return { legStates };
}

/**
 * Evaluate rich journey alerts beyond basic connection risk transitions.
 *
 * @param {object} params
 * @param {object} params.journey - Repaired journey object with `legs`.
 * @param {Array<object>} [params.legStatuses] - Live NTES statuses (matched by `legId` or `train`).
 * @param {object|null} [params.previousState] - Previous `nextAlertState` saved on the journey.
 * @param {object|null} [params.weather] - Optional weather summary `{ isFog, visibility, summary, advisory }`.
 * @param {Array<object>} [params.existingAlerts] - Recent alerts for cooldown deduplication.
 * @param {object} [params.prefs] - Notification preferences.
 * @param {number} [params.now] - Current epoch ms.
 * @returns {{ nextAlertState: object, alerts: Array<object> }}
 */
export function evaluateJourneyAlerts({
  journey,
  legStatuses = [],
  previousState = null,
  weather = null,
  existingAlerts = [],
  prefs = {},
  now = Date.now(),
} = {}) {
  const legs = Array.isArray(journey?.legs) ? journey.legs : [];
  const statusByLegId = new Map();
  for (const s of Array.isArray(legStatuses) ? legStatuses : []) {
    if (!s) continue;
    if (s.legId != null) statusByLegId.set(s.legId, s);
    if (s.legId != null) statusByLegId.set(String(s.legId), s);
  }

  const nextAlertState = snapshotJourneyAlertState(journey, statusByLegId);
  if (prefs?.enabled === false) {
    return { nextAlertState, alerts: [] };
  }

  const journeyId = String(journey?.id || 'active');
  const cooldownMs = Math.max(1, Number(prefs?.cooldownMinutes ?? 10)) * 60000;
  const prevLegs = previousState?.legStates || {};
  const emitted = [];

  const pushAlert = ({
    dedupeKey,
    kind,
    level,
    title,
    body,
    train = '',
    station = '',
    legIndex = 0,
    action = isFogRerouteAlertKind(kind) ? 'fog-reroute' : 'open-journey',
    targetTab = '',
    customCooldownMs = cooldownMs,
  }) => {
    const recentlySent = (Array.isArray(existingAlerts) ? existingAlerts : []).some(
      a => a?.dedupeKey === dedupeKey && now - new Date(a.createdAt).getTime() < customCooldownMs
    );
    if (recentlySent) return;
    const resolvedTab = targetTab || (kind === 'approaching-station' || kind === 'arriving-soon' ? 'spot' : 'journey');
    emitted.push({
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      dedupeKey,
      journeyId,
      kind,
      level,
      title,
      body,
      train: String(train || '').trim(),
      station: String(station || '').trim(),
      legIndex,
      action,
      targetTab: resolvedTab,
      read: false,
      createdAt: new Date(now).toISOString(),
    });
  };

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const key = String(leg?.id ?? i);
    const status = statusByLegId.get(leg.id) || statusByLegId.get(key) || null;
    const curr = nextAlertState.legStates[key];
    const prev = prevLegs[key] || null;
    const trainLabel = curr.train || `Train ${i + 1}`;
    const fromName = leg.from || leg.fromCode || 'origin';
    const toName = leg.to || leg.toCode || 'destination';

    // 1. Delay >= 20 min (asks user to check Fog Mode reroute)
    if (curr.delay >= DELAY_THRESHOLD_MINUTES && (!prev || prev.delay < DELAY_THRESHOLD_MINUTES)) {
      pushAlert({
        dedupeKey: `${journeyId}::leg:${key}::delay-threshold::${Math.floor(curr.delay / 10)}`,
        kind: 'delay-threshold',
        level: 'HIGH RISK',
        title: `${trainLabel} is ${curr.delay} min late`,
        body: `Your train to ${toName} is running +${curr.delay}m behind schedule. Tap to check Fog Mode reroute options.`,
        train: trainLabel,
        station: toName,
        legIndex: i,
        action: 'fog-reroute',
        customCooldownMs: Math.max(cooldownMs, 30 * 60000),
      });
    }

    // 2. Delay surge (+15 min jump over previous baseline) for any leg
    if (prev && curr.delay - prev.delay >= DELAY_SURGE_JUMP_MINUTES && curr.delay >= DELAY_THRESHOLD_MINUTES) {
      pushAlert({
        dedupeKey: `${journeyId}::leg:${key}::delay-surge::${Math.floor(curr.delay / 15)}`,
        kind: 'delay-surge',
        level: 'HIGH RISK',
        title: `Delay jumped on ${trainLabel}`,
        body: `Delay rose from +${prev.delay}m to +${curr.delay}m. Tap to refresh Fog Mode backups.`,
        train: trainLabel,
        station: toName,
        legIndex: i,
        action: 'fog-reroute',
      });
    }

    // 3. Cancelled / Rescheduled
    if (curr.cancelled && (!prev || !prev.cancelled)) {
      pushAlert({
        dedupeKey: `${journeyId}::leg:${key}::leg-cancelled`,
        kind: 'leg-cancelled',
        level: 'MISSED',
        title: `${trainLabel} is cancelled`,
        body: `Train ${trainLabel} (${fromName} → ${toName}) is reported cancelled. Tap to find a reroute in Fog Mode.`,
        train: trainLabel,
        station: fromName,
        legIndex: i,
        action: 'fog-reroute',
        customCooldownMs: 6 * 3600000,
      });
    } else if (curr.rescheduled && (!prev || !prev.rescheduled)) {
      pushAlert({
        dedupeKey: `${journeyId}::leg:${key}::leg-rescheduled`,
        kind: 'leg-rescheduled',
        level: 'HIGH RISK',
        title: `${trainLabel} is rescheduled`,
        body: `Train ${trainLabel} (${fromName} → ${toName}) has been rescheduled. Tap to review your connection in Fog Mode.`,
        train: trainLabel,
        station: fromName,
        legIndex: i,
        action: 'fog-reroute',
        customCooldownMs: 3 * 3600000,
      });
    }

    // 4. Platform assigned or changed
    if (prev && curr.platform && curr.platform !== prev.platform) {
      const changed = Boolean(prev.platform);
      pushAlert({
        dedupeKey: `${journeyId}::leg:${key}::platform-change::${curr.platform}`,
        kind: 'platform-change',
        level: 'MODERATE',
        title: changed
          ? `Platform changed for ${trainLabel}`
          : `Platform assigned for ${trainLabel}`,
        body: changed
          ? `${trainLabel} moved from ${formatPlatform(prev.platform)} to ${formatPlatform(curr.platform)}.`
          : `${trainLabel} is expected on ${formatPlatform(curr.platform)}.`,
        train: trainLabel,
        station: fromName,
        legIndex: i,
        action: 'open-journey',
        customCooldownMs: 30 * 60000,
      });
    }

    // 5. Destination approach: 1 station before destination
    if (status?.available && !curr.arrived && isOneStationBeforeDestination(leg, status)) {
      pushAlert({
        dedupeKey: `${journeyId}::leg:${key}::approaching-station`,
        kind: 'approaching-station',
        level: 'LOW',
        title: `1 station away from ${toName}`,
        body: `${trainLabel} is approaching ${toName}. Prepare to alight${legs[i + 1] ? ` for ${legs[i + 1].train || 'your next train'}` : ''}.`,
        train: trainLabel,
        station: toName,
        legIndex: i,
        action: 'open-spot',
        targetTab: 'spot',
        customCooldownMs: 3 * 3600000,
      });
    }

    // 6. Destination approach: <= 10 min before arrival
    if (status?.available && !curr.arrived) {
      const minsToArr = minutesUntilDestination(leg, status, now);
      if (minsToArr !== null && minsToArr > 0 && minsToArr <= ARRIVING_SOON_MAX_MINUTES) {
        pushAlert({
          dedupeKey: `${journeyId}::leg:${key}::arriving-soon`,
          kind: 'arriving-soon',
          level: 'MODERATE',
          title: `Arriving at ${toName} in ~${minsToArr} min`,
          body: `${trainLabel} reaches ${toName} in about ${minsToArr} minute${minsToArr === 1 ? '' : 's'}${curr.platform ? ` (${formatPlatform(curr.platform)})` : ''}.`,
          train: trainLabel,
          station: toName,
          legIndex: i,
          action: 'open-spot',
          targetTab: 'spot',
          customCooldownMs: 3 * 3600000,
        });
      }
    }

    // 7. Leg handoff (previous leg arrived -> highlight next leg)
    const nextLeg = legs[i + 1];
    if (nextLeg && curr.arrived && (!prev || !prev.arrived)) {
      const nextKey = String(nextLeg?.id ?? (i + 1));
      const nextState = nextAlertState.legStates[nextKey];
      const nextTrain = nextLeg.train || `Train ${i + 2}`;
      const nextDep = nextLeg.departure || '--:--';
      const delayText = nextState?.delay > 0 ? ` · +${nextState.delay}m late` : ' · on time';
      const pfText = nextState?.platform ? ` · ${formatPlatform(nextState.platform)}` : '';
      pushAlert({
        dedupeKey: `${journeyId}::leg:${key}::leg-handoff::${nextKey}`,
        kind: 'leg-handoff',
        level: 'LOW',
        title: `Arrived at ${toName} — next train ${nextTrain}`,
        body: `Board ${nextTrain} departing at ${nextDep}${delayText}${pfText}.`,
        train: nextTrain,
        station: toName,
        legIndex: i + 1,
        action: 'open-journey',
        customCooldownMs: 6 * 3600000,
      });
    }

    // 8. Pre-departure boarding reminder (30-60 min before departure)
    if (!curr.cancelled && !curr.arrived) {
      const minsToDep = minutesUntilDeparture(leg, status, now);
      if (
        minsToDep !== null &&
        minsToDep >= BOARDING_REMINDER_MIN_MINUTES &&
        minsToDep <= BOARDING_REMINDER_MAX_MINUTES
      ) {
        const delayPart = curr.delay > 0 ? ` (+${curr.delay}m delay)` : ' (on time)';
        const pfPart = curr.platform ? ` · ${formatPlatform(curr.platform)}` : '';
        pushAlert({
          dedupeKey: `${journeyId}::leg:${key}::boarding-reminder`,
          kind: 'boarding-reminder',
          level: 'LOW',
          title: `Boarding soon: ${trainLabel} in ${minsToDep} min`,
          body: `Departs ${fromName} in ~${minsToDep} min${delayPart}${pfPart}.`,
          train: trainLabel,
          station: fromName,
          legIndex: i,
          action: 'open-journey',
          customCooldownMs: 4 * 3600000,
        });
      }
    }
  }

  // 9. Severe fog / low visibility advisory
  const visKm = weather?.visibility == null ? null : Number(weather.visibility);
  const hasFog = Boolean(weather?.isFog || (Number.isFinite(visKm) && visKm <= LOW_VISIBILITY_KM_THRESHOLD));
  if (hasFog && legs.length > 0) {
    const fogStation = weather?.stationName || legs[0]?.to || journey?.destination || 'your route';
    const visText = Number.isFinite(visKm) ? ` (visibility ~${visKm} km)` : '';
    pushAlert({
      dedupeKey: `${journeyId}::fog-advisory::${fogStation}`,
      kind: 'fog-advisory',
      level: 'MODERATE',
      title: `Fog advisory near ${fogStation}`,
      body: `${weather?.advisory || weather?.summary || 'Low visibility reported along your route'}${visText}. Tap Fog Mode to keep backups ready.`,
      train: legs[0]?.train || '',
      station: fogStation,
      legIndex: 0,
      action: 'fog-reroute',
      customCooldownMs: 3 * 3600000,
    });
  }

  return { nextAlertState, alerts: emitted };
}

/**
 * Convert a "recovered" connection alert into a clearer "connection-saved" message
 * when the connecting leg itself delayed enough to rescue the transfer.
 */
export function normalizeConnectionRiskAlert(alert) {
  if (!alert) return alert;
  if (alert.kind === 'recovered' && (alert.previousLevel === 'MISSED' || alert.previousLevel === 'HIGH RISK')) {
    return {
      ...alert,
      kind: 'connection-saved',
      title: alert.title?.replace(/^Connection improved/i, 'Connection saved') || 'Connection saved',
    };
  }
  return alert;
}
