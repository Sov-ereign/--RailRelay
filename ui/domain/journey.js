export const sampleJourney = {
  id: 'demo',
  source: 'Manchester Piccadilly',
  destination: 'Newcastle',
  date: new Date().toISOString().slice(0, 10),
  buffer: 8,
  legs: [
    {
      id: 1,
      from: 'Manchester Piccadilly',
      to: 'York',
      operator: 'TransPennine Express',
      train: '1P42',
      departure: '14:12',
      arrival: '16:03',
      delay: 8,
      platform: '5',
    },
    {
      id: 2,
      from: 'York',
      to: 'Newcastle',
      operator: 'LNER',
      train: '1D34',
      departure: '16:15',
      arrival: '17:08',
      delay: 0,
      platform: '9',
    },
  ],
};

export function createDraftJourney() {
  const id = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `trip-${Date.now()}`;
  return {
    id,
    source: '',
    destination: '',
    date: new Date().toISOString().slice(0, 10),
    buffer: 8,
    legs: [{ id: Date.now(), from: '', to: '', operator: 'Indian Railways', train: '', departure: '08:00', arrival: '12:00', delay: 0, platform: '' }],
  };
}

const MINUTES_PER_DAY = 1440;
const MS_PER_DAY = 86400000;
const DEFAULT_BUFFER = 8;
const LIVE_STATUS_MAX_AGE_MS = 15 * 60 * 1000;
const RISK_PRIORITY = {
  LOW: 0,
  MODERATE: 1,
  'HIGH RISK': 2,
  MISSED: 3,
};

function sanitizeDelay(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return 0;
  }
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function sanitizeBuffer(value, fallback = DEFAULT_BUFFER) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return fallback;
  }
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

function toFiniteOptionalNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const datedClock = /^(\d{1,2}:\d{2}(?::\d{2})?)\s+(\d{1,2})-([A-Za-z]{3})(?:-(\d{4}))?$/;
const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

export function splitStopTime(raw, referenceDate) {
  const match = String(raw ?? '').trim().match(datedClock);
  if (!match) return { time: raw };
  const [, clock, day, name, explicitYear] = match;
  const month = months.indexOf(name.toLowerCase()) + 1;
  const minutes = parseClock(clock);
  if (!month || minutes === null) return { time: raw };
  const reference = parseIsoDateDay(referenceDate);
  let year = Number(explicitYear || String(referenceDate || '').slice(0, 4) || 2000);
  // A December run can reach a January stop in the following year.
  if (!explicitYear && reference !== null) {
    const diff = month - Number(referenceDate.slice(5, 7));
    if (diff < -6) year++;
    if (diff > 6) year--;
  }
  const date = [year, String(month).padStart(2,'0'), day.padStart(2,'0')].join('-');
  if (parseIsoDateDay(date) === null) return { time: raw };
  return { time: formatMinutes(minutes), date: explicitYear || reference !== null ? date : undefined };
}

function parseMinutesOfDay(value) {
  return parseClock(splitStopTime(value).time);
}

function parseClock(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = String(value).match(/^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }
  return hours * 60 + minutes;
}

function parseIsoDateDay(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^\s*(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    return null;
  }
  return Math.floor(utc.getTime() / MS_PER_DAY);
}

function hasFreshLiveStatus(leg, now = Date.now()) {
  const updatedAt = Date.parse(leg?.liveStatusAt || '');
  return Number.isFinite(updatedAt) && now >= updatedAt && now - updatedAt <= LIVE_STATUS_MAX_AGE_MS;
}

function effectiveLegTime(leg, key, now = Date.now()) {
  const liveKey = key === 'arrival' ? 'liveExpectedArrival' : 'liveExpectedDeparture';
  const liveValue = hasFreshLiveStatus(leg, now) ? leg?.[liveKey] : null;
  return parseMinutesOfDay(liveValue) === null ? leg?.[key] : liveValue;
}

/**
 * Parse a 24-hour HH:MM string into minutes since midnight, falling back safely on invalid values.
 */
export const minutesOfDay = (value, fallback = 0) => {
  const parsed = parseMinutesOfDay(value);
  return parsed === null ? fallback : parsed;
};

/**
 * Format minutes since midnight as a 24-hour HH:MM string, wrapping across midnight.
 */
export const formatMinutes = value => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '00:00';
  const wrapped = ((Math.round(n) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
};

export const levelClass = value => String(value || 'low').toLowerCase().replace(/\s+/g, '-');

function getArrivalDay(departureDay, departureTime, arrMin) {
  const legDepMin = parseMinutesOfDay(departureTime);
  return legDepMin !== null && arrMin < legDepMin ? departureDay + 1 : departureDay;
}

function getScheduledGapMinutes(leg, next, now = Date.now()) {
  const arrivalValue = effectiveLegTime(leg, 'arrival', now);
  const departureValue = effectiveLegTime(next, 'departure', now);
  const arrMin = parseMinutesOfDay(arrivalValue);
  const depMin = parseMinutesOfDay(departureValue);
  const usesLiveArrival = hasFreshLiveStatus(leg, now) && parseMinutesOfDay(leg?.liveExpectedArrival) !== null;
  const usesLiveDeparture = hasFreshLiveStatus(next, now) && parseMinutesOfDay(next?.liveExpectedDeparture) !== null;
  const usesLiveTiming = usesLiveArrival || usesLiveDeparture;
  if (arrMin === null || depMin === null) {
    return { valid: false, gap: null, arrMin, depMin };
  }

  // Prefer exact live NTES calendar dates (handles delayed/multi-day trains starting on a different day)
  const liveArrDay = parseIsoDateDay(leg?.arrivalDate);
  const liveNextDepDay = parseIsoDateDay(next?.departureDate);
  if (liveArrDay !== null && liveNextDepDay !== null) {
    return {
      valid: true,
      gap: (liveNextDepDay - liveArrDay) * MINUTES_PER_DAY + (depMin - arrMin),
      arrMin,
      depMin,
      usesLiveArrival,
      usesLiveTiming,
    };
  }

  const legDayTo = toFiniteOptionalNumber(leg?.dayTo);
  const nextDayFrom = toFiniteOptionalNumber(next?.dayFrom);
  if (legDayTo !== null && nextDayFrom !== null) {
    return {
      valid: true,
      gap: (nextDayFrom - legDayTo) * MINUTES_PER_DAY + (depMin - arrMin),
      arrMin,
      depMin,
      usesLiveArrival,
      usesLiveTiming,
    };
  }

  const legDateDay = parseIsoDateDay(leg?.journeyDate || leg?.travelDate);
  const nextDateDay = parseIsoDateDay(next?.journeyDate || next?.travelDate);
  if (legDateDay !== null && nextDateDay !== null) {
    const legArrDay = getArrivalDay(legDateDay, leg?.departure, arrMin);
    return {
      valid: true,
      gap: (nextDateDay - legArrDay) * MINUTES_PER_DAY + (depMin - arrMin),
      arrMin,
      depMin,
      usesLiveArrival,
      usesLiveTiming,
    };
  }

  const legScheduledDay = toFiniteOptionalNumber(leg?.scheduledDay);
  const nextScheduledDay = toFiniteOptionalNumber(next?.scheduledDay);
  if (legScheduledDay !== null && nextScheduledDay !== null && nextScheduledDay > legScheduledDay) {
    const legArrDay = getArrivalDay(legScheduledDay, leg?.departure, arrMin);
    return {
      valid: true,
      gap: (nextScheduledDay - legArrDay) * MINUTES_PER_DAY + (depMin - arrMin),
      arrMin,
      depMin,
    };
  }

  let gap = depMin - arrMin;
  if (gap < 0 && !usesLiveTiming) gap += MINUTES_PER_DAY;
  return { valid: true, gap, arrMin, depMin, usesLiveArrival, usesLiveTiming };
}

/**
 * Evaluate connection risk between leg[index] and leg[index + 1].
 * Only arriving train delay reduces the transfer window; onward delays are never assumed to wait.
 */
export function getRisk(journey, index = 0, now = Date.now()) {
  const legs = Array.isArray(journey?.legs) ? journey.legs : [];
  const requiredBuffer = legs[index]?.changeStations ? 120 : sanitizeBuffer(journey?.buffer, DEFAULT_BUFFER);

  if (legs.length <= 1 || index < 0 || index >= legs.length - 1) {
    return {
      level: 'LOW',
      scheduledGap: null,
      transferWindow: null,
      requiredBuffer,
      margin: null,
      slack: null,
      reserve: null,
      arrivingDelay: 0,
      index,
      station: legs[index]?.to || null,
      text: 'Final leg of your journey.',
    };
  }

  const leg = legs[index];
  const next = legs[index + 1];
  const station = next?.from || leg?.to || '';
  const statusIsFresh = hasFreshLiveStatus(leg, now);
  const arrivingDelay = statusIsFresh
    ? sanitizeDelay(leg?.liveDelay ?? leg?.delay)
    : sanitizeDelay(leg?.scheduledDelay ?? leg?.delay);
  const reserve = Math.max(2, Math.ceil(requiredBuffer * 0.3));
  const moderateMargin = reserve + Math.max(5, Math.ceil(requiredBuffer * 0.5));
  const timing = getScheduledGapMinutes(leg, next, now);

  if (!timing.valid) {
    return {
      level: 'HIGH RISK',
      scheduledGap: null,
      transferWindow: null,
      requiredBuffer,
      margin: null,
      slack: null,
      reserve,
      arrivingDelay,
      index,
      station,
      text: `Connection timing at ${station || 'this interchange'} could not be verified from the leg times.`,
    };
  }

  const scheduledGap = timing.gap;
  const transferWindow = scheduledGap - (timing.usesLiveArrival ? 0 : arrivingDelay);
  const margin = transferWindow - requiredBuffer;

  if (transferWindow <= 0) {
    const text =
      transferWindow === 0
        ? 'Your train is expected right as the next service leaves (0 min transfer window).'
        : `Your train is expected ${Math.abs(transferWindow)} minutes after the next service leaves.`;
    return {
      level: 'MISSED',
      scheduledGap,
      transferWindow,
      requiredBuffer,
      margin,
      slack: margin,
      reserve,
      arrivingDelay,
      index,
      station,
      text,
    };
  }

  if (margin < reserve) {
    const text =
      margin < 0
        ? `Only ${transferWindow} min transfer window (${Math.abs(margin)} min short of your ${requiredBuffer} min buffer).`
        : `${transferWindow} min transfer window leaves only ${margin} min margin above your ${requiredBuffer} min buffer.`;
    return {
      level: 'HIGH RISK',
      scheduledGap,
      transferWindow,
      requiredBuffer,
      margin,
      slack: margin,
      reserve,
      arrivingDelay,
      index,
      station,
      text,
    };
  }

  if (margin < moderateMargin) {
    return {
      level: 'MODERATE',
      scheduledGap,
      transferWindow,
      requiredBuffer,
      margin,
      slack: margin,
      reserve,
      arrivingDelay,
      index,
      station,
      text: `${transferWindow} min transfer window leaves ${margin} min margin above your ${requiredBuffer} min buffer.`,
    };
  }

  return {
    level: 'LOW',
    scheduledGap,
    transferWindow,
    requiredBuffer,
    margin,
    slack: margin,
    reserve,
    arrivingDelay,
    index,
    station,
    text: `You have a ${transferWindow} min transfer window at ${station || 'the interchange'} (+${margin} min above your ${requiredBuffer} min buffer).`,
  };
}

/**
 * Evaluate every adjacent connection in a multi-leg journey.
 */
export function getJourneyRisks(journey, now = Date.now()) {
  const legs = Array.isArray(journey?.legs) ? journey.legs : [];
  if (legs.length < 2) return [];
  const results = [];
  for (let i = 0; i < legs.length - 1; i += 1) {
    const leg = legs[i];
    const next = legs[i + 1];
    results.push({
      ...getRisk(journey, i, now),
      fromLegIndex: i,
      toLegIndex: i + 1,
      fromTrain: leg?.train || '',
      toTrain: next?.train || '',
    });
  }
  return results;
}

/**
 * Identify the highest-risk connection in a journey (or return the single-leg result if < 2 legs).
 */
export function getHighestRiskConnection(journey, now = Date.now()) {
  const connections = getJourneyRisks(journey, now);
  if (connections.length === 0) {
    return { ...getRisk(journey, 0, now), worstIndex: 0, connectionCount: 0 };
  }

  let worst = connections[0];
  for (let i = 1; i < connections.length; i += 1) {
    const candidate = connections[i];
    const candidatePriority = RISK_PRIORITY[candidate.level] ?? 0;
    const worstPriority = RISK_PRIORITY[worst.level] ?? 0;
    if (candidatePriority > worstPriority) {
      worst = candidate;
      continue;
    }
    if (candidatePriority === worstPriority) {
      const candidateMargin = candidate.margin ?? Infinity;
      const worstMargin = worst.margin ?? Infinity;
      if (candidateMargin < worstMargin) {
        worst = candidate;
      }
    }
  }

  return {
    ...worst,
    worstIndex: worst.index,
    connectionCount: connections.length,
  };
}

/**
 * Build chronological timeline items for JourneyDashboard.
 */
export function buildTimeline(journey) {
  const legs = Array.isArray(journey?.legs) ? journey.legs : [];
  if (legs.length === 0) return [];

  const items = [];
  const firstLeg = legs[0];
  const firstDep = parseMinutesOfDay(firstLeg?.departure);
  items.push({
    id: `leg-${firstLeg?.id ?? 0}-dep`,
    time: firstDep === null ? '--:--' : formatMinutes(firstDep),
    tone: 'scheduled',
    title: `${firstLeg?.train || 'Train 1'} departs`,
    detail: `${firstLeg?.from || 'Origin'}${firstLeg?.platform ? ` · Platform ${firstLeg.platform}` : ''}`,
  });

  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    const next = legs[i + 1];
    const isFinal = i === legs.length - 1;
    const arrMin = parseMinutesOfDay(leg?.arrival);
    const delay = sanitizeDelay(leg?.delay);
    const connRisk = !isFinal ? getRisk(journey, i) : null;

    items.push({
      id: `leg-${leg?.id ?? i}-arr`,
      time: arrMin === null ? '--:--' : formatMinutes(arrMin),
      tone: delay > 0 || !isFinal ? 'scheduled' : '',
      title: isFinal ? 'Final arrival' : 'Scheduled arrival',
      detail: `${leg?.to || 'Destination'} · ${leg?.train || `Train ${i + 1}`}`,
    });

    if (delay > 0) {
      items.push({
        id: `leg-${leg?.id ?? i}-exp`,
        time: arrMin === null ? '--:--' : formatMinutes(arrMin + delay),
        tone: connRisk?.level === 'MISSED' ? 'missed' : 'expected',
        title: 'Expected arrival',
        detail: `${leg?.to || 'Destination'} · +${delay} min delay`,
      });
    }

    if (!isFinal && next) {
      const nextDep = parseMinutesOfDay(next?.departure);
      const tone =
        connRisk.level === 'MISSED'
          ? 'missed'
          : connRisk.level === 'HIGH RISK'
            ? 'expected'
            : '';

      let detail = next?.from || leg?.to || 'Interchange';
      if (connRisk.transferWindow === null) {
        detail = `${detail} · Schedule time unavailable`;
      } else if (connRisk.level === 'MISSED') {
        detail = `${detail} · Missed (${connRisk.transferWindow} min window)`;
      } else {
        const marginText = connRisk.margin >= 0 ? `+${connRisk.margin}` : `${connRisk.margin}`;
        detail = `${detail} · ${connRisk.transferWindow} min window (${marginText} min margin)`;
      }

      items.push({
        id: `conn-${leg?.id ?? i}-${next?.id ?? i + 1}`,
        time: nextDep === null ? '--:--' : formatMinutes(nextDep),
        tone,
        title: `Next departure · ${next?.train || `Train ${i + 2}`}${next.boardingDate ? " · " + next.boardingDate : ""}`,
        detail,
      });
    }
  }

  return items;
}

export const RISK_RANK = RISK_PRIORITY;
export const DEFAULT_NOTIFY_PREFS = { enabled: true, mode: 'smart', delaySurge: true, delayJumpMinutes: 10, cooldownMinutes: 10 };

export function getJourneyRiskSummary(journey, now = Date.now()) {
  const legs = journey?.legs || [];
  if (legs.length <= 1) {
    const single = getRisk(journey, 0, now);
    return { worst: single, connections: [] };
  }
  const connections = [];
  for (let i = 0; i < legs.length - 1; i++) {
    const r = getRisk(journey, i, now);
    connections.push({ index: i, fromLeg: legs[i], toLeg: legs[i + 1], station: legs[i + 1].from || legs[i].to, ...r });
  }
  const worst = [...connections].sort((a, b) => (RISK_RANK[b.level] ?? 0) - (RISK_RANK[a.level] ?? 0) || (a.slack ?? 999) - (b.slack ?? 999))[0];
  return { worst, connections };
}

export function getJourneySignature(journey) {
  const legs = (journey?.legs || []).map(l => `${l.train || ''}:${l.from || ''}->${l.to || ''}@${l.departure || ''}-${l.arrival || ''}`).join('|');
  return `${journey?.id || 'active'}::${legs}`;
}

export function snapshotRiskState(journey, now = Date.now()) {
  const summary = getJourneyRiskSummary(journey, now);
  const connections = {};
  for (const c of summary.connections) {
    const key = `${c.fromLeg.train || c.index}->${c.toLeg.train || c.index + 1}@${c.station}`;
    connections[key] = {
      level: c.level,
      delay: sanitizeDelay(c.fromLeg.delay),
      actual: c.transferWindow ?? c.actual ?? null,
      slack: c.slack,
      station: c.station,
      train: c.fromLeg.train || `Train ${c.index + 1}`,
      nextTrain: c.toLeg.train || `Train ${c.index + 2}`,
      nextDeparture: effectiveLegTime(c.toLeg, 'departure', now) || '--:--',
    };
  }
  return { journeyKey: getJourneySignature(journey), connections };
}

export function evaluateRiskNotifications({ journey, previousBaseline, prefs = DEFAULT_NOTIFY_PREFS, existingAlerts = [], now = Date.now() }) {
  const nextBaseline = snapshotRiskState(journey, now);
  if (!previousBaseline || previousBaseline.journeyKey !== nextBaseline.journeyKey) {
    return { nextBaseline, alerts: [] };
  }
  if (!prefs?.enabled) {
    return { nextBaseline, alerts: [] };
  }
  const cooldownMs = Math.max(1, Number(prefs.cooldownMinutes ?? 10)) * 60000;
  const emitted = [];
  for (const [connKey, next] of Object.entries(nextBaseline.connections)) {
    const prev = previousBaseline.connections?.[connKey];
    if (!prev) continue;
    const prevRank = RISK_RANK[prev.level] ?? 0;
    const nextRank = RISK_RANK[next.level] ?? 0;
    let candidate = null;
    if (nextRank > prevRank) {
      if (prefs.mode === 'critical' && next.level === 'MODERATE') continue;
      const kind = next.level === 'MISSED' ? 'missed' : next.level === 'HIGH RISK' ? 'high-risk' : 'moderate';
      const title = next.level === 'MISSED'
        ? `Missed connection at ${next.station}`
        : next.level === 'HIGH RISK'
          ? `High connection risk at ${next.station}`
          : `Tighter connection at ${next.station}`;
      const body = next.level === 'MISSED'
        ? `${next.train} (+${next.delay}m) arrives after ${next.nextTrain} departs (${next.nextDeparture}).`
        : next.actual === null
          ? `${next.level}: connection timing could not be verified.`
          : `${next.level}: only ${next.actual} min to change (buffer ${journey.buffer} min).`;
      candidate = { kind, level: next.level, previousLevel: prev.level, title, body };
    } else if (nextRank < prevRank) {
      if (prefs.mode === 'critical') continue;
      if (prevRank >= 2 || nextRank === 0) {
        candidate = {
          kind: 'recovered',
          level: next.level,
          previousLevel: prev.level,
          title: `Connection improved at ${next.station}`,
          body: next.actual === null
            ? `${prev.level} → ${next.level}.`
            : `${prev.level} → ${next.level}. You now have ${next.actual} min to change.`,
        };
      }
    } else if (prefs.delaySurge !== false) {
      const delta = next.delay - prev.delay;
      const threshold = nextRank >= 1 ? Number(prefs.delayJumpMinutes || 10) : 15;
      if (delta >= threshold) {
        candidate = {
          kind: 'delay-surge',
          level: next.level,
          previousLevel: prev.level,
          title: `Delay increased on ${next.train}`,
          body: next.actual === null
            ? `Delay rose from +${prev.delay}m to +${next.delay}m.`
            : `Delay rose from +${prev.delay}m to +${next.delay}m. ${next.actual <= 0 ? `Missed by ${Math.abs(next.actual)} min` : `${next.actual} min left at ${next.station}`}.`,
        };
      }
    }
    if (!candidate) continue;
    const dedupeKey = candidate.kind === 'delay-surge'
      ? `${nextBaseline.journeyKey}::${connKey}::${candidate.kind}::${Math.floor(next.delay / 10)}`
      : `${nextBaseline.journeyKey}::${connKey}::${candidate.kind}::${candidate.level}`;
    const recentlySent = existingAlerts.some(a => a.dedupeKey === dedupeKey && now - new Date(a.createdAt).getTime() < cooldownMs);
    if (recentlySent) continue;
    emitted.push({
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      dedupeKey,
      connKey,
      station: next.station,
      train: next.train,
      ...candidate,
      read: false,
      createdAt: new Date(now).toISOString(),
    });
  }
  return { nextBaseline, alerts: emitted };
}

export function mergeServerAlerts(existingAlerts = [], serverAlerts = [], cooldownMinutes = 10) {
  const existing = Array.isArray(existingAlerts) ? existingAlerts : [];
  const incoming = Array.isArray(serverAlerts) ? serverAlerts : [];
  const cooldownMs = Math.max(1, Number(cooldownMinutes || 10)) * 60000;

  const merged = existing.map(a => ({ ...a }));
  const byId = new Map(merged.filter(a => a?.id).map(a => [a.id, a]));

  for (const raw of incoming) {
    if (!raw) continue;
    const id = String(raw.id || '').trim();
    const dedupeKey = String(raw.dedupeKey || '').trim();
    const createdAt = raw.createdAt || new Date().toISOString();
    const createdMs = new Date(createdAt).getTime();
    const normalized = {
      id: id || `${createdAt}-${Math.random().toString(36).slice(2, 7)}`,
      dedupeKey,
      connKey: raw.connKey || '',
      station: raw.station || '',
      train: raw.train || '',
      kind: raw.kind || 'alert',
      level: raw.level || raw.status || 'HIGH RISK',
      title: String(raw.title || 'Connection update').replace(/^RailRelay:\s*/i, ''),
      body: String(raw.body || raw.message || ''),
      read: Boolean(raw.read),
      createdAt,
    };

    const existingById = id ? byId.get(id) : null;
    if (existingById) {
      existingById.read = Boolean(existingById.read || normalized.read);
      if (!existingById.body && normalized.body) existingById.body = normalized.body;
      if (!existingById.title && normalized.title) existingById.title = normalized.title;
      continue;
    }

    const dupByDedupe = dedupeKey
      ? merged.find(
          a =>
            a.dedupeKey === dedupeKey &&
            Number.isFinite(createdMs) &&
            Math.abs(createdMs - new Date(a.createdAt).getTime()) < cooldownMs
        )
      : null;

    if (dupByDedupe) {
      dupByDedupe.read = Boolean(dupByDedupe.read || normalized.read);
      continue;
    }

    merged.push(normalized);
    if (normalized.id) byId.set(normalized.id, normalized);
  }

  return merged
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 30);
}

export function summarizeAlerts(alerts = []){
 if(!Array.isArray(alerts)||!alerts.length){
  return { total: 0, unread: 0, critical: 0, moderate: 0, recovered: 0, headline: 'All quiet', text: 'No connection risk changes recorded yet.' };
 }
 const unread=alerts.filter(a=>!a.read).length;
 const critical=alerts.filter(a=>['MISSED','HIGH RISK','delay-surge'].includes(a.kind)||['MISSED','HIGH RISK'].includes(a.level)).length;
 const moderate=alerts.filter(a=>a.kind==='moderate'||a.level==='MODERATE').length;
 const recovered=alerts.filter(a=>a.kind==='recovered').length;
 const latest=alerts[0];
 const parts=[];
 if(critical)parts.push(`${critical} critical`);
 if(moderate)parts.push(`${moderate} moderate`);
 if(recovered)parts.push(`${recovered} improved`);
 const headline=critical>0
  ?`${critical} critical · ${alerts.length} total`
  :`${alerts.length} update${alerts.length===1?'':'s'} logged`;
 const text=`${parts.join(' · ')||'Logged updates'}. Latest: ${latest.title}.`;
 return { total: alerts.length, unread, critical, moderate, recovered, headline, text };
}

// Planner clocks are local to the boarding station. Advance the calendar only
// on scheduled rollovers, never because a live delay crosses midnight.
export function dateItinerary(journey) {
  const base = parseIsoDateDay(journey?.date);
  if (base === null || !journey?.legs?.length) return journey;
  const iso = day => new Date(day * MS_PER_DAY).toISOString().slice(0, 10);
  let day = base, previous = null;
  const legs = journey.legs.map(leg => {
    const dep = parseMinutesOfDay(leg.departure);
    const arr = parseMinutesOfDay(leg.arrival);
    if (dep === null || arr === null) return leg;
    if (previous !== null && dep < previous) day++;
    day = Math.max(day, parseIsoDateDay(leg.travelDate) ?? base);
    const departureDate = iso(day);
    const scheduledDay = day - base;
    day += Math.max(arr < dep ? 1 : 0, leg.rideDays || 0);
    day = Math.max(day,parseIsoDateDay(leg.routeArrivalDate) ?? day);
    previous = arr;
    return { ...leg, scheduledDay, boardingDate: departureDate, departureDate,
      journeyDate: departureDate, travelDate: departureDate, arrivalDate: iso(day) };
  });
  return { ...journey, legs };
}

export function repairItinerary(journey) {
  let legs = journey?.legs;
  if (legs?.some(l => datedClock.test(String(l.departure).trim()) || datedClock.test(String(l.arrival).trim()))) {
    legs = legs.map(l => {
      const ref = l.boardingDate || l.departureDate || l.travelDate || journey.date;
      const dep = splitStopTime(l.departure, ref);
      const arr = splitStopTime(l.arrival, dep.date || ref);
      return { ...l, departure: dep.time, arrival: arr.time,
        departureDate: dep.date || l.departureDate || ref,
        arrivalDate: arr.date || l.arrivalDate };
    });
    journey = { ...journey, legs };
  }
  return legs?.length > 1 && legs.every(l => l.travelDate && !l.journeyDate && l.scheduledDay === 0)
    ? dateItinerary(journey) : journey;
}
