import { createExpiringCache } from './expiringCache.js';

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';
const WEATHER_CACHE_MS = 10 * 60 * 1000;
const STATION_CACHE_MS = 30 * 60 * 1000;
const HOURLY_VARIABLES = [
 'temperature_2m',
 'relative_humidity_2m',
 'apparent_temperature',
 'precipitation',
 'weather_code',
 'wind_speed_10m',
 'visibility',
].join(',');
const CURRENT_VARIABLES = [
 'temperature_2m',
 'relative_humidity_2m',
 'apparent_temperature',
 'precipitation',
 'weather_code',
 'wind_speed_10m',
].join(',');
const WMO_CONDITIONS = new Map([
 [0, 'Clear sky'], [1, 'Mainly clear'], [2, 'Partly cloudy'], [3, 'Overcast'],
 [45, 'Fog'], [48, 'Depositing rime fog'], [51, 'Light drizzle'], [53, 'Moderate drizzle'],
 [55, 'Dense drizzle'], [56, 'Light freezing drizzle'], [57, 'Dense freezing drizzle'],
 [61, 'Slight rain'], [63, 'Moderate rain'], [65, 'Heavy rain'], [66, 'Light freezing rain'],
 [67, 'Heavy freezing rain'], [71, 'Slight snowfall'], [73, 'Moderate snowfall'],
 [75, 'Heavy snowfall'], [77, 'Snow grains'], [80, 'Slight rain showers'],
 [81, 'Moderate rain showers'], [82, 'Violent rain showers'], [85, 'Slight snow showers'],
 [86, 'Heavy snow showers'], [95, 'Thunderstorm'], [96, 'Thunderstorm with slight hail'],
 [97, 'Heavy thunderstorm'], [99, 'Thunderstorm with heavy hail'],
]);

function apiError(message, status, code) {
 const error = new Error(message);
 error.status = status;
 error.code = code;
 return error;
}
function numberOrNull(value) {
 const number = Number(value);
 return value === null || value === undefined || value === '' || !Number.isFinite(number) ? null : number;
}

function parseCoordinates(station) {
 const latitude = numberOrNull(station?.lat ?? station?.latitude);
 const longitude = numberOrNull(station?.lng ?? station?.lon ?? station?.longitude);
 if (latitude === null || longitude === null || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
 return { latitude, longitude };
}

function stationIdentity(value) {
 return String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function formatUtcOffset(seconds) {
 const value = Number(seconds);
 if (!Number.isFinite(value)) return '+00:00';
 const sign = value < 0 ? '-' : '+';
 const minutes = Math.abs(Math.round(value / 60));
 return `${sign}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function withTimezone(time, offsetSeconds) {
 if (!time) return null;
 const local = String(time).length === 16 ? `${time}:00` : String(time);
 return `${local}${formatUtcOffset(offsetSeconds)}`;
}

function nearestHourlyIndex(times, currentTime) {
 if (!Array.isArray(times) || !times.length) return -1;
 const target = Date.parse(String(currentTime).length === 16 ? `${currentTime}:00Z` : currentTime);
 if (!Number.isFinite(target)) return -1;
 let bestIndex = -1;
 let bestDifference = Infinity;
 for (let index = 0; index < times.length; index += 1) {
  const parsed = Date.parse(`${times[index]}:00Z`);
  if (!Number.isFinite(parsed)) continue;
  const difference = Math.abs(parsed - target);
  if (difference < bestDifference) {
   bestDifference = difference;
   bestIndex = index;
  }
 }
 return bestDifference <= 60 * 60 * 1000 ? bestIndex : -1;
}

function wmoCondition(code) {
 const parsed = numberOrNull(code);
 return parsed === null ? 'Weather conditions unavailable' : WMO_CONDITIONS.get(parsed) || `Weather code ${parsed}`;
}

function visibilityKm(meters) {
 const value = numberOrNull(meters);
 return value === null ? null : Math.round((value / 1000) * 10) / 10;
}

function isValidProviderTimestamp(value) {
 if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(value)) return false;
 const iso = value.length === 16 ? `${value}:00Z` : `${value}Z`;
 const parsed = new Date(iso);
 return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, value.length) === value;
}

function isValidWeatherCode(value) {
 return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 99;
}

function isValidMeasurement(value, { min = -Infinity, max = Infinity } = {}) {
 return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function validateOpenMeteoBody(body) {
 const invalid = () => apiError('Open-Meteo returned an invalid weather response.', 502, 'WEATHER_INVALID_RESPONSE');
 if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();

 const current = body.current;
 if (!current || typeof current !== 'object' || Array.isArray(current) || !isValidProviderTimestamp(current.time)) throw invalid();
 if (!isValidWeatherCode(current.weather_code)) throw invalid();
 if (!isValidMeasurement(current.temperature_2m) || !isValidMeasurement(current.apparent_temperature)) throw invalid();
 if (!isValidMeasurement(current.relative_humidity_2m, { min: 0, max: 100 })) throw invalid();
 if (!isValidMeasurement(current.precipitation, { min: 0 }) || !isValidMeasurement(current.wind_speed_10m, { min: 0 })) throw invalid();
 if (!isValidMeasurement(body.utc_offset_seconds)) throw invalid();

 const hourly = body.hourly;
 if (!hourly || typeof hourly !== 'object' || Array.isArray(hourly) || !Array.isArray(hourly.time) || hourly.time.length === 0) throw invalid();
 const hourlyFields = [
  ['temperature_2m', value => isValidMeasurement(value)],
  ['apparent_temperature', value => isValidMeasurement(value)],
  ['relative_humidity_2m', value => isValidMeasurement(value, { min: 0, max: 100 })],
  ['precipitation', value => isValidMeasurement(value, { min: 0 })],
  ['weather_code', isValidWeatherCode],
  ['wind_speed_10m', value => isValidMeasurement(value, { min: 0 })],
  ['visibility', value => isValidMeasurement(value, { min: 0 })],
 ];
 if (!hourly.time.every(isValidProviderTimestamp)) throw invalid();
 for (const [field, isValid] of hourlyFields) {
  if (!Array.isArray(hourly[field]) || hourly[field].length !== hourly.time.length || !hourly[field].every(isValid)) throw invalid();
 }
}

/** Open-Meteo weather client. Station coordinates come from the local station lookup. */
export function createWeatherClient({
 rail,
 fetchImpl = globalThis.fetch,
 now = Date.now,
 weatherCacheMs = WEATHER_CACHE_MS,
 stationCacheMs = STATION_CACHE_MS,
} = {}) {
 if (typeof rail !== 'function') throw new TypeError('A station lookup function is required.');
 const stations = createExpiringCache({ maxEntries: 2000, now });
 const weather = createExpiringCache({ maxEntries: 1000, now });

 async function resolveStation({ station = '', stationCode = '' } = {}) {
  const rawStation = String(station || '').trim().slice(0, 120);
  const requestedCode = String(stationCode || '').trim().toUpperCase().slice(0, 10);
  if (!rawStation && !requestedCode) throw apiError('A railway station name or station code is required.', 400, 'STATION_REQUIRED');
  const query = requestedCode || rawStation;
  const cacheKey = `${requestedCode}|${stationIdentity(rawStation)}`;
  const cached = stations.get(cacheKey);
  if (cached && now() - cached.cachedAt < stationCacheMs) return cached.station;

  const response = await rail('/lookup/search/stations', {
   query: { q: query, limit: 10 },
   cacheMsOverride: stationCacheMs,
  });
  const matches = Array.isArray(response?.data) ? response.data : [];
  const match = requestedCode
   ? matches.find(item => String(item?.code || '').toUpperCase() === requestedCode)
   : matches.find(item => stationIdentity(item?.name) === stationIdentity(rawStation));
  if (!match) throw apiError('Could not match this journey stop to a railway station. Select a station with a valid station code.', 404, 'STATION_NOT_FOUND');
  const coordinates = parseCoordinates(match);
  if (!coordinates) throw apiError('This railway station has no coordinates available for weather lookup.', 422, 'STATION_COORDINATES_UNAVAILABLE');
  const stationRecord = {
   code: String(match.code || requestedCode || '').toUpperCase(),
   name: String(match.name || rawStation || requestedCode),
   ...coordinates,
  };
  stations.set(cacheKey, { station: stationRecord, cachedAt: now() }, stationCacheMs);
  return stationRecord;
 }

 async function fetchForecast(station) {
  const cacheKey = `${station.code}|${station.latitude.toFixed(5)},${station.longitude.toFixed(5)}`;
  const cached = weather.get(cacheKey);
  if (cached && now() - cached.cachedAt < weatherCacheMs) return { ...cached, cached: true };

  const url = new URL(OPEN_METEO_URL);
  url.searchParams.set('latitude', String(station.latitude));
  url.searchParams.set('longitude', String(station.longitude));
  url.searchParams.set('current', CURRENT_VARIABLES);
  url.searchParams.set('hourly', HOURLY_VARIABLES);
  url.searchParams.set('forecast_days', '16');
  url.searchParams.set('timezone', 'Asia/Kolkata');
  url.searchParams.set('temperature_unit', 'celsius');
  url.searchParams.set('wind_speed_unit', 'ms');
  url.searchParams.set('precipitation_unit', 'mm');

  let response;
  try {
   response = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  } catch (cause) {
   const timeout = cause?.name === 'TimeoutError' || cause?.name === 'AbortError';
   throw apiError(timeout ? 'Open-Meteo weather request timed out.' : 'Could not reach Open-Meteo.', timeout ? 504 : 502, timeout ? 'WEATHER_TIMEOUT' : 'WEATHER_NETWORK_ERROR');
  }
  if (!response.ok) {
   throw apiError('Open-Meteo weather provider returned an error response.', 502, 'WEATHER_PROVIDER_ERROR');
  }
  let body;
  try {
   body = await response.json();
  } catch {
   throw apiError('Open-Meteo returned an invalid weather response.', 502, 'WEATHER_INVALID_RESPONSE');
  }
  if (body?.error) throw apiError('Open-Meteo weather provider returned an error response.', 502, 'WEATHER_PROVIDER_ERROR');
  validateOpenMeteoBody(body);
  const data = { body, cachedAt: now() };
  weather.set(cacheKey, data, weatherCacheMs);
  return { ...data, cached: false };
 }

 async function getCurrentWeather(params = {}) {
  const station = await resolveStation(params);
  const response = await fetchForecast(station);
  const body = response.body;
  const current = body.current || {};
  const hourly = body.hourly || {};
  const hourlyIndex = nearestHourlyIndex(hourly.time, current.time);
  const visibility = hourlyIndex < 0 ? null : visibilityKm(hourly.visibility?.[hourlyIndex]);
  const weatherCode = numberOrNull(current.weather_code);
  const isFog = weatherCode === 45 || weatherCode === 48;
  const poorVisibility = visibility !== null && visibility <= 2;
  const severeVisibility = visibility !== null && visibility <= 0.5;
  const severity = severeVisibility ? 'high' : isFog ? 'moderate' : poorVisibility || (weatherCode >= 51 && weatherCode <= 99) ? 'caution' : 'clear';
  const condition = wmoCondition(weatherCode);
  const observedAt = withTimezone(current.time, body.utc_offset_seconds);
  const updatedAt = new Date(now()).toISOString();

  let advisory = 'No fog weather code or poor visibility reported near this station.';
  if (isFog) advisory = severeVisibility ? 'Very low visibility reported near this station. Allow extra time and check railway announcements.' : 'Fog reported near this station. Allow extra time for outdoor transfers.';
  else if (poorVisibility) advisory = 'Poor visibility reported near this station. Allow extra time and check railway announcements.';
  else if (severity === 'caution') advisory = `${condition} reported near this station. Check local conditions and railway announcements.`;

  return {
   available: true,
   source: 'open-meteo',
   station: station.name,
   stationCode: station.code,
   latitude: station.latitude,
   longitude: station.longitude,
   temperatureC: numberOrNull(current.temperature_2m),
   feelsLikeC: numberOrNull(current.apparent_temperature),
   humidity: numberOrNull(current.relative_humidity_2m),
   visibility,
   weatherCode,
   condition,
   summary: condition,
   windSpeedMs: numberOrNull(current.wind_speed_10m),
   precipitationMm: numberOrNull(current.precipitation),
   isFog,
   poorVisibility,
   severity,
   advisory,
   observedAt,
   updatedAt,
   cached: response.cached,
  };
 }

 async function getForecast({ station: stationName = '', stationCode = '', date = '' } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw apiError('A journey date in YYYY-MM-DD format is required.', 400, 'INVALID_DATE');
  const parsedDate = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) throw apiError('The journey date is invalid.', 400, 'INVALID_DATE');
  const station = await resolveStation({ station: stationName, stationCode });
  const response = await fetchForecast(station);
  const hourly = response.body.hourly || {};
  const times = Array.isArray(hourly.time) ? hourly.time : [];
  const items = times.flatMap((time, index) => {
   if (!String(time).startsWith(date)) return [];
   const code = numberOrNull(hourly.weather_code?.[index]);
   return [{
    time: withTimezone(time, response.body.utc_offset_seconds),
    temperatureC: numberOrNull(hourly.temperature_2m?.[index]),
    feelsLikeC: numberOrNull(hourly.apparent_temperature?.[index]),
    humidity: numberOrNull(hourly.relative_humidity_2m?.[index]),
    condition: wmoCondition(code),
    conditionCode: code,
    visibility: visibilityKm(hourly.visibility?.[index]),
    windSpeedMs: numberOrNull(hourly.wind_speed_10m?.[index]),
    precipitationMm: numberOrNull(hourly.precipitation?.[index]),
   }];
  });
  const available = items.length > 0;
  return {
   available,
   source: 'open-meteo',
   station: station.name,
   stationCode: station.code,
   date,
   items,
   updatedAt: new Date(now()).toISOString(),
   message: available ? null : 'Forecast data is unavailable for this journey date.',
  };
 }

 return { resolveStation, getCurrentWeather, getForecast };
}

export { WMO_CONDITIONS };
