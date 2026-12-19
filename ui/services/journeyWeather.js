const ttl = 10 * 60 * 1000;
const storageKey = 'railrelay-weather-v1';
const pending = new Map();
let cache;
try {
  cache = new Map(JSON.parse(globalThis.sessionStorage?.getItem(storageKey) || '[]'));
} catch {
  cache = new Map();
}

function load(path, fetcher) {
  const hit = cache.get(path);
  if (hit?.expires > Date.now()) return hit.data;
  if (pending.has(path)) return pending.get(path);
  const request = fetcher(path).then(async response => {
    const data = await response.json();
    if (!response.ok || !data.available) throw new Error(data.message || data.error || 'Weather unavailable.');
    const now = Date.now();
    const timestamp = Date.parse(data.updatedAt);
    const expires = Math.min(now, Number.isFinite(timestamp) ? timestamp : now) + ttl;
    for (const [key, entry] of cache) if (!(entry?.expires > now)) cache.delete(key);
    if (expires > now) {
      cache.set(path, { data, expires });
      while (cache.size > 32) cache.delete(cache.keys().next().value);
      try { globalThis.sessionStorage?.setItem(storageKey, JSON.stringify([...cache])); }
      catch { /* Memory caching still works when storage is blocked. */ }
    }
    return data;
  }).catch(error => ({ available: false, message: error.message, error: error.message }))
    .finally(() => pending.delete(path));
  pending.set(path, request);
  return request;
}

export function loadJourneyWeather(legs, date, fetcher, publish) {
  const stops = legs.flatMap(leg => [
    [leg.from, leg.stationFromCode || leg.fromCode],
    [leg.to, leg.stationToCode || leg.toCode],
  ]).filter(([name]) => name).map(([name, raw]) => {
    const code = String(raw || '').trim().toUpperCase();
    return { name, code, key: code || name.trim().toLowerCase() };
  });
  if (!stops.length) {
    publish({ stations: [] });
    return () => {};
  }
  const params = stop => new URLSearchParams({ station: stop.name, ...(stop.code ? { stationCode: stop.code } : {}) });
  const destination = params(stops.at(-1));
  destination.set('date', date || '');
  const connections = [...new Map(stops.slice(1, -1).map(stop => [stop.key, stop])).values()];
  const departure = stops[0];
  const conditions = new Map();
  let forecast = { loading: true };
  let upcoming = null;
  const emit = () => {
    const cards = new Map();
    function add(stop, role) {
      if (!stop) return;
      const previous = cards.get(stop.key);
      const data = conditions.get(stop.key) || { loading: true };
      cards.set(stop.key, { ...data, key: stop.key, station: data.station || stop.name,
        role: previous ? previous.role + ' · ' + role : role });
    }
    add(upcoming, 'Upcoming station');
    connections.forEach(stop => add(stop, 'Connection'));
    add(departure, 'Departure');
    publish({ stations: [...cards.values()], forecast, destination: stops.at(-1).name });
  };
  function resolve(path, apply) {
    const result = load(path, fetcher);
    if (result instanceof Promise) result.then(data => { apply(data); emit(); });
    else apply(result);
  }
  function request(stop) {
    if (conditions.has(stop.key)) return;
    conditions.set(stop.key, { loading: true });
    resolve('/api/weather?' + params(stop), data => conditions.set(stop.key, data));
  }
  connections.forEach(request);
  request(departure);
  resolve('/api/weather/forecast?' + destination, data => { forecast = data; });
  emit();
  return next => {
    const code = String(next?.stationCode || '').trim().toUpperCase();
    const name = String(next?.stationName || code).trim();
    if (!name) return;
    upcoming = stops.find(stop => (code && stop.code === code) ||
      ((!code || !stop.code) && stop.name.trim().toLowerCase() === name.toLowerCase()))
      || { name, code, key: code || name.toLowerCase() };
    request(upcoming);
    emit();
  };
}
