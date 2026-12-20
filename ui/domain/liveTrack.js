import { calculateDistanceKm, parseCoordinatePair } from '../services/location.js';

export const GPS_STATION_THRESHOLD_KM = 0.8;
export const GPS_CORRIDOR_THRESHOLD_KM = 3.0;

/**
 * Extract the normalized station code from an NTES stop entry.
 */
export function getStopCode(stop) {
  return String(stop?.stationCode || stop?.station?.code || '').trim().toUpperCase();
}

/**
 * Extract a display name from an NTES stop entry.
 */
export function getStopName(stop) {
  return String(stop?.stationName || stop?.station?.name || getStopCode(stop) || 'Station').trim();
}

/**
 * Extract validated coordinates from a stop object or an optional lookup map keyed by station code.
 */
export function extractStopCoords(stop, coordsByCode = null) {
  const inline = parseCoordinatePair(
    stop?.lat ?? stop?.latitude ?? stop?.station?.lat ?? stop?.station?.latitude,
    stop?.lng ?? stop?.lon ?? stop?.longitude ?? stop?.station?.lng ?? stop?.station?.lon ?? stop?.station?.longitude
  );
  if (inline) return inline;
  const code = getStopCode(stop);
  if (!code || !coordsByCode) return null;
  const entry = coordsByCode instanceof Map ? coordsByCode.get(code) : coordsByCode[code];
  if (!entry) return null;
  return parseCoordinatePair(
    entry.latitude ?? entry.lat,
    entry.longitude ?? entry.lng ?? entry.lon
  );
}

/**
 * Project a geographic point onto the segment [start, end] using a local equirectangular approximation.
 * Accurate for railway inter-station segments (typically 1-300 km).
 */
export function projectPointToSegmentKm(point, start, end) {
  const p = parseCoordinatePair(point?.latitude ?? point?.lat, point?.longitude ?? point?.lng);
  const a = parseCoordinatePair(start?.latitude ?? start?.lat, start?.longitude ?? start?.lng);
  const b = parseCoordinatePair(end?.latitude ?? end?.lat, end?.longitude ?? end?.lng);
  if (!p || !a || !b) return null;

  const avgLatRad = (((a.latitude + b.latitude) / 2) * Math.PI) / 180;
  const kmPerLat = 110.574;
  const kmPerLon = 111.32 * Math.max(0.1, Math.cos(avgLatRad));

  const ax = 0;
  const ay = 0;
  const bx = (b.longitude - a.longitude) * kmPerLon;
  const by = (b.latitude - a.latitude) * kmPerLat;
  const px = (p.longitude - a.longitude) * kmPerLon;
  const py = (p.latitude - a.latitude) * kmPerLat;

  const segLenSq = bx * bx + by * by;
  const segmentLengthKm = Math.sqrt(segLenSq);
  if (segLenSq < 1e-9) {
    return {
      progress: 0,
      distanceToSegmentKm: Math.hypot(px - ax, py - ay),
      segmentLengthKm: 0,
    };
  }

  const rawT = (px * bx + py * by) / segLenSq;
  const progress = Math.max(0, Math.min(1, rawT));
  const closestX = progress * bx;
  const closestY = progress * by;
  const distanceToSegmentKm = Math.hypot(px - closestX, py - closestY);

  return {
    progress,
    distanceToSegmentKm,
    segmentLengthKm,
  };
}

/**
 * Match a live GPS coordinate against a train's ordered route stops.
 * Returns on-route state (`at-station` or `between-stations`) when within thresholds,
 * or `off-route` / `no-coords` so the UI falls back to the NTES API.
 */
export function matchGpsToRoute({
  position,
  route = [],
  coordsByCode = null,
  stationThresholdKm = GPS_STATION_THRESHOLD_KM,
  corridorThresholdKm = GPS_CORRIDOR_THRESHOLD_KM,
} = {}) {
  const userPos = parseCoordinatePair(position?.latitude ?? position?.lat, position?.longitude ?? position?.lng);
  if (!userPos || !Array.isArray(route) || route.length === 0) {
    return {
      source: 'api',
      onRoute: false,
      status: 'no-coords',
      reason: 'Route coordinates are unavailable. Showing live API status.',
    };
  }

  const speedKmh =
    Number.isFinite(Number(position?.speedKmh)) && Number(position.speedKmh) >= 0
      ? Math.round(Number(position.speedKmh))
      : null;

  const stopCoords = route.map(stop => extractStopCoords(stop, coordsByCode));
  const validStopsCount = stopCoords.filter(Boolean).length;
  if (validStopsCount === 0) {
    return {
      source: 'api',
      onRoute: false,
      status: 'no-coords',
      reason: 'Station coordinates are unavailable for GPS matching. Showing live API status.',
    };
  }

  let nearestIndex = -1;
  let nearestDistanceKm = Infinity;
  for (let i = 0; i < route.length; i += 1) {
    const sc = stopCoords[i];
    if (!sc) continue;
    const d = calculateDistanceKm(userPos.latitude, userPos.longitude, sc.latitude, sc.longitude);
    if (d !== null && d < nearestDistanceKm) {
      nearestDistanceKm = d;
      nearestIndex = i;
    }
  }

  const nearestStop = nearestIndex >= 0 ? route[nearestIndex] : null;
  const nearestName = nearestStop ? getStopName(nearestStop) : '';

  if (nearestIndex >= 0 && nearestDistanceKm <= stationThresholdKm) {
    return {
      source: 'gps',
      onRoute: true,
      status: 'at-station',
      stopIndex: nearestIndex,
      fromIndex: nearestIndex,
      toIndex: nearestIndex < route.length - 1 ? nearestIndex + 1 : nearestIndex,
      progress: 0,
      distanceKm: nearestDistanceKm,
      nearestStop,
      nearestIndex,
      nearestDistanceKm,
      speedKmh,
      accuracyM: Number.isFinite(Number(position?.accuracy)) ? Math.round(Number(position.accuracy)) : null,
      label: `At ${nearestName}`,
    };
  }

  let bestSegment = null;
  for (let i = 0; i < route.length - 1; i += 1) {
    const start = stopCoords[i];
    const end = stopCoords[i + 1];
    if (!start || !end) continue;
    const proj = projectPointToSegmentKm(userPos, start, end);
    if (!proj) continue;
    if (
      !bestSegment ||
      proj.distanceToSegmentKm < bestSegment.distanceToSegmentKm
    ) {
      bestSegment = {
        fromIndex: i,
        toIndex: i + 1,
        ...proj,
      };
    }
  }

  if (bestSegment && bestSegment.distanceToSegmentKm <= corridorThresholdKm) {
    const fromStop = route[bestSegment.fromIndex];
    const toStop = route[bestSegment.toIndex];
    const fromName = getStopName(fromStop);
    const toName = getStopName(toStop);
    const distanceToNextKm = Math.max(0, (1 - bestSegment.progress) * bestSegment.segmentLengthKm);

    if (bestSegment.progress <= 0.04) {
      return {
        source: 'gps',
        onRoute: true,
        status: 'at-station',
        stopIndex: bestSegment.fromIndex,
        fromIndex: bestSegment.fromIndex,
        toIndex: bestSegment.toIndex,
        progress: 0,
        distanceKm: nearestDistanceKm,
        nearestStop: fromStop,
        nearestIndex: bestSegment.fromIndex,
        nearestDistanceKm,
        speedKmh,
        accuracyM: Number.isFinite(Number(position?.accuracy)) ? Math.round(Number(position.accuracy)) : null,
        label: `Near ${fromName}`,
      };
    }
    if (bestSegment.progress >= 0.96) {
      return {
        source: 'gps',
        onRoute: true,
        status: 'at-station',
        stopIndex: bestSegment.toIndex,
        fromIndex: bestSegment.fromIndex,
        toIndex: bestSegment.toIndex,
        progress: 0,
        distanceKm: nearestDistanceKm,
        nearestStop: toStop,
        nearestIndex: bestSegment.toIndex,
        nearestDistanceKm,
        speedKmh,
        accuracyM: Number.isFinite(Number(position?.accuracy)) ? Math.round(Number(position.accuracy)) : null,
        label: `Arriving at ${toName}`,
      };
    }

    return {
      source: 'gps',
      onRoute: true,
      status: 'between-stations',
      stopIndex: bestSegment.fromIndex,
      fromIndex: bestSegment.fromIndex,
      toIndex: bestSegment.toIndex,
      progress: bestSegment.progress,
      distanceToSegmentKm: bestSegment.distanceToSegmentKm,
      distanceToNextKm,
      nearestStop,
      nearestIndex,
      nearestDistanceKm,
      speedKmh,
      accuracyM: Number.isFinite(Number(position?.accuracy)) ? Math.round(Number(position.accuracy)) : null,
      label: `Between ${fromName} & ${toName}`,
    };
  }

  // Handle single-stop proximity when adjacent stop coordinates are missing.
  if (nearestIndex >= 0 && nearestDistanceKm <= corridorThresholdKm) {
    return {
      source: 'gps',
      onRoute: true,
      status: 'at-station',
      stopIndex: nearestIndex,
      fromIndex: nearestIndex,
      toIndex: nearestIndex < route.length - 1 ? nearestIndex + 1 : nearestIndex,
      progress: 0,
      distanceKm: nearestDistanceKm,
      nearestStop,
      nearestIndex,
      nearestDistanceKm,
      speedKmh,
      accuracyM: Number.isFinite(Number(position?.accuracy)) ? Math.round(Number(position.accuracy)) : null,
      label: `Near ${nearestName}`,
    };
  }

  return {
    source: 'api',
    onRoute: false,
    status: 'off-route',
    nearestStop,
    nearestIndex,
    nearestDistanceKm,
    speedKmh,
    accuracyM: Number.isFinite(Number(position?.accuracy)) ? Math.round(Number(position.accuracy)) : null,
    reason: nearestName
      ? `Not on this train's route (${nearestDistanceKm < 10 ? nearestDistanceKm.toFixed(1) : Math.round(nearestDistanceKm)} km from ${nearestName}). Showing live API status.`
      : 'Not near any station on this route. Showing live API status.',
  };
}

/**
 * Derive the train's vertical timeline position from NTES live API data.
 */
export function resolveApiPosition({ live = null, route = [] } = {}) {
  if (!live || !Array.isArray(route) || route.length === 0) {
    return {
      source: 'schedule',
      status: 'schedule',
      stopIndex: -1,
      fromIndex: -1,
      toIndex: -1,
      progress: 0,
      speedKmh: null,
      label: 'Scheduled timetable',
    };
  }

  const speedRaw = Number(live?.currentLocation?.speedKmh);
  const speedKmh = Number.isFinite(speedRaw) && speedRaw > 0 ? Math.round(speedRaw) : null;
  const statusText = String(live?.status || live?.currentLocation?.status || '').toLowerCase();
  const currentCode = String(live?.currentLocation?.stationCode || '').trim().toUpperCase();
  const prevCode = String(live?.previousHalt?.stationCode || '').trim().toUpperCase();
  const nextCode = String(live?.nextHalt?.stationCode || '').trim().toUpperCase();
  const findIdx = code => (code ? route.findIndex(stop => getStopCode(stop) === code) : -1);

  const curIdx = findIdx(currentCode);
  const prevIdx = findIdx(prevCode);
  const nextIdx = findIdx(nextCode);

  // A non-stopping station is absent from the main halt list.
  // Resolve it before interpreting arrival text or a conflicting terminal flag.
  if (currentCode && curIdx < 0) {
    for (let i = 0; i < route.length - 1; i++) {
      const stops = route[i].intermediateStations;
      if (!Array.isArray(stops)) continue;
      const index = stops.findIndex(stop => stop.code === currentCode);
      if (index < 0) continue;
      return {
        source: 'api', status: 'between-stations',
        stopIndex: i, fromIndex: i, toIndex: i + 1,
        intermediateIndex: index, progress: (index + 1) / (stops.length + 1),
        speedKmh, label: `Last reported at ${stops[index].name || currentCode}`,
      };
    }
  }

  const isFinalArrival =
    Boolean(live?.arrivedDestination) ||
    statusText.includes('completed') ||
    statusText.includes('terminated') ||
    (statusText.includes('arrived') && curIdx === route.length - 1) ||
    (statusText === 'arrived' && !currentCode && !nextCode);

  if (isFinalArrival) {
    const lastIdx = route.length - 1;
    return {
      source: 'api',
      status: 'arrived',
      stopIndex: lastIdx,
      fromIndex: lastIdx,
      toIndex: lastIdx,
      progress: 0,
      speedKmh,
      label: `Arrived ${getStopName(route[lastIdx])}`,
    };
  }

  if (statusText === 'not-started' || statusText.includes('yet to start')) {
    return {
      source: 'api',
      status: 'not-started',
      stopIndex: 0,
      fromIndex: 0,
      toIndex: Math.min(1, route.length - 1),
      progress: 0,
      speedKmh: null,
      label: `Yet to depart ${getStopName(route[0])}`,
    };
  }

  if (curIdx >= 0 && (statusText.includes('halt') || statusText.includes('at ') || statusText.includes('arrived') || statusText.includes('stopped'))) {
    return {
      source: 'api',
      status: 'at-station',
      stopIndex: curIdx,
      fromIndex: curIdx,
      toIndex: Math.min(curIdx + 1, route.length - 1),
      progress: 0,
      speedKmh,
      label: `At ${getStopName(route[curIdx])}`,
    };
  }

  // If we know the previous/current stop and the next halt ahead, place the marker between them.
  const fromIdx = prevIdx >= 0 ? prevIdx : curIdx;
  if (fromIdx >= 0 && nextIdx > fromIdx && nextIdx < route.length) {
    const segStartKm = Number(route[fromIdx]?.distance);
    const segEndKm = Number(route[nextIdx]?.distance);
    const remainingKm = Number(live?.nextHalt?.distance);
    let progress = 0.5;
    if (Number.isFinite(segStartKm) && Number.isFinite(segEndKm) && segEndKm > segStartKm && Number.isFinite(remainingKm)) {
      const segLen = segEndKm - segStartKm;
      progress = Math.max(0.15, Math.min(0.85, 1 - remainingKm / segLen));
    }
    return {
      source: 'api',
      status: 'between-stations',
      stopIndex: fromIdx,
      fromIndex: fromIdx,
      toIndex: nextIdx,
      progress,
      speedKmh,
      label: `Between ${getStopName(route[fromIdx])} & ${getStopName(route[nextIdx])}`,
    };
  }

  if (curIdx >= 0) {
    return {
      source: 'api',
      status: 'at-station',
      stopIndex: curIdx,
      fromIndex: curIdx,
      toIndex: Math.min(curIdx + 1, route.length - 1),
      progress: 0,
      speedKmh,
      label: `${live?.currentLocation?.stationName || getStopName(route[curIdx])}`,
    };
  }

  // Infer from route stop statuses when explicit currentLocation code is absent.
  let lastPassed = -1;
  for (let i = 0; i < route.length; i += 1) {
    const s = String(route[i]?.status || '').toLowerCase();
    if (s === 'departed' || s === 'passed' || s === 'arrived') lastPassed = i;
  }
  if (lastPassed >= 0) {
    if (lastPassed === route.length - 1) {
      return {
        source: 'api',
        status: 'arrived',
        stopIndex: lastPassed,
        fromIndex: lastPassed,
        toIndex: lastPassed,
        progress: 0,
        speedKmh,
        label: `Arrived ${getStopName(route[lastPassed])}`,
      };
    }
    const departed = String(route[lastPassed]?.status || '').toLowerCase() === 'departed';
    return {
      source: 'api',
      status: departed ? 'between-stations' : 'at-station',
      stopIndex: lastPassed,
      fromIndex: lastPassed,
      toIndex: lastPassed + 1,
      progress: departed ? 0.5 : 0,
      speedKmh,
      label: departed
        ? `Between ${getStopName(route[lastPassed])} & ${getStopName(route[lastPassed + 1])}`
        : `At ${getStopName(route[lastPassed])}`,
    };
  }

  return {
    source: 'api',
    status: live?.isLive ? 'running' : 'schedule',
    stopIndex: -1,
    fromIndex: -1,
    toIndex: -1,
    progress: 0,
    speedKmh,
    label: live?.currentLocation?.stationName || live?.status || 'Waiting for live report',
  };
}

/**
 * Format a timestamp into a compact relative phrase like "just now" or "12 min ago".
 */
export function formatRelativeTime(value, nowMs = Date.now()) {
  if (!value) return 'update time unavailable';
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return 'update time unavailable';
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} min ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} ${diffHr === 1 ? 'hour' : 'hours'} ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} ${diffDay === 1 ? 'day' : 'days'} ago`;
}

/**
 * Format a time string (HH:MM or ISO) to compact 12-hour clock notation (e.g. "6:03 PM").
 */
export function formatClock12(value) {
  if (value === null || value === undefined || value === '') return '---';
  const raw = String(value).trim();
  if (!raw) return '---';

  let hours = null;
  let minutes = null;
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}/.test(raw)) {
    if (/Z$/i.test(raw)) {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) {
        hours = parsed.getHours();
        minutes = parsed.getMinutes();
      }
    } else {
      const m = raw.match(/[T\s](\d{1,2}):(\d{2})/);
      if (m) {
        hours = Number(m[1]);
        minutes = Number(m[2]);
      }
    }
  } else {
    const m = raw.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\b/);
    if (m) {
      hours = Number(m[1]);
      minutes = Number(m[2]);
    }
  }

  if (hours === null || minutes === null || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return '---';
  }
  const suffix = hours >= 12 ? 'PM' : 'AM';
  const hour12 = hours % 12 || 12;
  return `${hour12}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

/**
 * Format a YYYY-MM-DD string as a compact header label like "Dec 18, Fri".
 */
export function formatJourneyDateChip(value) {
  if (!value) return 'Today';
  const match = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return String(value);
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(d.getTime())) return 'Today';
  const month = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const day = d.getUTCDate();
  const weekday = d.toLocaleString('en-US', { weekday: 'short', timeZone: 'UTC' });
  return `${month} ${day}, ${weekday}`;
}

/**
 * Build a Google Maps directions URL for a railway station using coordinates when known.
 */
export function buildStationDirectionsUrl(stop, coordsByCode = null) {
  const coords = extractStopCoords(stop, coordsByCode);
  const query = coords
    ? `${coords.latitude},${coords.longitude}`
    : `${getStopName(stop)} ${getStopCode(stop)} railway station India`.trim();
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(query)}`;
}

/**
 * Extract a displayable coach composition string from an IRCTC coach payload.
 * Returns an empty string when no real coach layout is available.
 */
export function extractCoachPositionText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const data = payload.data ?? payload;
  const direct = data?.coachPosition ?? data?.composition;
  if (typeof direct === 'string') {
    const cleaned = direct.trim();
    if (cleaned && !/^unavailable|^n\/?a$/i.test(cleaned)) return cleaned;
  }
  const list = Array.isArray(direct)
    ? direct
    : Array.isArray(data?.coaches)
      ? data.coaches
      : null;
  if (list && list.length > 0) {
    return list
      .map(c => (typeof c === 'string' ? c.trim() : String(c?.code || c?.coachName || c?.label || c?.name || '').trim()))
      .filter(Boolean)
      .join(' · ');
  }
  return '';
}

function validStationCode(value) {
  if (typeof value !== 'string' || /[^a-zA-Z0-9 ]/.test(value)) return '';
  const code = value.trim().toUpperCase();
  return /^[A-Z0-9]{1,10}$/.test(code) ? code : '';
}

/**
 * Resolve the boarding station code for IRCTC coach composition lookup from
 * existing journey/route data without guessing. Returns '' when unavailable.
 */
export function resolveCoachBoardingStation({
  train = '',
  activeJourney = null,
  liveData = null,
  schedData = null,
} = {}) {
  const targetTrain = String(train || '').trim();
  const legs = Array.isArray(activeJourney?.legs) ? activeJourney.legs : [];
  if (targetTrain && legs.length > 0) {
    const matchingLeg = legs.find(leg => String(leg?.train || '').trim() === targetTrain);
    const legCode =
      validStationCode(matchingLeg?.stationFromCode) ||
      validStationCode(matchingLeg?.fromCode);
    if (legCode) return legCode;
  }

  return (
    validStationCode(getStopCode(liveData?.route?.[0])) ||
    validStationCode(getStopCode(schedData?.route?.[0])) ||
    validStationCode(liveData?.fromCode) ||
    validStationCode(liveData?.sourceCode) ||
    validStationCode(schedData?.fromCode) ||
    validStationCode(schedData?.sourceCode) ||
    ''
  );
}

export const MOBILE_SPOT_BREAKPOINT_PX = 760;

/**
 * Return true when the active viewport matches the mobile layout breakpoint (<= 760px),
 * where Spot Train opens as a dedicated full-screen anchored page rather than inline.
 */
export function isMobileSpotViewport(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return false;
  if (typeof win.matchMedia === 'function') {
    return Boolean(win.matchMedia(`(max-width: ${MOBILE_SPOT_BREAKPOINT_PX}px)`).matches);
  }
  return Number.isFinite(win.innerWidth) ? win.innerWidth <= MOBILE_SPOT_BREAKPOINT_PX : false;
}
