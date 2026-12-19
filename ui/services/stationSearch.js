const STATION_CODE_PATTERN = /^(?=.*[A-Z])[A-Z0-9]{1,6}$/;

export function normalizeStationCode(value) {
  const code = String(value || '').trim().toUpperCase();
  return STATION_CODE_PATTERN.test(code) ? code : '';
}

export function buildStationSearchUrl(query) {
  const cleanQuery = String(query || '').trim();
  return `/api/stations?q=${encodeURIComponent(cleanQuery)}`;
}

function readAliases(item) {
  const aliases = item?.aliases ?? item?.alternateNames ?? item?.synonyms ?? item?.alias;
  if (Array.isArray(aliases)) return aliases.map(value => String(value || '').trim()).filter(Boolean);
  return aliases ? [String(aliases).trim()].filter(Boolean) : [];
}

/** RailRadar returns station search rows in the `data` array of its response envelope. */
export function normalizeStationSearchResponse(body) {
  const rows = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.data?.stations)
        ? body.data.stations
        : Array.isArray(body?.stations)
          ? body.stations
          : [];
  const stations = new Map();

  for (const row of rows) {
    const nestedStation = row?.station && typeof row.station === 'object' ? row.station : null;
    const name = String(row?.name || row?.stationName || nestedStation?.name || '').trim();
    const code = normalizeStationCode(row?.code || row?.stationCode || nestedStation?.code);
    if (!name || !code || stations.has(code)) continue;

    stations.set(code, {
      code,
      name,
      city: String(row?.city || nestedStation?.city || '').trim(),
      aliases: readAliases(row),
    });
  }

  return [...stations.values()];
}

export function stationSearchErrorMessage(body, status = 0) {
  const code = String(body?.code || body?.error?.code || '').toUpperCase();
  const detail = String(body?.error?.message || body?.error || body?.message || '').trim();

  if (status === 429 || code === 'TOO_MANY_REQUESTS') {
    if (/monthly quota/i.test(detail)) return 'RailRadar station search has reached its monthly quota. Please try again later.';
    return 'RailRadar station search is rate-limited. Please try again shortly.';
  }
  if (status === 401 || status === 403) return 'RailRadar station search is unavailable. Please try again later.';
  if (status >= 500) return 'RailRadar station search is temporarily unavailable. Please try again.';
  if (detail) return detail;
  return 'Could not load station suggestions. Check your connection and try again.';
}

export function getSelectedStationCode(station) {
  return normalizeStationCode(station?.code);
}

