import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATIONS_FILE = join(__dirname, 'stations.json');

function toTitleCase(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  // Preserve short uppercase abbreviations like JN, RD, PH, H, B, etc.
  return raw
    .split(/\s+/)
    .map(word => {
      const upper = word.toUpperCase();
      if (['JN', 'JN.', 'RD', 'H', 'PH', 'ST', 'E', 'W', 'N', 'S', 'SMVT', 'KSR', 'CSMT', 'MGR', 'DD'].includes(upper)) {
        return upper;
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

function loadStations() {
  try {
    const raw = JSON.parse(readFileSync(STATIONS_FILE, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.map(s => {
      const name = toTitleCase(s.name);
      return {
        code: String(s.code || '').trim().toUpperCase(),
        name,
        nameLower: name.toLowerCase(),
        codeLower: String(s.code || '').trim().toLowerCase(),
        state: s.state ? String(s.state).trim() : '',
        stateLower: s.state ? String(s.state).trim().toLowerCase() : '',
        zone: s.zone ? String(s.zone).trim().toUpperCase() : '',
        lat: Number.isFinite(Number(s.lat)) ? Number(s.lat) : null,
        lng: Number.isFinite(Number(s.lng)) ? Number(s.lng) : null,
        isCabin: /\bcabin\b|\byard\b/i.test(name),
      };
    });
  } catch {
    return [];
  }
}

export const INDIAN_STATIONS = loadStations();

/**
 * Search all ~8,989 Indian Railways stations instantaneously (<5ms) with relevance ranking:
 * 1. Exact code match
 * 2. Code prefix match
 * 3. Station name prefix match
 * 4. Word-start match inside station name
 * 5. Substring match inside station name / code / state
 * Real passenger stations are ranked ahead of signal cabins/yards.
 */
export function searchLocalStations(query, limit = 12) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const max = Math.min(25, Math.max(1, Number(limit) || 12));

  const scored = [];
  for (const s of INDIAN_STATIONS) {
    let score = 0;
    if (s.codeLower === q) score = 120;
    else if (s.codeLower.startsWith(q)) score = 100 - Math.min(10, s.codeLower.length - q.length);
    else if (s.nameLower.startsWith(q)) score = 88;
    else if (s.nameLower.split(/[\s-]+/).some(w => w.startsWith(q))) score = 74;
    else if (s.nameLower.includes(q)) score = 55;
    else if (s.codeLower.includes(q)) score = 40;
    else if (s.stateLower && s.stateLower.includes(q)) score = 20;

    if (score > 0) {
      if (s.isCabin) score -= 25;
      if (/\bjn\.?\b|\bjunction\b|\bterminal\b|\bcentral\b|\bterminus\b/i.test(s.name)) score += 3;
      if (s.lat !== null && s.lng !== null) score += 1;
      scored.push({ score, s });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || a.s.name.length - b.s.name.length || a.s.name.localeCompare(b.s.name))
    .slice(0, max)
    .map(({ s }) => ({
      code: s.code,
      name: s.name,
      city: s.zone ? `${s.zone} zone` : '',
      state: s.state,
      zone: s.zone,
      lat: s.lat,
      lng: s.lng,
      latitude: s.lat,
      longitude: s.lng,
    }));
}
