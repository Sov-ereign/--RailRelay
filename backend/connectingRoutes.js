import { raptorPaths } from './raptor.js';
import { corridors, interchangePairs } from './railNetwork.js';
import { isValidTrainIdentifier, normalizeStationCode } from './ntes.js';

const STATION_TRAINS_CACHE_MS = 30 * 60 * 1000;
const ROUTE_CACHE_MS = 24 * 60 * 60 * 1000;
const BETWEEN_CACHE_MS = 10 * 60 * 1000;
const MAX_HUBS_TO_QUERY = 7;
const PRIMARY_HUBS = 3;
const MAX_ITINERARIES = 12;
const PREFERRED_MAX_WAIT_MINUTES = 240;
const MAX_WAIT_MINUTES = 360;

/**
 * Return current Indian Standard Time (UTC+05:30) date, clock string, and minutes since midnight.
 * Avoids host-timezone or Intl midnight-24 quirks on UTC Lambda runtimes.
 */
export function getIstNow(nowMs = Date.now()) {
  const ist = new Date(nowMs + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  const hours = ist.getUTCHours();
  const mins = ist.getUTCMinutes();
  return {
    date: `${y}-${m}-${d}`,
    minutes: hours * 60 + mins,
    clock: `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`,
  };
}

export function resolveMinDepartureMinutes({ date, onlyUpcoming = false, minDepartureMinutes = null, nowMs = Date.now() } = {}) {
  if (!onlyUpcoming) return null;
  if (minDepartureMinutes !== null && minDepartureMinutes !== undefined && minDepartureMinutes !== '' && Number.isFinite(Number(minDepartureMinutes))) {
    return Number(minDepartureMinutes);
  }
  const ist = getIstNow(nowMs);
  const cleanDate = String(date || '').trim().slice(0, 10);
  if (!cleanDate || cleanDate === ist.date) return ist.minutes;
  return null;
}

export function isDepartingAtOrAfter(entry, minMinutes, searchDate = '') {
  if (!Number.isFinite(minMinutes)) return true;
  const entryDate = String(entry?.from?.date || entry?.date || '').trim().slice(0, 10);
  const cleanSearchDate = String(searchDate || '').trim().slice(0, 10);
  if (entryDate && cleanSearchDate) {
    if (entryDate > cleanSearchDate) return true;
    if (entryDate < cleanSearchDate) return false;
  }
  const dep = parseClockMinutes(entry?.from?.departure || entry?.departure || entry?.live?.expectedDeparture);
  if (dep === null) return true;
  const delay = Math.max(0, Number(entry?.expectedDelayMinutes ?? entry?.live?.delayMinutes ?? 0) || 0);
  return dep + delay >= minMinutes;
}

export function filterUpcomingTrains(trains = [], minMinutes, searchDate = '') {
  if (!Array.isArray(trains) || !Number.isFinite(minMinutes)) return Array.isArray(trains) ? trains : [];
  return trains.filter(t => isDepartingAtOrAfter(t, minMinutes, searchDate));
}

export function filterUpcomingItineraries(itineraries = [], minMinutes, searchDate = '') {
  if (!Array.isArray(itineraries) || !Number.isFinite(minMinutes)) return Array.isArray(itineraries) ? itineraries : [];
  return itineraries.filter(it => {
    const firstLeg = Array.isArray(it?.legs) ? it.legs[0] : null;
    return firstLeg ? isDepartingAtOrAfter(firstLeg, minMinutes, searchDate) : true;
  });
}

function parseClockMinutes(value) {
  const match = String(value || '').trim().match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function hhmm(value) {
  const match = String(value || '').trim().match(/(\d{1,2}:\d{2})/);
  if (!match) return '';
  const [h, m] = match[1].split(':');
  return `${h.padStart(2, '0')}:${m}`;
}

function addMinutesToClock(clock, deltaMinutes) {
  const base = parseClockMinutes(clock);
  if (base === null) return '';
  const shifted = ((base + Math.round(Number(deltaMinutes || 0))) % 1440 + 1440) % 1440;
  return `${String(Math.floor(shifted / 60)).padStart(2, '0')}:${String(shifted % 60).padStart(2, '0')}`;
}

function normalizeCode(value) {
  return normalizeStationCode(value);
}

function stopCode(stop) {
  return normalizeCode(stop?.stationCode || stop?.station?.code || stop?.code);
}

function stopName(stop) {
  return String(stop?.stationName || stop?.station?.name || stop?.name || stopCode(stop) || '').trim();
}

const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function runsOn(days, day) {
  if (!days || !Number.isInteger(day)) return true;
  const tokens = String(days).toLowerCase().split(',').map(d => d.trim().slice(0, 3));
  return !tokens.every(d => weekdays.includes(d)) || tokens.includes(weekdays[day % 7]);
}

function computeWaitMinutes(arrTime, depTime) {
  const arr = parseClockMinutes(arrTime);
  const dep = parseClockMinutes(depTime);
  if (arr === null || dep === null) return null;
  let diff = dep - arr;
  if (diff < -180) diff += 1440; // overnight connection across midnight
  return diff;
}

function computeLegDurationMinutes(leg) {
  const raw = Number(leg?.duration ?? leg?.durationMinutes);
  if (Number.isFinite(raw) && raw > 0) return Math.round(raw);
  const dep = parseClockMinutes(leg?.from?.departure);
  const arr = parseClockMinutes(leg?.to?.arrival);
  if (dep === null || arr === null) return null;
  let diff = arr - dep;
  if (diff <= 0) diff += 1440;
  return diff;
}

function classifyTransferRisk(waitMinutes) {
  if (waitMinutes >= 30) return { risk: 'low', probability: Math.min(95, 78 + Math.floor(waitMinutes / 10)) };
  if (waitMinutes >= 15) return { risk: 'moderate', probability: Math.min(82, 55 + waitMinutes) };
  return { risk: 'high', probability: Math.max(25, 30 + waitMinutes * 2) };
}

function overallRiskOf(transfers) {
  if (!transfers.length) return 'unknown';
  if (transfers.some(t => t.risk === 'high')) return 'high';
  if (transfers.some(t => t.risk === 'moderate')) return 'moderate';
  return 'low';
}

function normalizeBetweenLeg(raw, fallbackFrom, fallbackTo, date) {
  const number = String(raw?.train?.number || raw?.trainNumber || '').trim();
  if (!number) return null;
  const departure = hhmm(raw?.from?.departure || raw?.departure);
  const arrival = hhmm(raw?.to?.arrival || raw?.arrival);
  if (!departure || !arrival) return null;
  const rawDelay = raw?.live?.delayMinutes ?? raw?.expectedDelayMinutes;
  const delayKnown = rawDelay !== undefined && rawDelay !== null && Number.isFinite(Number(rawDelay));
  const expectedDelayMinutes = delayKnown ? Math.max(0, Math.round(Number(rawDelay))) : 0;
  const travel = /^(\d+):([0-5]\d)$/.exec(String(raw?.travelTime || '').trim());
  const durationMinutes = computeLegDurationMinutes({
    duration: raw?.duration ?? raw?.durationMinutes ?? (travel ? Number(travel[1]) * 60 + Number(travel[2]) : undefined),
    from: { departure },
    to: { arrival },
  });
  return {
    train: {
      number,
      name: raw?.train?.name || raw?.trainName || `Train ${number}`,
      type: raw?.train?.type || raw?.train?.category || 'Indian Railways',
      category: raw?.train?.category || raw?.train?.type || 'Indian Railways',
    },
    from: {
      code: normalizeCode(raw?.from?.code || fallbackFrom.code),
      name: raw?.from?.name || fallbackFrom.name || fallbackFrom.code,
      departure,
      expectedDeparture: expectedDelayMinutes > 0 ? addMinutesToClock(departure, expectedDelayMinutes) : departure,
      date,
      day: Number(raw?.from?.day || 0),
    },
    to: {
      code: normalizeCode(raw?.to?.code || fallbackTo.code),
      name: raw?.to?.name || fallbackTo.name || fallbackTo.code,
      arrival,
      expectedArrival: expectedDelayMinutes > 0 ? addMinutesToClock(arrival, expectedDelayMinutes) : arrival,
      date,
      day: Number(raw?.to?.day || 0),
    },
    durationMinutes: durationMinutes ?? 0,
    expectedDelayMinutes,
    delayKnown,
    platform: raw?.live?.platform || '',
  };
}

/**
 * Given train lists from origin X and destination Z, collect shared terminal hubs
 * ranked by combined frequency.
 */
export function findSharedTerminalHubs(originTrains = [], destTrains = [], fromCode, toCode) {
  const from = normalizeCode(fromCode);
  const to = normalizeCode(toCode);
  const originCounts = new Map();
  const destCounts = new Map();
  const names = new Map();

  const bump = (map, endpoint) => {
    const code = normalizeCode(endpoint?.code);
    if (!code || code === from || code === to) return;
    map.set(code, (map.get(code) || 0) + 1);
    if (endpoint?.name && !names.has(code)) names.set(code, endpoint.name);
  };

  for (const entry of originTrains) {
    bump(originCounts, entry?.train?.source);
    bump(originCounts, entry?.train?.destination);
  }
  for (const entry of destTrains) {
    bump(destCounts, entry?.train?.source);
    bump(destCounts, entry?.train?.destination);
  }

  const shared = [];
  for (const [code, oCount] of originCounts.entries()) {
    const dCount = destCounts.get(code);
    if (!dCount) continue;
    shared.push({
      code,
      name: names.get(code) || code,
      score: Math.min(oCount, dCount) * 2 + oCount + dCount,
      originCount: oCount,
      destCount: dCount,
      estimatedDistanceKm: null,
      source: 'shared-endpoint',
    });
  }

  return shared.sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
}

const isJunctionName = name => /\b(jn|junction|central|terminal|terminus|cantt)\b/i.test(String(name || ''));

/**
 * Find intermediate interchange stations by intersecting representative routes from X
 * and Z. Orders hubs by shortest track distance while preferring major junctions over tiny halts.
 */
export function findInterchangeStopsFromRoutes(routeFromOrigin = [], routeToDest = [], fromCode, toCode, sharedMap = new Map()) {
  const from = normalizeCode(fromCode);
  const to = normalizeCode(toCode);

  const originIdx = routeFromOrigin.findIndex(s => stopCode(s) === from);
  const destIdx = routeToDest.findIndex(s => stopCode(s) === to);
  if (originIdx < 0 || destIdx < 0) return [];

  const originDistAtFrom = Number(routeFromOrigin[originIdx]?.distance);
  const destDistAtTo = Number(routeToDest[destIdx]?.distance);

  // Collect all stops reachable from X along routeFromOrigin (either forward or reverse direction).
  const reachableFromX = new Map();
  for (let i = 0; i < routeFromOrigin.length; i += 1) {
    if (i === originIdx) continue;
    const s = routeFromOrigin[i];
    const code = stopCode(s);
    if (!code || code === from || code === to) continue;
    const d = Number(s?.distance);
    const distFromX =
      Number.isFinite(d) && Number.isFinite(originDistAtFrom) ? Math.abs(d - originDistAtFrom) : null;
    const existing = reachableFromX.get(code);
    if (!existing || (distFromX !== null && (existing.distFromX === null || distFromX < existing.distFromX))) {
      reachableFromX.set(code, { code, name: stopName(s), distFromX });
    }
  }

  const interchanges = [];
  const seen = new Set();
  for (let j = 0; j < routeToDest.length; j += 1) {
    if (j === destIdx) continue;
    const s = routeToDest[j];
    const code = stopCode(s);
    if (!code || seen.has(code) || !reachableFromX.has(code)) continue;
    seen.add(code);

    const fromEntry = reachableFromX.get(code);
    const name = fromEntry.name || stopName(s) || code;
    const d = Number(s?.distance);
    const distToZ =
      Number.isFinite(d) && Number.isFinite(destDistAtTo) ? Math.abs(d - destDistAtTo) : null;
    const totalDist =
      fromEntry.distFromX !== null && distToZ !== null
        ? Math.round((fromEntry.distFromX + distToZ) * 10) / 10
        : null;
    const sharedScore = sharedMap.get(code)?.score || 0;
    const junctionBonus = isJunctionName(name) ? 10 : 0;

    interchanges.push({
      code,
      name,
      estimatedDistanceKm: totalDist,
      score: sharedScore + junctionBonus,
      source: 'route-intersection',
    });
  }

  const minDist = interchanges.reduce((m, h) => (h.estimatedDistanceKm !== null && h.estimatedDistanceKm < m ? h.estimatedDistanceKm : m), Infinity);
  return interchanges.sort((a, b) => {
    const da = a.estimatedDistanceKm ?? Infinity;
    const db = b.estimatedDistanceKm ?? Infinity;
    const aNearMin = Number.isFinite(minDist) && da <= minDist + Math.max(15, minDist * 0.15);
    const bNearMin = Number.isFinite(minDist) && db <= minDist + Math.max(15, minDist * 0.15);
    if (aNearMin && bNearMin && (b.score || 0) !== (a.score || 0)) {
      return (b.score || 0) - (a.score || 0);
    }
    return da - db || (b.score || 0) - (a.score || 0) || a.code.localeCompare(b.code);
  });
}

/**
 * Pair leg1 trains (X->Y) with leg2 trains (Y->Z), accounting for live delays on both legs
 * and physical-clock arrival time at destination Z, returning multiple options to choose from.
 */
export function buildConnectingItineraries({
  leg1Trains = [],
  leg2Trains = [],
  hub,
  fromStation,
  toStation,
  date,
  minTransferMinutes = 10,
  maxWaitMinutes = MAX_WAIT_MINUTES,
  maxPerHub = 8,
  maxPerLeg1 = null,
  minDepartureMinutes = null,
  prioritizeEarliestArrival = false,
}) {
  const weekday = new Date(date).getUTCDay();
  const firstLegs = leg1Trains
    .filter(raw => runsOn(raw?.daysOfRun, weekday))
    .map(raw => normalizeBetweenLeg(raw, fromStation, hub, date))
    .filter(Boolean)
    .filter(leg => isDepartingAtOrAfter(leg, minDepartureMinutes, date));
  const secondLegs = leg2Trains
    .map(raw => ({ leg: normalizeBetweenLeg(raw, hub, toStation, date), days: raw?.daysOfRun }))
    .filter(item => item.leg);
  if (!firstLegs.length || !secondLegs.length) return [];

  const bucketsByLeg1 = [];

  for (const leg1 of firstLegs) {
    const dep1Mins = parseClockMinutes(leg1.from.departure);
    const delay1 = Math.max(0, Number(leg1.expectedDelayMinutes || 0));
    const arr1Effective = addMinutesToClock(leg1.to.arrival, delay1);
    const optionsForLeg1 = [];

    const arrivalMinutes = dep1Mins + leg1.durationMinutes;
    for (const { leg: leg2, days } of secondLegs) {
      const dayOffset = Math.ceil((arrivalMinutes - parseClockMinutes(leg2.from.departure)) / 1440);
      if (!runsOn(days, weekday + dayOffset)) continue;
      if (leg1.train.number === leg2.train.number) continue;
      const delay2 = Math.max(0, Number(leg2.expectedDelayMinutes || 0));
      const dep2Effective = addMinutesToClock(leg2.from.departure, delay2);

      // Scheduled transfer gap vs conservative (leg1 delayed, leg2 on time) vs expected (both delayed)
      const conservativeWait = computeWaitMinutes(arr1Effective, leg2.from.departure);
      const expectedWait = computeWaitMinutes(arr1Effective, dep2Effective);
      if (expectedWait === null) continue;

      const delayDependent =
        conservativeWait !== null &&
        conservativeWait < minTransferMinutes &&
        expectedWait >= minTransferMinutes;

      if (expectedWait < minTransferMinutes || expectedWait > maxWaitMinutes) continue;

      // Wait relative to leg1's effective arrival + leg1 duration + delay1 -> physical arrival at Z
      const totalDurationMinutes = delay1 + leg1.durationMinutes + expectedWait + leg2.durationMinutes;
      const effectiveArrivalClock = addMinutesToClock(leg2.to.arrival, delay2);
      const arrivalSortMinutes =
        dep1Mins !== null ? dep1Mins + totalDurationMinutes : totalDurationMinutes;

      const baseRisk = classifyTransferRisk(delayDependent ? Math.max(0, conservativeWait) : expectedWait);
      const risk = delayDependent ? 'high' : baseRisk.risk;
      const probability = delayDependent ? Math.min(45, baseRisk.probability) : baseRisk.probability;

      optionsForLeg1.push({
        kind: 'connection',
        hub: { code: hub.code, name: hub.name || hub.code, estimatedDistanceKm: hub.estimatedDistanceKm ?? null },
        totalDurationMinutes,
        arrivalSortMinutes,
        effectiveArrivalClock,
        overallRisk: overallRiskOf([{ risk }]),
        legs: [leg1, leg2],
        transfers: [{
          station: { code: hub.code, name: hub.name || hub.code },
          waitMinutes: expectedWait,
          scheduledWaitMinutes: computeWaitMinutes(leg1.to.arrival, leg2.from.departure),
          conservativeWaitMinutes: conservativeWait,
          delayDependent,
          risk,
          connectionProbability: probability,
        }],
      });
    }

    if (optionsForLeg1.length) {
      optionsForLeg1.sort((a, b) => compareItineraries(a, b, { prioritizeEarliestArrival }));
      bucketsByLeg1.push(optionsForLeg1);
    }
  }

  // Spread diversity across distinct leg1 departures; when only 1 catchable leg1 remains (e.g. late night),
  // expose multiple onward leg2 options so the user still gets choices.
  const perLeg1Cap =
    maxPerLeg1 !== null && maxPerLeg1 !== undefined
      ? Math.max(1, Number(maxPerLeg1))
      : (bucketsByLeg1.length <= 1 ? 4 : 1);

  const collected = [];
  const seen = new Set();
  for (let rank = 0; rank < perLeg1Cap; rank += 1) {
    for (const bucket of bucketsByLeg1) {
      const item = bucket[rank];
      if (!item) continue;
      const key = `${item.legs[0].train.number}|${hub.code}|${item.legs[1].train.number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push(item);
    }
  }

  return collected
    .sort((a, b) => compareItineraries(a, b, { prioritizeEarliestArrival }))
    .slice(0, maxPerHub);
}

export function serviceOnDate(train, date) {
  return runsOn(train.daysOfRun, new Date(date).getUTCDay());
}

// Each round boards one more service. Times are absolute IST minutes from
// midnight on the search date, so even a two-night ride keeps its actual day.
export function scanServices(groups, date, minWait, cutoff, limit, sortOptions) {
  const epoch = Date.parse(date);
  const iso = minutes => new Date(epoch + Math.floor(minutes/1440)*86400000).toISOString().slice(0,10);
  let labels = [{ legs: [], transfers: [], arrivalSortMinutes: 0 }];
  for (const services of groups) {
    const next = [];
    for (const raw of services) {
      const leg = normalizeBetweenLeg(raw, raw.from, raw.to, date);
      if (!leg || !leg.durationMinutes) continue;
      const clock = parseClockMinutes(leg.from.departure);
      if (clock === null) continue;
      const options = [];
      for (const prev of labels) {
        const last = prev.legs.at(-1);
        if (prev.legs.some(l => l.train.number === leg.train.number || l.from.code === leg.to.code)) continue;
        const arrival = prev.arrivalSortMinutes;
        const start = last ? clock + 1440*Math.ceil((arrival - leg.expectedDelayMinutes - clock)/1440) : clock;
        if (start < 0 || (!last && start + leg.expectedDelayMinutes < (cutoff ?? 0))) continue;
        if (!serviceOnDate(raw, iso(start))) continue;
        const transfers = [...prev.transfers];
        if (last) {
          const road = last.to.code !== leg.from.code;
          const local = /suburban|local|memu|emu/i.test(last.train.type);
          const required = road ? Math.max(120,minWait) : local ? Math.min(8,minWait) : minWait;
          const wait = start + leg.expectedDelayMinutes - arrival;
          if (wait < required || wait > 720) continue;
          const station = { code:last.to.code, name:last.to.name };
          const risk = classifyTransferRisk(wait);
          transfers.push({
            station, waitMinutes:wait, scheduledWaitMinutes:start-arrival+last.expectedDelayMinutes,
            conservativeWaitMinutes:start-arrival, delayDependent:start-arrival < required,
            risk:road || start-arrival < required ? 'high' : risk.risk,
            ...(road ? {changeStations:{from:station,to:{code:leg.from.code,name:leg.from.name}}} : {}),
          });
        }
        const end = start + leg.durationMinutes;
        const legs = [...prev.legs, {...leg, from:{...leg.from,date:iso(start)}, to:{...leg.to,date:iso(end)}}];
        const arrivalSortMinutes = end + leg.expectedDelayMinutes;
        options.push({
          kind:'connection', legs, transfers, hub:transfers[0]?.station,
          overallRisk:overallRiskOf(transfers), arrivalSortMinutes,
          totalDurationMinutes:arrivalSortMinutes - parseClockMinutes(legs[0].from.departure),
          effectiveArrivalClock:leg.to.expectedArrival,
        });
      }
      // Retain alternatives per service and boarding day, not just the first departure.
      const counts = new Map();
      for (const option of options.sort((a,b)=>compareItineraries(a,b,sortOptions))) {
        const day = option.legs.at(-1).from.date;
        if ((counts.get(day)||0) >= limit) continue;
        counts.set(day,(counts.get(day)||0)+1);
        next.push(option);
      }
    }
    labels = next;
    if (!labels.length) break;
  }
  return labels.sort((a,b)=>compareItineraries(a,b,sortOptions)).slice(0,limit);
}

async function searchNetwork(paths, between, date, minWait, cutoff, limit, sortOptions, verifyAll = false, verification = null) {
  const results = [];
  // Verify the short list in bounded batches, preferring fewer changes.
  for (let i=0; i<paths.length; i+=2) {
    const batch = await Promise.all(paths.slice(i,i+2).map(async pairs => {
      const groups = await Promise.all(pairs.map(edge=>between(edge.from||edge[0],edge.to||edge[1])));
      if (verification) verification.checkedPaths += 1;
      if (groups.some(group=>!group.length)) {
        if (verification) {
          verification.rejectedPaths += 1;
          verification.noNtesService += 1;
        }
        return [];
      }
      const feasible = scanServices(groups,date,minWait,cutoff,limit,sortOptions);
      if (verification) {
        if (feasible.length) verification.acceptedPaths += 1;
        else {
          verification.rejectedPaths += 1;
          verification.noFeasibleConnection += 1;
        }
      }
      return feasible;
    }));
    results.push(...batch.flat());
    if (!verifyAll && results.length && (results.length >= limit || results.some(it=>!hasCrossStationTransfer(it)) && paths[i+2]?.length===3)) break;
    if (i+2<paths.length && between.exhausted()) break;
  }
  return mergeAndRankConnectingItineraries([],results,limit,{...sortOptions,keepLongerTransfers:verifyAll});
}

/**
 * Discover X -> Y -> Z connecting itineraries when direct trains return empty.
 * Ranks candidate transfer hubs Y by shortest total distance and returns fastest itineraries first.
 */
export async function findConnectingRoutes({
  rail,
  fromCode,
  toCode,
  date,
  minTransferMinutes = 10,
  maxItineraries = MAX_ITINERARIES,
  maxHubs,
  maxTransfers = 1,
  onlyUpcoming = false,
  minDepartureMinutes = null,
  nowMs = Date.now(),
}) {
  const cutoffMins = resolveMinDepartureMinutes({ date, onlyUpcoming, minDepartureMinutes, nowMs });
  const sortOptions = { prioritizeEarliestArrival: cutoffMins !== null };
  const from = normalizeCode(fromCode);
  const to = normalizeCode(toCode);
  if (!from || !to || from === to) {
    return { itineraries: [], hubsChecked: [], from: { code: from, name: from }, to: { code: to, name: to } };
  }

  const segments = new Map();
  const checked = new Set();
  const tableVerification = { checkedPaths:0, acceptedPaths:0, rejectedPaths:0, noNtesService:0, noFeasibleConnection:0 };
  let partial = false;
  const deadline = Date.now() + 12000;
  function between(start, end) {
    const key = start + '>' + end;
    if (!segments.has(key)) {
      // Bound external work independently of the number of offline candidates.
      if (between.exhausted()) return Promise.resolve([]);
      if (start!==from) checked.add(start);
      if (end!==to) checked.add(end);
      const request = Promise.resolve().then(() => rail(`/trains/between/${encodeURIComponent(start)}/${encodeURIComponent(end)}`, {
        query: { date, live: 'false' },
        cacheMsOverride: BETWEEN_CACHE_MS,
      })).then(response => (response?.data?.trains || []).filter(t =>
        (!t.from?.code || t.from.code === start) && (!t.to?.code || t.to.code === end))
        .map(t=>({...t,from:{code:start,...t.from},to:{code:end,...t.to}})))
        .catch(() => { partial=true; return []; });
      segments.set(key, request);
    }
    return segments.get(key);
  }

  between.exhausted = () => {
    if (segments.size < 48 && Date.now() <= deadline) return false;
    partial = true;
    return true;
  };
  if (maxTransfers < 1) return {itineraries:[],hubsChecked:[]};
  maxHubs ??= maxTransfers === 1 ? Infinity : MAX_HUBS_TO_QUERY;
  // The snapshot proposes paths only. NTES supplies each displayed service.
  const proposed = raptorPaths(from,to,date,maxTransfers,minTransferMinutes,cutoffMins);
  const today = getIstNow(nowMs);
  if (proposed.length && cutoffMins === null && date === today.date) {
    const seen = new Set(proposed.map(path=>JSON.stringify(path)));
    for (const path of raptorPaths(from,to,date,maxTransfers,minTransferMinutes,today.minutes)) {
      if (!seen.has(JSON.stringify(path))) proposed.push(path);
    }
  }
  const scheduled = await searchNetwork(proposed,between,date,minTransferMinutes,cutoffMins,maxItineraries,sortOptions,true,tableVerification);
  if (scheduled.length && (maxTransfers >= 2 || new Set(scheduled.map(it=>it.hub.code)).size>1)) {
    return {
      itineraries:scheduled, bestHub:scheduled[0].hub, source:'sqlite-raptor',
      from:{code:from},to:{code:to},partial,tableVerification,hubsChecked:[...checked].map(code=>({code})),
    };
  }
  const paths = corridors(from,to,maxTransfers);
  const extra = await searchNetwork(paths,between,date,minTransferMinutes,cutoffMins,maxItineraries,sortOptions);
  const matches = mergeAndRankConnectingItineraries(scheduled,extra,maxItineraries,sortOptions);
  const networkResult = {
    itineraries:matches, bestHub:matches[0]?.hub, source:'rail-network',
    from:{code:from},to:{code:to}, partial,tableVerification,hubsChecked:[...checked].map(code=>({code})),
  };

  if (matches.length && (maxTransfers >= 2 || new Set(matches.map(m=>m.hub.code)).size > 1)) return networkResult;
  const [originResp, destResp] = await Promise.all([
    rail(`/stations/${encodeURIComponent(from)}/trains`, { cacheMsOverride: STATION_TRAINS_CACHE_MS }),
    rail(`/stations/${encodeURIComponent(to)}/trains`, { cacheMsOverride: STATION_TRAINS_CACHE_MS }),
  ]).catch(error => {
    if (!matches.length) throw error;
    return [];
  });

  const originData = originResp?.data || {};
  const destData = destResp?.data || {};
  const originTrains = Array.isArray(originData.trains) ? originData.trains : [];
  const destTrains = Array.isArray(destData.trains) ? destData.trains : [];
  const fromStation = {
    code: from,
    name: originData.station?.name || from,
    lat: originData.station?.lat,
    lng: originData.station?.lng,
  };
  const toStation = {
    code: to,
    name: destData.station?.name || to,
    lat: destData.station?.lat,
    lng: destData.station?.lng,
  };

  if (!originTrains.length && !destTrains.length) {
    return {...networkResult, from:fromStation, to:toStation};
  }

  // 1) Fast shared terminal hubs (0 extra API calls)
  const sharedTerminals = findSharedTerminalHubs(originTrains, destTrains, from, to);
  const sharedMap = new Map(sharedTerminals.map(h => [h.code, h]));

  // 2) Discover intermediate junctions (e.g. Dum Dum DDJ on PDX->BT, or junctions when
  //    X and Z share no terminal) using at most 2 cached route lookups.
  const liveForward = new Set(), liveBackward = new Set();
  let intersectedHubs = [];
  const anchorHub = sharedTerminals[0];
  const sampleOrigin =
    (anchorHub && originTrains.find(t => normalizeCode(t?.train?.source?.code) === anchorHub.code || normalizeCode(t?.train?.destination?.code) === anchorHub.code))
    || originTrains.find(t => t?.train?.number);
  const sampleDest =
    (anchorHub && destTrains.find(t => normalizeCode(t?.train?.source?.code) === anchorHub.code || normalizeCode(t?.train?.destination?.code) === anchorHub.code))
    || destTrains.find(t => t?.train?.number);

  if (sampleOrigin?.train?.number && sampleDest?.train?.number) {
    const originNum = String(sampleOrigin.train.number).trim();
    const destNum = String(sampleDest.train.number).trim();
    const [r1, r2] = await Promise.all([
      isValidTrainIdentifier(originNum)
        ? rail(`/trains/${encodeURIComponent(originNum)}`, { cacheMsOverride: ROUTE_CACHE_MS }).catch(() => null)
        : Promise.resolve(null),
      isValidTrainIdentifier(destNum)
        ? rail(`/trains/${encodeURIComponent(destNum)}`, { cacheMsOverride: ROUTE_CACHE_MS }).catch(() => null)
        : Promise.resolve(null),
    ]);
    const route1 = Array.isArray(r1?.data?.route) ? r1.data.route : [];
    const route2 = Array.isArray(r2?.data?.route) ? r2.data.route : [];
    const originIndex = route1.findIndex(stop=>stopCode(stop)===from);
    const destIndex = route2.findIndex(stop=>stopCode(stop)===to);
    if (originIndex>=0) for (const stop of route1.slice(originIndex+1)) liveForward.add(stopCode(stop));
    if (destIndex>=0) for (const stop of route2.slice(0,destIndex)) liveBackward.add(stopCode(stop));
    if (route1.length && route2.length) {
      intersectedHubs = findInterchangeStopsFromRoutes(route1, route2, from, to, sharedMap);
    }
  }

  // Merge candidates: combine distance-efficient route interchanges with reliable shared terminals.
  const candidateMap = new Map();
  for (const hub of intersectedHubs) {
    candidateMap.set(hub.code, hub);
  }
  for (const hub of sharedTerminals) {
    if (!candidateMap.has(hub.code)) {
      candidateMap.set(hub.code, hub);
    }
  }

  const orderedPool = [...candidateMap.values()].sort((a, b) => {
    const da = a.estimatedDistanceKm ?? Infinity;
    const db = b.estimatedDistanceKm ?? Infinity;
    if (da !== Infinity && db !== Infinity) {
      const near = Math.abs(da - db) <= Math.max(15, Math.min(da, db) * 0.15);
      if (near && (b.score || 0) !== (a.score || 0)) return (b.score || 0) - (a.score || 0);
      return da - db;
    }
    if (da !== db) return da - db;
    return (b.score || 0) - (a.score || 0);
  });

  // A train may have left the live board before its onward connection appears.
  // Keep the best intersections, then probe terminals seen on just one board.
  const candidates = orderedPool.slice(0, Math.min(PRIMARY_HUBS, maxHubs));
  if (anchorHub && candidates.length && !candidates.some(c => c.code === anchorHub.code)) {
    candidates[candidates.length - 1] = candidateMap.get(anchorHub.code);
  }
  const selected = new Set([from, to, ...candidates.map(c => c.code)]);
  const terminals = new Map();
  for (const { train } of [...destTrains, ...originTrains]) {
    for (const endpoint of [train?.source, train?.destination]) {
      const code = normalizeCode(endpoint?.code);
      if (!code || selected.has(code)) continue;
      const entry = terminals.get(code) || { code, name: endpoint.name || code, count: 0 };
      entry.count++;
      terminals.set(code, entry);
    }
  }
  const ranked = [...terminals.values()].sort((a, b) =>
    Number(isJunctionName(b.name)) - Number(isJunctionName(a.name)) || b.count - a.count);
  for (const hub of [...ranked, ...orderedPool]) {
    if (candidates.length >= maxHubs) break;
    if (selected.has(hub.code)) continue;
    selected.add(hub.code);
    candidates.push(hub);
  }

  // 3) Query actual scheduled/live trains for each candidate hub (X->Y and Y->Z).
  const allItineraries = [...matches];
  const hubsChecked = [];

  for (const hub of candidates) {
    if (between.exhausted() || allItineraries.length >= maxItineraries && hubsChecked.length >= PRIMARY_HUBS) break;
    const hubCode = normalizeCode(hub?.code);
    if (!hubCode) continue;
    hubsChecked.push({ code: hubCode, name: hub.name, estimatedDistanceKm: hub.estimatedDistanceKm ?? null });
    try {
      const [leg1Trains, leg2Trains] = await Promise.all([
        between(from, hubCode), between(hubCode, to),
      ]);
      const effectiveMinWait = leg1Trains.some(t => /suburban|local|memu|emu/i.test(String(t?.train?.type || t?.train?.name || '')))
        ? Math.min(minTransferMinutes, 8)
        : minTransferMinutes;
      const found = buildConnectingItineraries({
        leg1Trains,
        leg2Trains,
        hub,
        fromStation,
        toStation,
        date,
        minTransferMinutes: effectiveMinWait,
        minDepartureMinutes: cutoffMins,
        prioritizeEarliestArrival: sortOptions.prioritizeEarliestArrival,
      });
      allItineraries.push(...found);
    } catch {
      // Skip hub softly (e.g. rate limit) and preserve any routes found via other hubs.
    }
  }

  // Supplement the historical network with current terminals and stops
  // discovered from station boards, including stations missing in the index.
  if (!allItineraries.length) {
    function liveStops(rows, endpoint, stops) {
      const codes = new Set([...stops].filter(code=>code && code!==from && code!==to));
      for (const row of rows) {
        const code = normalizeCode(row.train?.[endpoint]?.code);
        if (code && code!==from && code!==to) codes.add(code);
      }
      return codes;
    }
    const starts = liveStops(originTrains,'destination',liveForward);
    const ends = liveStops(destTrains,'source',liveBackward);
    const livePaths = interchangePairs(starts,ends).map(([a,b])=>[[from,a],[b,to]]);
    allItineraries.push(...await searchNetwork(livePaths,between,date,minTransferMinutes,cutoffMins,maxItineraries,sortOptions));
  }

  if (maxTransfers >= 2 && !allItineraries.length) {
    // Prefer terminals served in the required direction on each board.
    function sideHubs(board, endpoint) {
      const counts = new Map();
      for (const { train } of board) {
        const code = normalizeCode(train?.[endpoint]?.code);
        if (!code || code === from || code === to) continue;
        const hub = counts.get(code) || { code, name: train[endpoint].name || code, count: 0 };
        hub.count++;
        counts.set(code, hub);
      }
      const sorted = [...counts.values()].sort((a,b) => b.count - a.count);
      return [...sorted, ...candidates.filter(h => !counts.has(h.code))].slice(0, maxHubs);
    }
    async function viable(board, endpoint, first) {
      const matches = [];
      for (const hub of sideHubs(board, endpoint)) {
        const trains = await (first ? between(from, hub.code) : between(hub.code, to));
        if (trains.length) matches.push({ hub, trains });
        if (matches.length >= PRIMARY_HUBS) break;
      }
      return matches;
    }
    const [starts, ends] = await Promise.all([
      viable(originTrains, 'destination', true), viable(destTrains, 'source', false),
    ]);
    for (const start of starts) {
      for (const end of ends) {
        if (start.hub.code === end.hub.code) continue;
        const middle = await between(start.hub.code, end.hub.code);
        if (!middle.length) continue;
        const withCodes = (trains,a,b) => trains.map(t=>({...t,
          from:{...a,...t.from},to:{...b,...t.to},
        }));
        allItineraries.push(...scanServices([
          withCodes(start.trains,fromStation,start.hub),
          withCodes(middle,start.hub,end.hub),
          withCodes(end.trains,end.hub,toStation),
        ],date,minTransferMinutes,cutoffMins,maxItineraries,sortOptions));
      }
    }
  }

  const finalItineraries = mergeAndRankConnectingItineraries([],allItineraries,maxItineraries,sortOptions);
  const bestHub = finalItineraries[0]?.hub || null;
  return {
    itineraries: finalItineraries,
    partial,
    tableVerification,
    hubsChecked: [...checked].map(code=>hubsChecked.find(h=>h.code===code)||{code}),
    bestHub,
    from: fromStation,
    to: toStation,
  };
}

export function rideDurationOf(itinerary) {
  const legs = Array.isArray(itinerary?.legs) ? itinerary.legs : [];
  if (!legs.length) return Infinity;
  return legs.reduce((sum, leg) => {
    const dur = Number(leg?.durationMinutes);
    return sum + (Number.isFinite(dur) && dur > 0 ? dur : 0);
  }, 0);
}

export function arrivalSortMinutesOf(itinerary) {
  if (Number.isFinite(Number(itinerary?.arrivalSortMinutes))) {
    return Number(itinerary.arrivalSortMinutes);
  }
  const firstLeg = itinerary?.legs?.[0];
  const dep = parseClockMinutes(firstLeg?.from?.departure);
  const total = Number(itinerary?.totalDurationMinutes);
  if (dep !== null && Number.isFinite(total)) return dep + total;
  return Number.isFinite(total) ? total : 99999;
}

export function compareItineraries(a, b, { prioritizeEarliestArrival = false } = {}) {
  // Reliable (non-delay-dependent) connections rank before risky delay-dependent connections
  const riskDepA = a?.transfers?.some(t => t?.delayDependent) ? 1 : 0;
  const riskDepB = b?.transfers?.some(t => t?.delayDependent) ? 1 : 0;
  if (riskDepA !== riskDepB) return riskDepA - riskDepB;

  if (prioritizeEarliestArrival) {
    // Earliest physical-clock arrival at destination Z wins (e.g. a faster SDAH express beats a later DDJ local)
    const arrA = arrivalSortMinutesOf(a);
    const arrB = arrivalSortMinutesOf(b);
    if (arrA !== arrB) return arrA - arrB;
  }

  const da = Number.isFinite(Number(a?.totalDurationMinutes)) ? Number(a.totalDurationMinutes) : 99999;
  const db = Number.isFinite(Number(b?.totalDurationMinutes)) ? Number(b.totalDurationMinutes) : 99999;
  if (da !== db) return da - db;

  if (!prioritizeEarliestArrival) {
    const arrA = arrivalSortMinutesOf(a);
    const arrB = arrivalSortMinutesOf(b);
    if (arrA !== arrB) return arrA - arrB;
  }

  // Same arrival clock and duration: prefer non-backtracking hub (shortest train ride time, closest hub)
  const ra = rideDurationOf(a);
  const rb = rideDurationOf(b);
  if (ra !== rb) return ra - rb;
  const distA = Number.isFinite(Number(a?.hub?.estimatedDistanceKm)) ? Number(a.hub.estimatedDistanceKm) : Infinity;
  const distB = Number.isFinite(Number(b?.hub?.estimatedDistanceKm)) ? Number(b.hub.estimatedDistanceKm) : Infinity;
  if (distA !== distB) return distA - distB;
  return maxWaitMinutesOf(a) - maxWaitMinutesOf(b);
}

function deduplicateAndSortItineraries(itineraries, maxItineraries = MAX_ITINERARIES, sortOptions = {}) {
  const sorted = [...itineraries].sort((a, b) => compareItineraries(a, b, sortOptions));
  const deduped = [];
  const seenTrainPairs = new Set();
  for (const item of sorted) {
    const legNums = (item.legs || []).map(l => String(l?.train?.number || '').trim()).join('>');
    if (!legNums || seenTrainPairs.has(legNums)) continue;
    seenTrainPairs.add(legNums);
    deduped.push(item);
  }
  if (deduped.length <= maxItineraries) return deduped;
  // Reserve the best train pair per interchange, then fill in ranking order.
  const representatives = new Map();
  for (const item of deduped) {
    const code = item.hub?.code || item.transfers?.[0]?.station?.code;
    if (code && !representatives.has(code)) representatives.set(code, item);
    if (representatives.size >= maxItineraries) break;
  }
  const keep = new Set(representatives.values());
  for (const item of deduped) {
    if (keep.size >= maxItineraries) break;
    keep.add(item);
  }
  return deduped.filter(item => keep.has(item));
}

/** Detect whether a transfer requires leaving one station for another (e.g. RHA -> BDZ by road) or has mismatched legs. */
export function hasCrossStationTransfer(itinerary) {
  const legs = Array.isArray(itinerary?.legs) ? itinerary.legs : [];
  const transfers = Array.isArray(itinerary?.transfers) ? itinerary.transfers : [];
  for (let i = 0; i < transfers.length; i += 1) {
    const tr = transfers[i];
    const chFrom = normalizeCode(tr?.changeStations?.from?.code);
    const chTo = normalizeCode(tr?.changeStations?.to?.code);
    if (chFrom && chTo && chFrom !== chTo) return true;
    if (legs[i] && legs[i + 1]) {
      const arrCode = normalizeCode(legs[i]?.to?.code);
      const depCode = normalizeCode(legs[i + 1]?.from?.code);
      if (arrCode && depCode && arrCode !== depCode) return true;
    }
  }
  return false;
}

export function maxWaitMinutesOf(itinerary) {
  const transfers = Array.isArray(itinerary?.transfers) ? itinerary.transfers : [];
  if (!transfers.length) return 0;
  return transfers.reduce((m, t) => Math.max(m, Number(t?.waitMinutes || 0)), 0);
}

/**
 * Determine if /journeys/plan already returned strong, fast, same-station connections
 * or if our hub discovery should run to find shorter total-time alternatives.
 */
export function shouldRunHubDiscovery(planItineraries = []) {
  if (!Array.isArray(planItineraries) || !planItineraries.length) return true;
  const sameStation = planItineraries.filter(it => !hasCrossStationTransfer(it));
  if (!sameStation.length) return true;
  const best = [...sameStation].sort(compareItineraries)[0];
  return (
    maxWaitMinutesOf(best) > 90 ||
    best?.transfers?.some(t => t?.longWait) ||
    Number(best?.totalDurationMinutes || 99999) > 180
  );
}

/**
 * Merge planner itineraries with hub-discovered itineraries, dropping road/station-change hops
 * and 3h+ layovers whenever clean, faster same-station connections exist, and choosing the closest
 * non-backtracking hub for each train pair.
 */
export function mergeAndRankConnectingItineraries(
  railItineraries = [],
  discoveredItineraries = [],
  maxItineraries = MAX_ITINERARIES,
  sortOptions = {}
) {
  const all = [
    ...(Array.isArray(railItineraries) ? railItineraries : []),
    ...(Array.isArray(discoveredItineraries) ? discoveredItineraries : []),
  ];
  if (!all.length) return [];

  const sameStation = all.filter(it => !hasCrossStationTransfer(it));
  const pool = sameStation.length ? sameStation : all;

  if (sortOptions.keepLongerTransfers) return deduplicateAndSortItineraries(pool,maxItineraries,sortOptions);
  const tightWait = pool.filter(
    it => !it?.transfers?.some(t => t?.longWait) && maxWaitMinutesOf(it) <= PREFERRED_MAX_WAIT_MINUTES
  );
  const sortedTight = [...tightWait].sort((a, b) => compareItineraries(a, b, sortOptions));
  const bestTightMetric = sortedTight.length
    ? (sortOptions.prioritizeEarliestArrival ? arrivalSortMinutesOf(sortedTight[0]) : Number(sortedTight[0]?.totalDurationMinutes ?? Infinity))
    : Infinity;
  const filtered = tightWait.length
    ? pool.filter(
        it =>
          (!it?.transfers?.some(t => t?.longWait) && maxWaitMinutesOf(it) <= PREFERRED_MAX_WAIT_MINUTES) ||
          (sortOptions.prioritizeEarliestArrival
            ? arrivalSortMinutesOf(it) <= bestTightMetric
            : Number(it?.totalDurationMinutes ?? Infinity) <= bestTightMetric)
      )
    : pool;

  return deduplicateAndSortItineraries(filtered, maxItineraries, sortOptions);
}
