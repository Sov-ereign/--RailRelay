import { Geolocation } from '@capacitor/geolocation';
import { isNative } from '../platform/native.js';
import { authenticatedApiFetch } from './api.js';

const EARTH_RADIUS_KM = 6371;
const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_MAX_AGE_MS = 60000;
const DEFAULT_RADIUS_KM = 25;
const MAX_RAILRADAR_DISTANCE_KM = 25;
const ENRICHMENT_BUDGET_MS = 4500;
const ENRICHMENT_BATCH_SIZE = 3;

function parseCoordinate(value, min, max) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    return null;
  }
  return n;
}

export function parseCoordinatePair(latitude, longitude) {
  const lat = parseCoordinate(latitude, -90, 90);
  const lon = parseCoordinate(longitude, -180, 180);
  if (lat === null || lon === null) return null;
  return { latitude: lat, longitude: lon };
}

export class LocationServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LocationServiceError';
    this.code = code;
  }
}

export function isInsecureBrowserContext(win = globalThis) {
  if (isNative()) return false;
  return win?.isSecureContext === false;
}

export function isGeolocationSupported() {
  if (isNative()) return true;
  if (isInsecureBrowserContext()) return false;
  return (
    typeof globalThis.navigator !== 'undefined' &&
    typeof globalThis.navigator.geolocation?.getCurrentPosition === 'function'
  );
}

export function classifyGeolocationError(error, deps = {}) {
  if (error instanceof LocationServiceError) return error;

  const code = error?.code;
  const rawMessage = String(error?.message || '').toLowerCase();
  const insecure =
    typeof deps.isInsecureContext === 'boolean'
      ? deps.isInsecureContext
      : isInsecureBrowserContext();

  if (
    insecure ||
    rawMessage.includes('secure origin') ||
    rawMessage.includes('secure context') ||
    rawMessage.includes('only secure')
  ) {
    return new LocationServiceError(
      'INSECURE_CONTEXT',
      'Browser location access requires HTTPS (or localhost). Open RailRelay over HTTPS to detect nearby stations.'
    );
  }

  if (code === 1 || rawMessage.includes('denied') || rawMessage.includes('permission')) {
    return new LocationServiceError(
      'PERMISSION_DENIED',
      'Location permission was denied. Enable location access in your browser or device settings and try again.'
    );
  }
  if (rawMessage.includes('location services') || rawMessage.includes('disabled')) {
    return new LocationServiceError(
      'LOCATION_SERVICES_DISABLED',
      'Device location services appear to be turned off. Enable GPS or location services and try again.'
    );
  }
  if (code === 3 || rawMessage.includes('timeout') || rawMessage.includes('timed out')) {
    return new LocationServiceError(
      'TIMEOUT',
      'Location request timed out. Try again where GPS or network signal is stronger.'
    );
  }
  if (code === 2 || rawMessage.includes('unavailable') || rawMessage.includes('position unavailable') || rawMessage.includes('unable to determine')) {
    return new LocationServiceError(
      'POSITION_UNAVAILABLE',
      'Your current location is unavailable right now. Check your device signal and try again.'
    );
  }
  if (rawMessage.includes('not supported') || rawMessage.includes('unimplemented')) {
    return new LocationServiceError(
      'UNSUPPORTED',
      'Location is not supported on this browser or insecure connection.'
    );
  }

  return new LocationServiceError(
    'UNKNOWN',
    error?.message || 'Could not retrieve your current location.'
  );
}

/**
 * Retrieve the user's current foreground coordinates once.
 * Call only in response to an explicit user action.
 */
export async function getCurrentCoordinates(options = {}, deps = {}) {
  const geolocation = deps.geolocation || Geolocation;
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const insecureContext =
    typeof deps.isInsecureContext === 'boolean'
      ? deps.isInsecureContext
      : !nativePlatform && isInsecureBrowserContext();

  if (insecureContext) {
    throw new LocationServiceError(
      'INSECURE_CONTEXT',
      'Browser location access requires HTTPS (or localhost). Open RailRelay over HTTPS to detect nearby stations.'
    );
  }

  const supported =
    typeof deps.isSupported === 'boolean'
      ? deps.isSupported
      : nativePlatform || isGeolocationSupported();

  if (!supported) {
    throw new LocationServiceError(
      'UNSUPPORTED',
      'Location is unavailable in this browser. Use HTTPS or a supported mobile device.'
    );
  }

  let effectiveHighAccuracy = options.enableHighAccuracy ?? true;

  if (nativePlatform) {
    let status;
    try {
      status = await geolocation.checkPermissions();
    } catch (error) {
      throw classifyGeolocationError(error);
    }

    let fineGranted = status?.location === 'granted';
    let coarseGranted = status?.coarseLocation === 'granted';

    if (!fineGranted && !coarseGranted) {
      if (status?.location === 'denied' && status?.coarseLocation === 'denied') {
        throw new LocationServiceError(
          'PERMISSION_DENIED',
          'Location permission was denied. Enable location access in your device settings to detect nearby stations.'
        );
      }

      try {
        status = await geolocation.requestPermissions({
          permissions: ['location', 'coarseLocation'],
        });
      } catch (error) {
        throw classifyGeolocationError(error);
      }

      fineGranted = status?.location === 'granted';
      coarseGranted = status?.coarseLocation === 'granted';

      if (!fineGranted && !coarseGranted) {
        throw new LocationServiceError(
          'PERMISSION_DENIED',
          'Location permission was not granted.'
        );
      }
    }

    // Use coarse accuracy when only approximate permission was granted so Android does not re-prompt for fine access.
    if (!fineGranted && coarseGranted) {
      effectiveHighAccuracy = false;
    }
  }

  try {
    const position = await geolocation.getCurrentPosition({
      timeout: DEFAULT_TIMEOUT_MS,
      maximumAge: DEFAULT_MAX_AGE_MS,
      ...options,
      enableHighAccuracy: effectiveHighAccuracy,
    });

    const parsedCoords = parseCoordinatePair(position?.coords?.latitude, position?.coords?.longitude);
    if (!parsedCoords) {
      throw new LocationServiceError(
        'POSITION_UNAVAILABLE',
        'Location returned invalid coordinates.'
      );
    }
    const { latitude, longitude } = parsedCoords;

    const rawAccuracy = Number(position?.coords?.accuracy);
    return {
      latitude,
      longitude,
      accuracy: Number.isFinite(rawAccuracy) ? Math.round(rawAccuracy) : null,
      timestamp: position?.timestamp || Date.now(),
    };
  } catch (error) {
    throw classifyGeolocationError(error, { isInsecureContext: insecureContext });
  }
}

/**
 * Continuously watch the user's foreground GPS position while the user enables in-train tracking.
 * Returns a stop() function that clears the watcher cleanly.
 */
export async function watchCoordinates(onPosition, onError, options = {}, deps = {}) {
  const geolocation = deps.geolocation || Geolocation;
  const nativePlatform = typeof deps.isNativePlatform === 'function' ? deps.isNativePlatform() : isNative();
  const insecureContext =
    typeof deps.isInsecureContext === 'boolean'
      ? deps.isInsecureContext
      : !nativePlatform && isInsecureBrowserContext();

  if (insecureContext) {
    throw new LocationServiceError(
      'INSECURE_CONTEXT',
      'Live GPS tracking requires HTTPS (or localhost). Open RailRelay over HTTPS or use the mobile app.'
    );
  }

  const supported =
    typeof deps.isSupported === 'boolean'
      ? deps.isSupported
      : nativePlatform ||
        (typeof globalThis.navigator !== 'undefined' &&
          typeof globalThis.navigator.geolocation?.watchPosition === 'function');

  if (!supported) {
    throw new LocationServiceError(
      'UNSUPPORTED',
      'Live GPS tracking is unavailable in this browser.'
    );
  }

  let effectiveHighAccuracy = options.enableHighAccuracy ?? true;

  if (nativePlatform) {
    let status;
    try {
      status = await geolocation.checkPermissions();
    } catch (error) {
      throw classifyGeolocationError(error);
    }

    let fineGranted = status?.location === 'granted';
    let coarseGranted = status?.coarseLocation === 'granted';

    if (!fineGranted && !coarseGranted) {
      if (status?.location === 'denied' && status?.coarseLocation === 'denied') {
        throw new LocationServiceError(
          'PERMISSION_DENIED',
          'Location permission was denied. Enable location access in device settings to track inside the train.'
        );
      }
      try {
        status = await geolocation.requestPermissions({ permissions: ['location', 'coarseLocation'] });
      } catch (error) {
        throw classifyGeolocationError(error);
      }
      fineGranted = status?.location === 'granted';
      coarseGranted = status?.coarseLocation === 'granted';
      if (!fineGranted && !coarseGranted) {
        throw new LocationServiceError('PERMISSION_DENIED', 'Location permission was not granted.');
      }
    }

    if (!fineGranted && coarseGranted) {
      effectiveHighAccuracy = false;
    }
  }

  const watchOptions = {
    timeout: options.timeout ?? 15000,
    maximumAge: options.maximumAge ?? 5000,
    enableHighAccuracy: effectiveHighAccuracy,
  };

  const handlePosition = position => {
    const parsedCoords = parseCoordinatePair(position?.coords?.latitude, position?.coords?.longitude);
    if (!parsedCoords) return;
    const rawAccuracy = Number(position?.coords?.accuracy);
    const rawSpeedMs = Number(position?.coords?.speed);
    onPosition?.({
      latitude: parsedCoords.latitude,
      longitude: parsedCoords.longitude,
      accuracy: Number.isFinite(rawAccuracy) ? Math.round(rawAccuracy) : null,
      speedKmh:
        position?.coords?.speed != null && Number.isFinite(rawSpeedMs) && rawSpeedMs >= 0
          ? Math.round(rawSpeedMs * 3.6)
          : null,
      timestamp: position?.timestamp || Date.now(),
    });
  };

  const handleError = error => {
    onError?.(classifyGeolocationError(error, { isInsecureContext: insecureContext }));
  };

  if (nativePlatform) {
    const watchId = await geolocation.watchPosition(watchOptions, (position, err) => {
      if (err) {
        handleError(err);
        return;
      }
      if (position) handlePosition(position);
    });
    return () => {
      Promise.resolve(geolocation.clearWatch({ id: watchId })).catch(() => {});
    };
  }

  const watchId = globalThis.navigator.geolocation.watchPosition(
    handlePosition,
    handleError,
    watchOptions
  );
  return () => {
    try {
      globalThis.navigator.geolocation.clearWatch(watchId);
    } catch {}
  };
}

export function calculateDistanceKm(lat1, lon1, lat2, lon2) {
  const from = parseCoordinatePair(lat1, lon1);
  const to = parseCoordinatePair(lat2, lon2);
  if (!from || !to) return null;

  const aLat = from.latitude;
  const aLon = from.longitude;
  const bLat = to.latitude;
  const bLon = to.longitude;

  const toRad = deg => (deg * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const a =
    sinLat * sinLat +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * sinLon * sinLon;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function formatDistance(distanceKm) {
  if (!Number.isFinite(distanceKm) || distanceKm < 0) return '—';
  if (distanceKm < 1) return `${Math.max(10, Math.round(distanceKm * 1000))} m`;
  if (distanceKm < 10) return `${distanceKm.toFixed(1)} km`;
  return `${Math.round(distanceKm)} km`;
}

export function formatCoordinates(latitude, longitude) {
  const parsed = parseCoordinatePair(latitude, longitude);
  if (!parsed) return '—';
  const latDir = parsed.latitude >= 0 ? 'N' : 'S';
  const lonDir = parsed.longitude >= 0 ? 'E' : 'W';
  return `${Math.abs(parsed.latitude).toFixed(4)}° ${latDir}, ${Math.abs(parsed.longitude).toFixed(4)}° ${lonDir}`;
}

function createTimeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

function extractPlaceContext(feature) {
  const props = feature?.properties || {};
  const labelParts = [];
  for (const part of [props.locality || props.district || props.name, props.city || props.county, props.state]) {
    const clean = String(part || '').trim();
    if (clean && !labelParts.some(existing => existing.toLowerCase() === clean.toLowerCase())) {
      labelParts.push(clean);
    }
  }

  const searchTerms = [];
  for (const candidate of [props.city, props.county, props.district, props.locality, props.name]) {
    const clean = String(candidate || '').trim();
    if (clean.length >= 2 && !searchTerms.some(existing => existing.toLowerCase() === clean.toLowerCase())) {
      searchTerms.push(clean);
    }
  }

  return {
    locationLabel: labelParts.slice(0, 3).join(', '),
    searchTerms: searchTerms.slice(0, 3),
  };
}

async function reverseGeocodePlace(latitude, longitude, fetchImpl) {
  try {
    const url = new URL('https://photon.komoot.io/reverse');
    url.searchParams.set('lat', String(latitude));
    url.searchParams.set('lon', String(longitude));
    const response = await fetchImpl(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: createTimeoutSignal(5000),
    });
    if (!response.ok) return { locationLabel: '', searchTerms: [] };
    const body = await response.json();
    return extractPlaceContext(body?.features?.[0]);
  } catch {
    return { locationLabel: '', searchTerms: [] };
  }
}

export function normalizeStationCandidates(rawStations, originLat, originLon, { maxDistanceKm = MAX_RAILRADAR_DISTANCE_KM, source = 'railradar' } = {}) {
  const origin = parseCoordinatePair(originLat, originLon);
  if (!Array.isArray(rawStations) || !origin) return [];
  const seen = new Map();

  for (const item of rawStations) {
    const name = String(item?.name || item?.stationName || '').trim();
    const rawCode = String(item?.code || item?.stationCode || '').trim().toUpperCase();
    const code = isValidStationCode(rawCode) ? rawCode : '';
    const coords = parseCoordinatePair(item?.lat ?? item?.latitude, item?.lng ?? item?.lon ?? item?.longitude);
    if (!name || !coords) continue;

    const { latitude: lat, longitude: lng } = coords;
    const distanceKm = calculateDistanceKm(origin.latitude, origin.longitude, lat, lng);
    if (distanceKm === null || distanceKm > maxDistanceKm) continue;

    const dedupeKey = code || `${name.toLowerCase()}@${lat.toFixed(2)},${lng.toFixed(2)}`;
    const candidate = {
      code,
      name,
      city: item?.city ? String(item.city).trim() : '',
      latitude: lat,
      longitude: lng,
      distanceKm,
      source: item?.source || source,
    };

    const existing = seen.get(dedupeKey);
    if (!existing || candidate.distanceKm < existing.distanceKm) {
      seen.set(dedupeKey, candidate);
    }
  }

  return [...seen.values()].sort((a, b) => a.distanceKm - b.distanceKm || a.name.localeCompare(b.name));
}

const BACKEND_STATION_TIMEOUT_MS = 6000;

async function fetchBackendStationsQuery(query, apiFetchImpl, timeoutMs = BACKEND_STATION_TIMEOUT_MS) {
  const cleanQuery = String(query || '').trim().slice(0, 100);
  if (!cleanQuery) return { ok: false, backendUnavailable: false, data: [] };

  try {
    const response = await apiFetchImpl(`/api/stations?q=${encodeURIComponent(cleanQuery)}`, {
      signal: createTimeoutSignal(timeoutMs),
    });
    if (response.status === 503 || response.status === 429 || response.status >= 500) {
      return { ok: false, backendUnavailable: true, data: [] };
    }
    if (!response.ok) {
      return { ok: false, backendUnavailable: false, data: [] };
    }
    const body = await response.json().catch(() => ({}));
    return {
      ok: true,
      backendUnavailable: false,
      data: Array.isArray(body?.data) ? body.data : [],
    };
  } catch {
    return { ok: false, backendUnavailable: true, data: [] };
  }
}

async function queryBackendStations(searchTerms, latitude, longitude, apiFetchImpl, maxDistanceKm = MAX_RAILRADAR_DISTANCE_KM) {
  if (!searchTerms.length) return { stations: [], backendAvailable: true };

  let backendAvailable = true;
  const collected = [];

  for (const term of searchTerms.slice(0, 2)) {
    const result = await fetchBackendStationsQuery(term, apiFetchImpl);
    if (result.backendUnavailable) {
      backendAvailable = false;
      break;
    }
    if (result.ok) {
      collected.push(...result.data);
    }
  }

  return {
    stations: normalizeStationCandidates(collected, latitude, longitude, {
      maxDistanceKm,
      source: 'railradar',
    }),
    backendAvailable,
  };
}

export function extractStationCode(value, { allowLowercase = false } = {}) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.includes(' · ')) {
    const code = raw.split(' · ')[0].trim().toUpperCase();
    return /^[A-Z0-9]{1,6}$/.test(code) && /[A-Z]/.test(code) ? code : '';
  }
  const pattern = allowLowercase ? /^[A-Za-z0-9]{1,6}$/ : /^[A-Z0-9]{2,6}$/;
  return pattern.test(raw) && /[A-Za-z]/.test(raw) ? raw.toUpperCase() : '';
}

function isValidStationCode(code) {
  const clean = String(code || '').trim().toUpperCase();
  return /^[A-Z0-9]{1,6}$/.test(clean) && /[A-Z]/.test(clean);
}

const EXCLUDED_TRANSIT_PATTERN = /\b(metro|subway|monorail|tram|light\s*rail|rrts|namo\s*bharat|airport\s*express|elevated\s*corridor|rapid\s*metro)\b/i;

export function filterPhotonStationFeatures(features = []) {
  if (!Array.isArray(features)) return [];
  const raw = [];

  for (const feature of features) {
    const props = feature?.properties || {};
    const coords = parseCoordinatePair(feature?.geometry?.coordinates?.[1], feature?.geometry?.coordinates?.[0]);
    const name = String(props.name || '').trim();
    if (!name || !coords || !/[A-Za-z\p{L}]{2,}/u.test(name)) continue;

    if (props.osm_key && props.osm_key !== 'railway') continue;
    if (props.osm_value && !['station', 'halt'].includes(String(props.osm_value).toLowerCase())) {
      continue;
    }

    const contextText = [name, props.district, props.locality, props.street]
      .filter(Boolean)
      .join(' ');
    if (EXCLUDED_TRANSIT_PATTERN.test(contextText)) continue;

    raw.push({
      code: '',
      name,
      city: props.city || props.county || '',
      lat: coords.latitude,
      lng: coords.longitude,
      source: 'openstreetmap',
    });
  }

  return raw;
}

async function queryOverpassStations(latitude, longitude, radiusKm, fetchImpl) {
  const radiusMeters = Math.round(Math.min(Math.max(radiusKm, 5), 50) * 1000);
  const filter = `["railway"~"^(station|halt)$"]["station"!~"^(subway|light_rail|monorail|tram)$"]["disused"!="yes"]["abandoned"!="yes"]`;
  const ql = `[out:json][timeout:8];(node${filter}(around:${radiusMeters},${latitude},${longitude});way${filter}(around:${radiusMeters},${latitude},${longitude});relation${filter}(around:${radiusMeters},${latitude},${longitude}););out center 150;`;

  const response = await fetchImpl('https://overpass-api.de/api/interpreter', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Accept: 'application/json',
    },
    body: `data=${encodeURIComponent(ql)}`,
    signal: createTimeoutSignal(8500),
  });
  if (!response.ok) {
    throw new Error(`Overpass lookup failed (${response.status})`);
  }

  const body = await response.json();
  const elements = Array.isArray(body?.elements) ? body.elements : [];
  const raw = elements
    .map(el => {
      const tags = el.tags || {};
      if (tags.disused === 'yes' || tags.abandoned === 'yes') return null;
      const name = String(tags['name:en'] || tags.name || '').trim();
      if (!name || EXCLUDED_TRANSIT_PATTERN.test(name)) return null;
      const ref = String(tags.ref || tags['railway:ref'] || '').trim().toUpperCase();
      return {
        code: isValidStationCode(ref) ? ref : '',
        name,
        city: tags['addr:city'] || '',
        lat: el.lat ?? el.center?.lat,
        lng: el.lon ?? el.center?.lon,
        source: 'openstreetmap',
      };
    })
    .filter(Boolean);

  return normalizeStationCandidates(raw, latitude, longitude, {
    maxDistanceKm: radiusKm,
    source: 'openstreetmap',
  });
}

async function queryPhotonStations(latitude, longitude, radiusKm, fetchImpl, searchTerms = []) {
  const queries = [];
  const primaryPlace = String(searchTerms?.[0] || '').trim();
  if (primaryPlace.length >= 2) {
    queries.push(primaryPlace);
  }
  queries.push('railway station');

  const requests = [...new Set(queries)].map(async q => {
    const url = new URL('https://photon.komoot.io/api/');
    url.searchParams.set('q', q);
    url.searchParams.set('osm_tag', 'railway:station');
    url.searchParams.set('lat', String(latitude));
    url.searchParams.set('lon', String(longitude));
    url.searchParams.set('limit', '20');

    const response = await fetchImpl(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: createTimeoutSignal(6000),
    });
    if (!response.ok) {
      throw new Error(`Photon lookup failed (${response.status})`);
    }
    const body = await response.json();
    return filterPhotonStationFeatures(body?.features);
  });

  const settled = await Promise.allSettled(requests);
  const fulfilled = settled.filter(r => r.status === 'fulfilled');
  if (!fulfilled.length) {
    throw settled[0]?.reason || new Error('Photon lookup failed');
  }

  const raw = fulfilled.flatMap(r => r.value);
  return normalizeStationCandidates(raw, latitude, longitude, {
    maxDistanceKm: radiusKm,
    source: 'openstreetmap',
  });
}

async function enrichStationCode(station, latitude, longitude, apiFetchImpl, timeoutMs) {
  const cleanName = station.name.replace(/\b(railway\s+station|junction|jn)\b/gi, '').trim() || station.name;
  const result = await fetchBackendStationsQuery(cleanName, apiFetchImpl, timeoutMs);
  if (result.backendUnavailable) {
    return { station, backendUnavailable: true };
  }
  if (!result.ok) {
    return { station, backendUnavailable: false };
  }

  const candidates = normalizeStationCandidates(result.data, latitude, longitude, {
    maxDistanceKm: 50,
    source: 'railradar',
  });
  const closeMatch = candidates.find(c => {
    const dist = calculateDistanceKm(station.latitude, station.longitude, c.latitude, c.longitude);
    return dist !== null && dist <= 3;
  });
  return {
    station: closeMatch ? { ...station, code: closeMatch.code, name: closeMatch.name, source: 'railradar' } : station,
    backendUnavailable: false,
  };
}

async function enrichCodesFromBackend(stations, latitude, longitude, apiFetchImpl, existingStations = []) {
  const targets = stations.slice(0, 5);
  const results = [...targets];
  const pendingIndices = [];

  for (let i = 0; i < targets.length; i += 1) {
    const station = targets[i];
    if (station.code) continue;
    const alreadyMatched = existingStations.some(
      existing =>
        existing.code &&
        calculateDistanceKm(station.latitude, station.longitude, existing.latitude, existing.longitude) <= 1.5 &&
        normalizeStationBaseName(existing.name) === normalizeStationBaseName(station.name)
    );
    if (!alreadyMatched) {
      pendingIndices.push(i);
    }
  }

  if (!pendingIndices.length) {
    return stations;
  }

  const deadline = Date.now() + ENRICHMENT_BUDGET_MS;
  const remainingMs = () => Math.max(0, deadline - Date.now());

  // Probe the first uncoded station before batching so 429/503 aborts with a single request.
  const firstIdx = pendingIndices[0];
  const firstOutcome = await enrichStationCode(
    targets[firstIdx],
    latitude,
    longitude,
    apiFetchImpl,
    Math.min(BACKEND_STATION_TIMEOUT_MS, remainingMs() || 1)
  );
  results[firstIdx] = firstOutcome.station;
  if (firstOutcome.backendUnavailable) {
    return [...results, ...stations.slice(5)];
  }

  const rest = pendingIndices.slice(1);
  for (let offset = 0; offset < rest.length; offset += ENRICHMENT_BATCH_SIZE) {
    const budget = remainingMs();
    if (budget < 300) break;
    const batch = rest.slice(offset, offset + ENRICHMENT_BATCH_SIZE);
    const timeoutMs = Math.min(BACKEND_STATION_TIMEOUT_MS, budget);
    const settled = await Promise.all(
      batch.map(async idx => ({
        idx,
        ...(await enrichStationCode(targets[idx], latitude, longitude, apiFetchImpl, timeoutMs)),
      }))
    );
    let unavailable = false;
    for (const outcome of settled) {
      results[outcome.idx] = outcome.station;
      if (outcome.backendUnavailable) unavailable = true;
    }
    if (unavailable) break;
  }

  return [...results, ...stations.slice(5)];
}

export function getStationSelectionKey(station) {
  if (!station) return '';
  const cleanCode = String(station.code || '').trim().toUpperCase();
  if (isValidStationCode(cleanCode)) return cleanCode;
  const name = String(station.name || '').trim().toLowerCase();
  const coords = parseCoordinatePair(station.latitude, station.longitude);
  if (coords) {
    return `${name}@${coords.latitude.toFixed(4)},${coords.longitude.toFixed(4)}`;
  }
  return name;
}

function normalizeStationBaseName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(railway\s+station|junction|jn|terminal|terminus|halt|cantt|cantonment)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function mergeStationRecord(existing, incoming) {
  const preferIncomingCode = !existing.code && Boolean(incoming.code);
  const preferIncomingSource = existing.source !== 'railradar' && incoming.source === 'railradar';
  const code = existing.code || incoming.code || '';
  const source = existing.source === 'railradar' || incoming.source === 'railradar'
    ? 'railradar'
    : (existing.source || incoming.source);

  const primary = preferIncomingCode || preferIncomingSource ? incoming : existing;
  const secondary = primary === incoming ? existing : incoming;

  return {
    code,
    name: primary.name || secondary.name,
    city: primary.city || secondary.city || '',
    latitude: primary.latitude,
    longitude: primary.longitude,
    distanceKm: primary.distanceKm,
    source,
  };
}

export function mergeAndDeduplicateStations(stationLists, originLat, originLon, { maxDistanceKm = MAX_RAILRADAR_DISTANCE_KM } = {}) {
  const origin = parseCoordinatePair(originLat, originLon);
  if (!origin) return [];
  const merged = [];

  for (const list of stationLists) {
    if (!Array.isArray(list)) continue;
    for (const rawItem of list) {
      const name = String(rawItem?.name || rawItem?.stationName || '').trim();
      const rawCode = String(rawItem?.code || rawItem?.stationCode || '').trim().toUpperCase();
      const code = isValidStationCode(rawCode) ? rawCode : '';
      const coords = parseCoordinatePair(rawItem?.latitude ?? rawItem?.lat, rawItem?.longitude ?? rawItem?.lng ?? rawItem?.lon);
      if (!name || !coords) continue;

      const { latitude: lat, longitude: lng } = coords;
      const distanceKm = calculateDistanceKm(origin.latitude, origin.longitude, lat, lng);
      if (distanceKm === null || distanceKm > maxDistanceKm) continue;

      const candidate = {
        code,
        name,
        city: rawItem?.city ? String(rawItem.city).trim() : '',
        latitude: lat,
        longitude: lng,
        distanceKm,
        source: rawItem?.source || 'railradar',
      };

      const candidateBase = normalizeStationBaseName(candidate.name);
      const matchIndex = merged.findIndex(existing => {
        if (candidate.code && existing.code && candidate.code === existing.code) return true;
        const separation = calculateDistanceKm(existing.latitude, existing.longitude, candidate.latitude, candidate.longitude);
        if (separation === null || separation > 1.5) return false;
        const existingBase = normalizeStationBaseName(existing.name);
        if (candidateBase && existingBase && candidateBase === existingBase) return true;
        return separation <= 0.25 && (!candidate.code || !existing.code);
      });

      if (matchIndex >= 0) {
        merged[matchIndex] = mergeStationRecord(merged[matchIndex], candidate);
      } else {
        merged.push(candidate);
      }
    }
  }

  return merged.sort((a, b) => a.distanceKm - b.distanceKm || a.name.localeCompare(b.name));
}

/**
 * Detect nearby railway stations by combining the existing RailRadar `/api/stations` endpoint
 * with spatial OpenStreetMap (Overpass / Photon) lookup, deduplicating, and sorting nearest-first.
 */
export async function findNearbyStations({
  latitude,
  longitude,
  radiusKm = DEFAULT_RADIUS_KM,
  limit = 8,
  apiFetchImpl = authenticatedApiFetch,
} = {}) {
  const validCoords = parseCoordinatePair(latitude, longitude);
  if (!validCoords) {
    throw new LocationServiceError('POSITION_UNAVAILABLE', 'Valid GPS coordinates are required.');
  }
  if (typeof apiFetchImpl !== 'function') {
    throw new LocationServiceError('UNKNOWN', 'Network lookup is unavailable in this environment.');
  }

  const { latitude: validLat, longitude: validLon } = validCoords;
  const searchRadiusKm = Math.min(Math.max(Number(radiusKm) || DEFAULT_RADIUS_KM, 1), MAX_RAILRADAR_DISTANCE_KM);
  const params=new URLSearchParams({latitude:String(validLat),longitude:String(validLon),radiusKm:String(searchRadiusKm)});
  let response,body;
  try{
    response=await apiFetchImpl(`/api/stations/nearby?${params}`,{signal:createTimeoutSignal(15000)});
    body=await response.json().catch(()=>({}));
  }catch(error){
    throw new LocationServiceError('LOOKUP_FAILED',error?.message||'Nearby railway station lookup is unavailable.');
  }
  if(!response.ok){
    throw new LocationServiceError('LOOKUP_FAILED',body?.error||'Nearby railway station lookup is unavailable.');
  }
  const spatialStations=normalizeStationCandidates(body?.stations,validLat,validLon,{
    maxDistanceKm:searchRadiusKm,
    source:body?.source||'openstreetmap',
  });
  const enrichedStations=spatialStations.length
    ?await enrichCodesFromBackend(spatialStations,validLat,validLon,apiFetchImpl)
    :[];
  const combined=mergeAndDeduplicateStations([enrichedStations],validLat,validLon,{maxDistanceKm:searchRadiusKm});

  if (combined.length > 0) {
    const sliced = combined.slice(0, limit);
    return {
      locationLabel: String(body?.locationLabel||''),
      stations: sliced,
      radiusKm: searchRadiusKm,
      source: sliced.some(s => s.source === 'railradar') ? 'railradar' : (body?.source||'openstreetmap'),
      notice: null,
    };
  }

  return {
    locationLabel: String(body?.locationLabel||''),
    stations: [],
    radiusKm: searchRadiusKm,
    source: body?.source||'unavailable',
    notice: body?.notice||'No nearby railway stations were found within range.',
  };
}
