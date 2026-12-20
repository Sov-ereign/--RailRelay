export const DEFAULT_FOG_DELAY_THRESHOLD_MIN = 10;
export const DEFAULT_FOG_BUFFER_MIN = 5;
export const DEFAULT_MIN_SAVINGS_MIN = 15;

/**
 * Compute conservative expected delay (no fake full recovery from timetable slack):
 * If a train is currently `overallDelay` min late overall, never assume it recovers
 * more than 50% of that delay ahead of arrival (e.g. 60 min late -> at least 30 min late).
 */
export function estimateRealisticDelay({ overallDelayMinutes = 0, stopDelayMinutes = null } = {}) {
  const overall = Number.isFinite(Number(overallDelayMinutes)) ? Math.max(0, Number(overallDelayMinutes)) : 0;
  const stopDelay = stopDelayMinutes !== null && stopDelayMinutes !== undefined && Number.isFinite(Number(stopDelayMinutes))
    ? Math.max(0, Number(stopDelayMinutes))
    : null;
  if (overall <= 0) return stopDelay ?? 0;
  const floorDelay = Math.ceil(overall * 0.5);
  if (stopDelay === null) return overall;
  return Math.max(stopDelay, floorDelay);
}

/**
 * Tag high-priority / fast Indian Railways services (track priority helps in fog).
 */
export function classifyTrainTags({ trainName = '', trainType = '', durationMinutes = null, currentSegmentDuration = null } = {}) {
  const name = String(trainName || '').toLowerCase();
  const type = String(trainType || '').toUpperCase();
  const tags = [];
  let priorityScore = 0;

  if (type === 'RAJ' || /rajdhani/i.test(name)) {
    tags.push({ id: 'rajdhani', label: 'RAJDHANI', tone: 'premium' });
    priorityScore = 4;
  } else if (type === 'VBD' || /vande\s*bharat/i.test(name)) {
    tags.push({ id: 'vande-bharat', label: 'VANDE BHARAT', tone: 'premium' });
    priorityScore = 4;
  } else if (/shatabdi|tejas/i.test(name) || type === 'SHT') {
    tags.push({ id: 'shatabdi', label: 'SHATABDI', tone: 'premium' });
    priorityScore = 3;
  } else if (/duronto/i.test(name) || type === 'DUR') {
    tags.push({ id: 'duronto', label: 'DURONTO', tone: 'premium' });
    priorityScore = 3;
  } else if (type === 'SUF' || /\bsf\b|superfast/i.test(name)) {
    tags.push({ id: 'superfast', label: 'SUPERFAST', tone: 'fast' });
    priorityScore = 2;
  }

  if (durationMinutes !== null && currentSegmentDuration !== null && durationMinutes <= currentSegmentDuration * 0.88) {
    tags.push({ id: 'fast', label: 'FAST', tone: 'fast' });
    priorityScore += 1;
  }

  return { tags, priorityScore };
}

const parseClockMinutes = value => {
  const m = String(value || '').match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
};

const formatClock = totalMins => {
  if (!Number.isFinite(totalMins)) return null;
  const norm = ((Math.round(totalMins) % 1440) + 1440) % 1440;
  return `${String(Math.floor(norm / 60)).padStart(2, '0')}:${String(norm % 60).padStart(2, '0')}`;
};

const normalizeCode = value => String(value || '').trim().toUpperCase();

const MONTH_INDEX = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Parse NTES full timestamp string like "06:10 21-Dec" or "22:00 19-Dec" into epoch minutes.
 * Returns null if the date part is missing.
 */
function parseNtesFullMinutes(raw, fallbackYear = new Date().getUTCFullYear()) {
  const m = String(raw || '').match(/(\d{1,2}):(\d{2})\s+(\d{1,2})-([A-Za-z]{3})/);
  if (!m) return null;
  const hour = Number(m[1]);
  const min = Number(m[2]);
  const day = Number(m[3]);
  const monthIdx = MONTH_INDEX[m[4].toLowerCase()];
  if (monthIdx === undefined || !Number.isFinite(hour) || !Number.isFinite(min) || !Number.isFinite(day)) return null;
  return Math.floor(Date.UTC(fallbackYear, monthIdx, day, hour, min) / 60000);
}

function parseDurationMinutes(travelTime, depMins, arrMins) {
  const hm = String(travelTime || '').match(/(\d{1,3}):(\d{2})/);
  if (hm) return Number(hm[1]) * 60 + Number(hm[2]);
  if (depMins !== null && arrMins !== null) {
    const diff = arrMins - depMins;
    return diff >= 0 ? diff : diff + 1440;
  }
  return null;
}

function buildAbsoluteRouteTimes(route = []) {
  const absMap = new Map();
  let lastAbs = null;
  let lastDayOffset = 0;
  let allSameDay = false;
  const rawDays = route
    .map(stop => Number(stop?.day))
    .filter(d => Number.isFinite(d) && d >= 1);
  // Only trust stop.day when the route actually supplies distinct or single-day values (NTES live omits Day).
  const trustStopDay = rawDays.length === route.length && rawDays.length > 0;
  if (trustStopDay && new Set(rawDays).size === 1) {
    allSameDay = true;
  }

  for (let idx = 0; idx < route.length; idx += 1) {
    const stop = route[idx];
    const code = normalizeCode(stop?.stationCode || stop?.station?.code);
    if (!code) continue;
    const arrClock = parseClockMinutes(stop?.scheduledArrival || stop?.arrival);
    const depClock = parseClockMinutes(stop?.scheduledDeparture || stop?.departure);
    const dayNum = Number(stop?.day);
    const hasValidDay = trustStopDay && !allSameDay && Number.isFinite(dayNum) && dayNum >= 1;

    const toAbs = clock => {
      if (clock === null) return null;
      if (hasValidDay) return (dayNum - 1) * 1440 + clock;
      let candidate = lastDayOffset * 1440 + clock;
      while (lastAbs !== null && candidate < lastAbs) {
        lastDayOffset += 1;
        candidate = lastDayOffset * 1440 + clock;
      }
      return candidate;
    };

    const arrAbs = toAbs(arrClock);
    if (arrAbs !== null) lastAbs = arrAbs;
    const depAbs = toAbs(depClock);
    if (depAbs !== null) lastAbs = depAbs;
    if (hasValidDay) lastDayOffset = dayNum - 1;

    absMap.set(code, {
      idx,
      code,
      name: String(stop?.stationName || stop?.station?.name || code),
      arrAbs: arrAbs ?? depAbs,
      depAbs: depAbs ?? arrAbs,
      arrClock,
      depClock,
      delayArrival: stop?.delayArrival ?? null,
      delayDeparture: stop?.delayDeparture ?? null,
      day: hasValidDay ? dayNum : lastDayOffset + 1,
    });
  }
  return absMap;
}

function isCancelledException(excData) {
  if (!excData || typeof excData !== 'object') return false;
  const list = Array.isArray(excData.Exceptions) ? excData.Exceptions : [];
  return list.some(item => /cancel/i.test(String(item?.ExceptionType || item?.status || '')));
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Return true if a train's NTES DaysOfRun string includes the given IST weekday (0=Sun..6=Sat). */
export function runsOnWeekday(daysOfRun, weekdayIndex) {
  if (!daysOfRun) return true;
  const text = String(daysOfRun).trim().toLowerCase();
  if (!text || /daily|all\s*days|except/.test(text) && !/except/.test(text)) return true;
  const dayToken = WEEKDAYS[weekdayIndex];
  if (!dayToken) return true;
  if (text.includes('except')) {
    return !text.includes(dayToken);
  }
  return text.includes(dayToken);
}

/** Current IST weekday (0=Sun..6=Sat). */
function getIstWeekday(dayOffset = 0) {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000 + dayOffset * 86400000);
  return ist.getUTCDay();
}

/**
 * Locate the index of the first UPCOMING stopping station on `route`
 * (never falling back to origin index 0 when the train is mid-route at a non-stopping station).
 */
export function resolveUpcomingStartIndex({
  route = [],
  currentStation = '',
  nextHaltCode = '',
} = {}) {
  const cur = normalizeCode(currentStation);
  const next = normalizeCode(nextHaltCode);

  const matchStopOrIntermediate = targetCode => {
    if (!targetCode) return -1;
    const direct = route.findIndex(s => normalizeCode(s?.stationCode || s?.station?.code) === targetCode);
    if (direct >= 0) return direct;
    // Non-stopping station inside WTTSTNS (intermediateStations) -> next halt is idx + 1
    const parentIdx = route.findIndex(
      s => Array.isArray(s?.intermediateStations) && s.intermediateStations.some(w => normalizeCode(w?.code) === targetCode)
    );
    if (parentIdx >= 0) return Math.min(parentIdx + 1, route.length - 1);
    return -1;
  };

  let idx = matchStopOrIntermediate(cur);
  if (idx >= 0) return idx;

  idx = matchStopOrIntermediate(next);
  if (idx >= 0) return idx;

  // Fallback: last stop already arrived/departed in live route
  let lastPassed = -1;
  for (let i = 0; i < route.length; i += 1) {
    const st = String(route[i]?.status || '').toLowerCase();
    if (st === 'departed' || st === 'passed' || st === 'arrived') {
      lastPassed = i;
    }
  }
  if (lastPassed >= 0) return Math.min(lastPassed + 1, route.length - 1);

  return 0;
}

/**
 * Return ALL stations on the current train's route from the current/next upcoming stop
 * up to (but excluding) `destination`.
 */
export function selectCandidateStations({
  route = [],
  currentStation = '',
  nextHaltCode = '',
  destination = '',
  maxStationsToCheck = 12,
} = {}) {
  const dest = normalizeCode(destination);
  const destIdx = route.findIndex(s => normalizeCode(s?.stationCode || s?.station?.code) === dest);
  const endIdx = destIdx >= 0 ? destIdx : route.length;
  const startIdx = resolveUpcomingStartIndex({ route, currentStation, nextHaltCode });

  const out = [];
  const seen = new Set();
  for (let i = startIdx; i < endIdx && out.length < maxStationsToCheck; i += 1) {
    const s = route[i];
    const code = normalizeCode(s?.stationCode || s?.station?.code);
    if (!code || code === dest || seen.has(code)) continue;
    seen.add(code);
    out.push({ code, name: String(s?.stationName || s?.station?.name || code) });
  }
  return out;
}

/**
 * Fog Mode dynamic en-route rerouting:
 * 1. Scans ALL upcoming stations from `currentStation` up to `destination` for trains
 *    that reach `destination` strictly earlier than the current train's realistic ETA.
 * 2. Finds all common stations (standing in or yet to arrive) between the current train
 *    and each faster backup train.
 * 3. Verifies the passenger can catch the backup at the common station with at least
 *    `bufferMinutes` (default 5 min) changing time, after applying live delay & 50% recovery floor.
 */
export async function findFogReroute({
  ntesClient,
  currentTrain,
  destination,
  currentStation = '',
  delayThresholdMin = DEFAULT_FOG_DELAY_THRESHOLD_MIN,
  bufferMinutes = DEFAULT_FOG_BUFFER_MIN,
  minSavingsMinutes = DEFAULT_MIN_SAVINGS_MIN,
  maxStationsToCheck = 12,
  maxLiveChecks = 8,
  force = false,
  bypassCache = false,
} = {}) {
  if (!ntesClient || typeof ntesClient.fetchTrainLiveStatus !== 'function' || typeof ntesClient.rail !== 'function') {
    throw new TypeError('A valid NTES client is required.');
  }
  const trainNo = String(currentTrain || '').trim();
  const destCode = normalizeCode(destination);
  if (!trainNo || !destCode) {
    const err = new Error('currentTrain and destination station code are required.');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  const requestedThreshold = Number(delayThresholdMin);
  const threshold = Math.max(0, Number.isFinite(requestedThreshold) ? requestedThreshold : DEFAULT_FOG_DELAY_THRESHOLD_MIN);
  const hasExplicitBuffer =
    bufferMinutes !== null &&
    bufferMinutes !== undefined &&
    !(typeof bufferMinutes === 'string' && bufferMinutes.trim() === '') &&
    typeof bufferMinutes !== 'boolean';
  const requestedBuffer = hasExplicitBuffer ? Number(bufferMinutes) : NaN;
  const buffer = Math.max(0, Number.isFinite(requestedBuffer) ? requestedBuffer : DEFAULT_FOG_BUFFER_MIN);
  const minSavings = Math.max(1, Number(minSavingsMinutes) || DEFAULT_MIN_SAVINGS_MIN);

  // 1. Fetch live status (with live route including WTTSTNS + stop statuses) + schedule fallback
  const [liveResp, schedResp] = await Promise.all([
    ntesClient.rail(`/trains/${encodeURIComponent(trainNo)}/live`, { bypassCache }).catch(() => null),
    ntesClient.rail(`/trains/${encodeURIComponent(trainNo)}`, { cacheMsOverride: 10 * 60 * 1000 }).catch(() => null),
  ]);
  const liveFromRail = liveResp?.data && (liveResp.data.trainNumber || Array.isArray(liveResp.data.route)) ? liveResp.data : null;
  const live = liveFromRail || await ntesClient.fetchTrainLiveStatus({ train: trainNo, toCode: destCode, bypassCache });
  const liveRoute = Array.isArray(live?.route) && live.route.length > 0 ? live.route : [];
  const schedRoute = Array.isArray(schedResp?.data?.route) ? schedResp.data.route : [];
  const route = liveRoute.length > 0 ? liveRoute : schedRoute;

  const overallDelay = Number.isFinite(Number(live?.overallDelayMinutes ?? live?.delayMinutes))
    ? Math.max(0, Number(live?.overallDelayMinutes ?? live?.delayMinutes))
    : 0;
  const routeAbs = buildAbsoluteRouteTimes(route);
  const destInfo = routeAbs.get(destCode) || null;
  // Current train at destination: use live overall delay (no optimistic slack recovery hiding real delay).
  const delayMinutes = overallDelay;
  const currentDestEtaAbs = destInfo?.arrAbs != null ? destInfo.arrAbs + delayMinutes : null;
  const currentDestEtaClock = currentDestEtaAbs !== null ? formatClock(currentDestEtaAbs) : null;
  const destStopRaw = route.find(s => normalizeCode(s?.stationCode || s?.station?.code) === destCode);
  const startYearMatch = String(live?.startDate || '').match(/(\d{4})/);
  const baseYear = startYearMatch ? Number(startYearMatch[1]) : new Date().getUTCFullYear();
  const currentDestSchedEpoch = parseNtesFullMinutes(destStopRaw?.scheduledArrival || destStopRaw?.arrival, baseYear);
  const currentDestEtaEpoch = currentDestSchedEpoch !== null ? currentDestSchedEpoch + delayMinutes : null;

  const activeStation = normalizeCode(currentStation) || normalizeCode(live?.currentLocation?.stationCode);
  const nextHaltCode = normalizeCode(live?.nextHalt?.stationCode);
  const activeIdx = resolveUpcomingStartIndex({ route, currentStation: activeStation, nextHaltCode });

  const summary = {
    trainNumber: live?.trainNumber || trainNo,
    trainName: live?.trainName || '',
    delayMinutes,
    status: live?.status || 'scheduled',
    currentStation: activeStation
      ? { code: activeStation, name: live?.currentLocation?.stationName || activeStation }
      : null,
    nextHalt: live?.nextHalt || null,
    expectedDestArrival: currentDestEtaClock,
    isLive: Boolean(live?.isLive),
    stale: Boolean(live?.stale),
  };

  const triggered = Boolean(force || delayMinutes >= threshold);
  if (!triggered) {
    return {
      triggered: false,
      reason: `${summary.trainNumber} delay (${delayMinutes} min) is below the ${threshold} min Fog Mode threshold.`,
      delayThresholdMin: threshold,
      bufferMinutes: buffer,
      currentTrain: summary,
      stationsChecked: [],
      bestOption: null,
      options: [],
    };
  }

  if (!destInfo || currentDestEtaAbs === null) {
    return {
      triggered: true,
      reason: `Could not verify ${destCode} on ${summary.trainNumber}'s route, so no faster backup trains could be confirmed.`,
      delayThresholdMin: threshold,
      bufferMinutes: buffer,
      currentTrain: summary,
      stationsChecked: [],
      bestOption: null,
      options: [],
    };
  }

  // Step 1: Collect ALL upcoming common stations from current/next halt up to (excluding) destination
  const candidates = selectCandidateStations({
    route,
    currentStation: activeStation,
    nextHaltCode,
    destination: destCode,
    maxStationsToCheck,
  });

  if (candidates.length === 0) {
    return {
      triggered: true,
      reason: `No upcoming stations found before ${destCode} to change trains.`,
      delayThresholdMin: threshold,
      bufferMinutes: buffer,
      currentTrain: summary,
      stationsChecked: [],
      bestOption: null,
      options: [],
    };
  }

  // Query trains between each upcoming station and destination in small parallel batches
  const stationsChecked = [];
  const candidateByTrain = new Map();
  const BATCH = 4;

  for (let i = 0; i < candidates.length; i += BATCH) {
    const chunk = candidates.slice(i, i + BATCH);
    await Promise.all(
      chunk.map(async stn => {
        const stnAbs = routeAbs.get(stn.code);
        if (!stnAbs || stnAbs.idx < activeIdx || stnAbs.arrAbs === null || stnAbs.arrAbs >= destInfo.arrAbs) {
          return;
        }
        try {
          const btw = await ntesClient.rail(`/trains/between/${encodeURIComponent(stn.code)}/${encodeURIComponent(destCode)}`, {
            cacheMsOverride: 30 * 60 * 1000,
          });
          const trains = Array.isArray(btw?.data?.trains) ? btw.data.trains : [];
          stationsChecked.push({ code: stn.code, name: stn.name, trainsFound: trains.length });

          // Current train at changing station `i`: use default (scheduled) arrival + buffer.
          const userReadyAbs = stnAbs.arrAbs + buffer;
          const readyDayOffset = Math.floor(userReadyAbs / 1440);

          for (const t of trains) {
            const altNum = String(t?.train?.number || '').trim();
            if (!altNum || altNum === trainNo) continue;

            // Filter by actual IST weekday for the boarding day (handles weekly/bi-weekly trains)
            const depClock = parseClockMinutes(t?.from?.departure);
            const arrClock = parseClockMinutes(t?.to?.arrival);
            const durationMinutes = parseDurationMinutes(t?.travelTime, depClock, arrClock);
            if (depClock === null || durationMinutes === null) continue;

            // Earliest catchable departure at `stn` >= userReadyAbs
            let altDepAbs = readyDayOffset * 1440 + depClock;
            if (altDepAbs < userReadyAbs) altDepAbs += 1440;
            const boardingWeekday = getIstWeekday(Math.floor(altDepAbs / 1440));
            if (!runsOnWeekday(t?.daysOfRun, boardingWeekday)) continue;

            // Absolute arrival at destination (no next-day clock wrap!)
            const altArrAbs = altDepAbs + durationMinutes;
            if (currentDestEtaAbs - altArrAbs < minSavings) continue;

            const changePoint = {
              code: stn.code,
              name: t?.from?.name || stn.name,
              isCurrentStation: stn.code === activeStation,
              scheduledDeparture: t?.from?.departure || null,
              waitMinutes: altDepAbs - userReadyAbs,
              altDepAbs,
              altArrAbs,
              durationMinutes,
            };

            const existing = candidateByTrain.get(altNum);
            if (!existing) {
              candidateByTrain.set(altNum, {
                trainNumber: altNum,
                trainName: String(t?.train?.name || ''),
                trainType: String(t?.train?.type || t?.train?.category || ''),
                destinationStation: { code: destCode, name: t?.to?.name || destCode },
                scheduledArrival: t?.to?.arrival || null,
                daysOfRun: t?.daysOfRun || null,
                changePoints: [changePoint],
              });
            } else {
              existing.changePoints.push(changePoint);
            }
          }
        } catch {
          stationsChecked.push({ code: stn.code, name: stn.name, trainsFound: 0 });
        }
      })
    );
  }

  // Pick the best reachable change point per train (prefer earliest arrival, then shortest wait)
  const prelim = [...candidateByTrain.values()]
    .map(entry => {
      entry.changePoints.sort((a, b) => a.altArrAbs - b.altArrAbs || a.waitMinutes - b.waitMinutes);
      const best = entry.changePoints[0];
      const stnAbs = routeAbs.get(best.code);
      const currentSegDuration = stnAbs ? destInfo.arrAbs - stnAbs.arrAbs : null;
      const { tags, priorityScore } = classifyTrainTags({
        trainName: entry.trainName,
        trainType: entry.trainType,
        durationMinutes: best.durationMinutes,
        currentSegmentDuration: currentSegDuration > 0 ? currentSegDuration : null,
      });

      return {
        trainNumber: entry.trainNumber,
        trainName: entry.trainName,
        trainType: entry.trainType,
        tags,
        priorityScore,
        boardingStation: { code: best.code, name: best.name },
        destinationStation: entry.destinationStation,
        commonStations: [...entry.changePoints.map(p => p.code), destCode],
        reachableChangeStops: entry.changePoints.map(p => ({
          code: p.code,
          name: p.name,
          isCurrentStation: p.isCurrentStation,
          scheduledDeparture: p.scheduledDeparture,
          waitMinutes: p.waitMinutes,
        })),
        scheduledDeparture: best.scheduledDeparture,
        scheduledArrival: entry.scheduledArrival,
        expectedDeparture: best.scheduledDeparture,
        expectedArrival: entry.scheduledArrival,
        waitMinutes: best.waitMinutes,
        durationMinutes: best.durationMinutes,
        timeSavedMinutes: currentDestEtaAbs - best.altArrAbs,
        altDepAbs: best.altDepAbs,
        altArrAbs: best.altArrAbs,
        daysOfRun: entry.daysOfRun,
        delayMinutes: 0,
        liveVerified: false,
        estimated: true,
        cancelled: false,
      };
    })
    .sort((a, b) => a.altArrAbs - b.altArrAbs);

  // Step 3: Live delay & cancellation verification on top candidates
  const topSlice = prelim.slice(0, Math.max(0, Number(maxLiveChecks) || 8));
  await Promise.all(
    topSlice.map(async opt => {
      try {
        const [altLive, altExc] = await Promise.all([
          ntesClient.fetchTrainLiveStatus({ train: opt.trainNumber, fromCode: opt.boardingStation.code, toCode: destCode }).catch(() => null),
          typeof ntesClient.exceptions === 'function'
            ? ntesClient.exceptions(opt.trainNumber).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (altExc && isCancelledException(altExc.data)) {
          opt.cancelled = true;
          return;
        }
        // If NTES has no running instance today (e.g. future-only/suspended like 18633), drop it!
        if (!altLive?.available) {
          opt.notRunningToday = true;
          return;
        }
        // Strictly drop any backup train that has ALREADY DEPARTED / PASSED the boarding station!
        const fromStopStatus = String(altLive.fromStop?.status || '').toLowerCase();
        if (fromStopStatus === 'departed' || fromStopStatus === 'passed' || Boolean(altLive.fromStop?.actualDeparture)) {
          opt.alreadyDeparted = true;
          return;
        }
        const altOverall = Number.isFinite(Number(altLive.overallDelayMinutes ?? altLive.delayMinutes))
          ? Math.max(0, Number(altLive.overallDelayMinutes ?? altLive.delayMinutes))
          : 0;
        // Changing train: consider live delay at BOTH the changing station AND the dropping station.
        const altDepDelay = estimateRealisticDelay({
          overallDelayMinutes: altOverall,
          stopDelayMinutes: altLive.fromStop?.delayDeparture ?? altLive.fromStop?.delayArrival ?? null,
        });
        const altArrDelay = estimateRealisticDelay({
          overallDelayMinutes: altOverall,
          stopDelayMinutes: altLive.toStop?.delayArrival ?? null,
        });
        opt.delayMinutes = altArrDelay;
        opt.liveVerified = Boolean(altLive.isLive);
        opt.estimated = !altLive.isLive;
        opt.platform = altLive.platform || null;
        if (altDepDelay > 0) {
          opt.altDepAbs += altDepDelay;
          opt.expectedDeparture = formatClock(opt.altDepAbs);
          opt.waitMinutes += altDepDelay;
        }
        if (altArrDelay > 0) {
          opt.altArrAbs += altArrDelay;
          opt.expectedArrival = formatClock(opt.altArrAbs);
          opt.timeSavedMinutes = currentDestEtaAbs - opt.altArrAbs;
        }
        // Strictly verify REAL NTES calendar date (e.g. drops 21-Dec 06:10 vs 20-Dec 08:21!)
        const altYearMatch = String(altLive.startDate || '').match(/(\d{4})/);
        const altYear = altYearMatch ? Number(altYearMatch[1]) : baseYear;
        const altArrSchedEpoch = parseNtesFullMinutes(altLive.toStop?.scheduledArrival || altLive.toStop?.arrival, altYear);
        if (currentDestEtaEpoch !== null && altArrSchedEpoch !== null) {
          const altArrLiveEpoch = altArrSchedEpoch + altArrDelay;
          const realSaved = currentDestEtaEpoch - altArrLiveEpoch;
          opt.timeSavedMinutes = realSaved;
          if (realSaved < minSavings) {
            opt.arrivesLaterByDate = true;
            return;
          }
        }
      } catch {
        opt.notRunningToday = true;
      }
    })
  );

  // Strictly drop cancelled, not-running-today, already-departed, wrong-day, and < minSavings trains
  const validOptions = topSlice
    .filter(opt => !opt.cancelled && !opt.notRunningToday && !opt.alreadyDeparted && !opt.arrivesLaterByDate && currentDestEtaAbs - opt.altArrAbs >= minSavings)
    .sort((a, b) => {
      if (Math.abs(a.altArrAbs - b.altArrAbs) <= 10 && b.priorityScore !== a.priorityScore) {
        return b.priorityScore - a.priorityScore;
      }
      return a.altArrAbs - b.altArrAbs;
    })
    .map(({ altDepAbs, altArrAbs, ...clean }) => clean);

  return {
    triggered: true,
    reason:
      validOptions.length > 0
        ? `${summary.trainNumber} is ${delayMinutes} min late (expected ${currentDestEtaClock} at ${destCode}). Checked ${stationsChecked.length} upcoming station${stationsChecked.length === 1 ? '' : 's'} with ${buffer} min change time — found ${validOptions.length} faster train${validOptions.length === 1 ? '' : 's'}.`
        : `No backup trains found across ${stationsChecked.length} upcoming station${stationsChecked.length === 1 ? '' : 's'} that reach ${destCode} at least ${minSavings} min earlier than ${summary.trainNumber} (expected ${currentDestEtaClock}).`,
    delayThresholdMin: threshold,
    bufferMinutes: buffer,
    minSavingsMinutes: minSavings,
    currentTrain: summary,
    stationsChecked,
    bestOption: validOptions[0] || null,
    options: validOptions,
  };
}
