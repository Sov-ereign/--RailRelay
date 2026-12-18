const STATION_TRAINS_CACHE_MS = 30 * 60 * 1000;
const ROUTE_CACHE_MS = 24 * 60 * 60 * 1000;
const BETWEEN_CACHE_MS = 10 * 60 * 1000;
const MAX_HUBS_TO_QUERY = 3;
const MAX_ITINERARIES = 12;
const MAX_WAIT_MINUTES = 360;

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

function normalizeCode(value) {
  return String(value || '').trim().toUpperCase();
}

function stopCode(stop) {
  return normalizeCode(stop?.stationCode || stop?.station?.code || stop?.code);
}

function stopName(stop) {
  return String(stop?.stationName || stop?.station?.name || stop?.name || stopCode(stop) || '').trim();
}

function haversineKm(a, b) {
  if (!a || !b) return null;
  const lat1 = Number(a.lat ?? a.latitude);
  const lon1 = Number(a.lng ?? a.lon ?? a.longitude);
  const lat2 = Number(b.lat ?? b.latitude);
  const lon2 = Number(b.lng ?? b.lon ?? b.longitude);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return null;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const x = sinLat * sinLat + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinLon * sinLon;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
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
  const durationMinutes = computeLegDurationMinutes({
    duration: raw?.duration ?? raw?.durationMinutes,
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
      date,
      day: Number(raw?.from?.day || 0),
    },
    to: {
      code: normalizeCode(raw?.to?.code || fallbackTo.code),
      name: raw?.to?.name || fallbackTo.name || fallbackTo.code,
      arrival,
      date,
      day: Number(raw?.to?.day || 0),
    },
    durationMinutes: durationMinutes ?? 0,
    expectedDelayMinutes: Number(raw?.live?.delayMinutes || 0),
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
 * Pair leg1 trains (X->Y) with leg2 trains (Y->Z) and return valid connecting itineraries
 * sorted fastest-first by total travel time (leg1 + wait + leg2).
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
  maxPerHub = 6,
}) {
  const firstLegs = leg1Trains
    .map(raw => normalizeBetweenLeg(raw, fromStation, hub, date))
    .filter(Boolean);
  const secondLegs = leg2Trains
    .map(raw => normalizeBetweenLeg(raw, hub, toStation, date))
    .filter(Boolean);

  if (!firstLegs.length || !secondLegs.length) return [];

  const itineraries = [];
  const seen = new Set();

  for (const leg1 of firstLegs) {
    let bestForLeg1 = null;
    for (const leg2 of secondLegs) {
      if (leg1.train.number === leg2.train.number) continue;
      const waitMinutes = computeWaitMinutes(leg1.to.arrival, leg2.from.departure);
      if (waitMinutes === null || waitMinutes < minTransferMinutes || waitMinutes > maxWaitMinutes) continue;
      const totalDurationMinutes = leg1.durationMinutes + waitMinutes + leg2.durationMinutes;
      if (!bestForLeg1 || totalDurationMinutes < bestForLeg1.totalDurationMinutes) {
        const { risk, probability } = classifyTransferRisk(waitMinutes);
        bestForLeg1 = {
          kind: 'connection',
          hub: { code: hub.code, name: hub.name || hub.code, estimatedDistanceKm: hub.estimatedDistanceKm ?? null },
          totalDurationMinutes,
          overallRisk: overallRiskOf([{ risk }]),
          legs: [leg1, leg2],
          transfers: [{
            station: { code: hub.code, name: hub.name || hub.code },
            waitMinutes,
            risk,
            connectionProbability: probability,
          }],
        };
      }
    }
    if (bestForLeg1) {
      const key = `${bestForLeg1.legs[0].train.number}|${hub.code}|${bestForLeg1.legs[1].train.number}`;
      if (!seen.has(key)) {
        seen.add(key);
        itineraries.push(bestForLeg1);
      }
    }
  }

  return itineraries
    .sort((a, b) => a.totalDurationMinutes - b.totalDurationMinutes)
    .slice(0, maxPerHub);
}

/**
 * Discover X -> Y -> Z connecting itineraries when direct trains and RailRadar's planner return empty.
 * Ranks candidate transfer hubs Y by shortest total distance and returns fastest itineraries first.
 */
export async function findConnectingRoutes({
  rail,
  fromCode,
  toCode,
  date,
  minTransferMinutes = 10,
  maxItineraries = MAX_ITINERARIES,
  maxHubs = MAX_HUBS_TO_QUERY,
}) {
  const from = normalizeCode(fromCode);
  const to = normalizeCode(toCode);
  if (!from || !to || from === to) {
    return { itineraries: [], hubsChecked: [], from: { code: from, name: from }, to: { code: to, name: to } };
  }

  const [originResp, destResp] = await Promise.all([
    rail(`/stations/${encodeURIComponent(from)}/trains`, { cacheMsOverride: STATION_TRAINS_CACHE_MS }),
    rail(`/stations/${encodeURIComponent(to)}/trains`, { cacheMsOverride: STATION_TRAINS_CACHE_MS }),
  ]);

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

  if (!originTrains.length || !destTrains.length) {
    return { itineraries: [], hubsChecked: [], from: fromStation, to: toStation };
  }

  // 1) Fast shared terminal hubs (0 extra API calls)
  const sharedTerminals = findSharedTerminalHubs(originTrains, destTrains, from, to);
  const sharedMap = new Map(sharedTerminals.map(h => [h.code, h]));

  // 2) Discover intermediate junctions (e.g. Dum Dum DDJ on PDX->BT, or junctions when
  //    X and Z share no terminal) using at most 2 cached route lookups.
  let intersectedHubs = [];
  const anchorHub = sharedTerminals[0];
  const sampleOrigin =
    (anchorHub && originTrains.find(t => normalizeCode(t?.train?.source?.code) === anchorHub.code || normalizeCode(t?.train?.destination?.code) === anchorHub.code))
    || originTrains.find(t => t?.train?.number);
  const sampleDest =
    (anchorHub && destTrains.find(t => normalizeCode(t?.train?.source?.code) === anchorHub.code || normalizeCode(t?.train?.destination?.code) === anchorHub.code))
    || destTrains.find(t => t?.train?.number);

  if (sampleOrigin?.train?.number && sampleDest?.train?.number) {
    const [r1, r2] = await Promise.all([
      rail(`/trains/${encodeURIComponent(sampleOrigin.train.number)}`, { cacheMsOverride: ROUTE_CACHE_MS }).catch(() => null),
      rail(`/trains/${encodeURIComponent(sampleDest.train.number)}`, { cacheMsOverride: ROUTE_CACHE_MS }).catch(() => null),
    ]);
    const route1 = Array.isArray(r1?.data?.route) ? r1.data.route : [];
    const route2 = Array.isArray(r2?.data?.route) ? r2.data.route : [];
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

  // Always reserve a slot for the top shared terminal if not already in the top slice.
  const candidates = orderedPool.slice(0, maxHubs);
  if (anchorHub && !candidates.some(c => c.code === anchorHub.code)) {
    candidates.pop();
    candidates.push(candidateMap.get(anchorHub.code));
  }

  // If the shortest interchange is a station pair with coordinates, compute rough detour for display.
  if (haversineKm(fromStation, toStation) !== null) {
    for (const c of candidates) {
      if (c.code === anchorHub?.code && c.estimatedDistanceKm === null) {
        // Keep null if route distance wasn't available.
      }
    }
  }

  // 3) Query actual scheduled/live trains for each candidate hub (X->Y and Y->Z).
  const allItineraries = [];
  const hubsChecked = [];

  for (const hub of candidates) {
    hubsChecked.push({ code: hub.code, name: hub.name, estimatedDistanceKm: hub.estimatedDistanceKm ?? null });
    try {
      const [leg1Resp, leg2Resp] = await Promise.all([
        rail(`/trains/between/${encodeURIComponent(from)}/${encodeURIComponent(hub.code)}`, {
          query: { date, live: 'true' },
          cacheMsOverride: BETWEEN_CACHE_MS,
        }),
        rail(`/trains/between/${encodeURIComponent(hub.code)}/${encodeURIComponent(to)}`, {
          query: { date, live: 'true' },
          cacheMsOverride: BETWEEN_CACHE_MS,
        }),
      ]);
      const leg1Trains = Array.isArray(leg1Resp?.data?.trains) ? leg1Resp.data.trains : [];
      const leg2Trains = Array.isArray(leg2Resp?.data?.trains) ? leg2Resp.data.trains : [];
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
      });
      allItineraries.push(...found);
    } catch {
      // Skip hub softly (e.g. rate limit) and preserve any routes found via other hubs.
    }
  }

  // Deduplicate and rank strictly fastest-first across all hubs Y!
  const deduped = [];
  const seen = new Set();
  allItineraries.sort((a, b) => a.totalDurationMinutes - b.totalDurationMinutes);
  for (const item of allItineraries) {
    const key = `${item.legs[0].train.number}|${item.hub.code}|${item.legs[1].train.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
    if (deduped.length >= maxItineraries) break;
  }

  const bestHub = deduped[0]?.hub || null;
  return {
    itineraries: deduped,
    hubsChecked,
    bestHub,
    from: fromStation,
    to: toStation,
  };
}
