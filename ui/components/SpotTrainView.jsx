import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, LocateFixed, Menu, RefreshCw, Search, TrainFront, TriangleAlert } from 'lucide-react';
import LiveTrackView from './LiveTrackView.jsx';
import { apiErrorMessage, apiFetch } from '../services/api.js';
import { extractCoachPositionText, getStopCode, getStopName } from '../domain/liveTrack.js';
import { cancelDeviceNotification, NOTIFICATION_CHANNELS, scheduleDeviceNotification, shareContent } from '../platform/native.js';

const LIVE_POLL_MS = 5 * 60 * 1000;

function parseClockMinutes(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = String(value).trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return { hours, minutes, totalMinutes: hours * 60 + minutes };
}

function parseIsoDateParts(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return null;
  return { year, month, day };
}

function hhmm(value) {
  const m = String(value || '').match(/(\d{1,2}:\d{2})/);
  if (!m) return '00:00';
  const [h, min] = m[1].split(':');
  return `${h.padStart(2, '0')}:${min}`;
}

function getAlarmNotificationId(train, stopCode) {
  const key = `${train}-${stopCode}`;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
  }
  return ((hash >>> 0) % 2147483647) + 1;
}

function resolveAlarmEtaDate({ eta, stop, route = [], stopIndex = -1, journeyDate = '' }) {
  if (typeof eta !== 'string' || !eta.trim()) return null;
  const rawEta = eta.trim();
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}/.test(rawEta)) {
    const parsed = new Date(rawEta);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const etaClock = parseClockMinutes(rawEta);
  if (!etaClock) return null;
  const explicitStopDate = parseIsoDateParts(stop?.date || stop?.arrivalDate);
  if (explicitStopDate) {
    return new Date(explicitStopDate.year, explicitStopDate.month - 1, explicitStopDate.day, etaClock.hours, etaClock.minutes, 0, 0);
  }
  const baseDate = parseIsoDateParts(journeyDate) || parseIsoDateParts(new Date().toISOString().slice(0, 10));
  let dayOffset = 0;
  const startDay = Number(route[0]?.day);
  const stopDay = Number(stop?.day);
  if (stop?.day != null && Number.isFinite(stopDay)) {
    dayOffset = Number.isFinite(startDay) ? Math.max(0, stopDay - startDay) : Math.max(0, stopDay - 1);
  } else if (route.length > 0) {
    const targetIdx = stopIndex >= 0 ? stopIndex : route.length - 1;
    let prevMins = null;
    for (let i = 0; i <= targetIdx && i < route.length; i += 1) {
      const s = route[i];
      const candidates =
        i === 0
          ? [s?.scheduledDeparture || s?.expectedDeparture || s?.scheduledArrival || s?.expectedArrival]
          : i === targetIdx
            ? [s?.scheduledArrival || rawEta]
            : [s?.scheduledArrival || s?.expectedArrival, s?.scheduledDeparture || s?.expectedDeparture];
      for (const candidate of candidates) {
        const parsed = parseClockMinutes(candidate);
        if (!parsed) continue;
        if (prevMins !== null && parsed.totalMinutes < prevMins) dayOffset += 1;
        prevMins = parsed.totalMinutes;
      }
    }
  }
  if (stop?.expectedArrival && rawEta === stop.expectedArrival.trim() && stop?.scheduledArrival) {
    const schedClock = parseClockMinutes(stop.scheduledArrival);
    if (schedClock && etaClock.totalMinutes < schedClock.totalMinutes) {
      dayOffset += 1;
    }
  }
  return new Date(baseDate.year, baseDate.month - 1, baseDate.day + dayOffset, etaClock.hours, etaClock.minutes, 0, 0);
}

export default function SpotTrainView({
  initialTrain = '',
  activeJourney = null,
  onBack,
  onOpenMenu,
  onSave,
  onNotify = () => {},
}) {
  const [input, setInput] = useState(initialTrain || '');
  const [selected, setSelected] = useState('');
  const [showingPicker, setShowingPicker] = useState(!String(initialTrain || '').trim());
  const [live, setLive] = useState(null);
  const [schedule, setSchedule] = useState(null);
  const [coachText, setCoachText] = useState('');
  const [loading, setLoading] = useState(Boolean(String(initialTrain || '').trim()));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [alarmStop, setAlarmStop] = useState('');
  const [alarmMinutes, setAlarmMinutes] = useState(15);
  const [alarmArmed, setAlarmArmed] = useState(false);
  const loadSeqRef = useRef(0);
  const loadedTrainRef = useRef('');
  const activeTrainFromJourney = activeJourney?.legs?.[0]?.train || '';
  const today = new Date().toISOString().slice(0, 10);

  const loadTrain = useCallback(async trainRaw => {
    const train = String(trainRaw || '').trim();
    if (!train) return;
    const seq = ++loadSeqRef.current;
    const isCurrent = () => loadSeqRef.current === seq;
    loadedTrainRef.current = train;

    setSelected(train);
    setInput(train);
    setShowingPicker(false);
    setLive(null);
    setSchedule(null);
    setCoachText('');
    setAlarmStop('');
    setAlarmArmed(false);
    setLoading(true);
    setError('');

    try {
      const [lr, sr] = await Promise.all([
        apiFetch(`/api/trains/${encodeURIComponent(train)}/live`).then(async r => ({
          ok: r.ok,
          status: r.status,
          body: await r.json().catch(() => ({})),
        })),
        apiFetch(`/api/trains/${encodeURIComponent(train)}/schedule`).then(async r => ({
          ok: r.ok,
          status: r.status,
          body: await r.json().catch(() => ({})),
        })),
      ]);
      if (!isCurrent()) return;

      const liveData = lr.ok ? (lr.body.data ?? lr.body) : null;
      const schedData = sr.ok ? (sr.body.data ?? sr.body) : null;
      setLive(liveData);
      setSchedule(schedData);

      if (!lr.ok && !sr.ok) {
        setError(apiErrorMessage(lr.body, lr.status) || apiErrorMessage(sr.body, sr.status) || 'Could not load train details.');
        setShowingPicker(true);
        return;
      }
      if (!lr.ok) {
        onNotify(`${apiErrorMessage(lr.body, lr.status)} Showing scheduled timetable.`);
      }

      // Silently probe coach composition; keep Coaches button hidden unless real data is returned.
      apiFetch(`/api/trains/${encodeURIComponent(train)}/coaches`)
        .then(async r => (r.ok ? r.json().catch(() => null) : null))
        .then(body => {
          if (!isCurrent()) return;
          const text = extractCoachPositionText(body);
          setCoachText(text);
        })
        .catch(() => {
          if (isCurrent()) setCoachText('');
        });
    } catch (e) {
      if (!isCurrent()) return;
      setError(e?.message || 'Could not load live train status.');
      setShowingPicker(true);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [onNotify]);

  // Load initialTrain immediately on mount or whenever a new train is passed in.
  useEffect(() => {
    const trimmed = String(initialTrain || '').trim();
    if (!trimmed) {
      if (!loadedTrainRef.current) setShowingPicker(true);
      return;
    }
    if (trimmed !== loadedTrainRef.current) {
      loadTrain(trimmed);
    }
  }, [initialTrain, loadTrain]);

  // Periodically refresh live status while visible.
  useEffect(() => {
    if (!selected || showingPicker) return undefined;
    const id = setInterval(async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const r = await apiFetch(`/api/trains/${encodeURIComponent(selected)}/live?authoritative=true`);
        const j = await r.json().catch(() => ({}));
        if (r.ok) setLive(j.data ?? j);
      } catch {}
    }, LIVE_POLL_MS);
    return () => clearInterval(id);
  }, [selected, showingPicker]);

  const detail = live || schedule;
  const route = live?.route || schedule?.route || [];

  useEffect(() => {
    if (!alarmStop && route.length) {
      setAlarmStop(getStopCode(route[route.length - 1]) || '');
    }
  }, [route, alarmStop]);

  useEffect(() => {
    setAlarmArmed(false);
  }, [selected, alarmStop, alarmMinutes]);

  const refreshLive = async () => {
    if (!selected) return;
    setRefreshing(true);
    try {
      const r = await apiFetch(`/api/trains/${encodeURIComponent(selected)}/live?authoritative=true`);
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(apiErrorMessage(body, r.status));
      setLive(body.data ?? body);
      onNotify('Live train status updated.');
    } catch (e) {
      onNotify(e?.message || 'Could not refresh live status.');
    } finally {
      setRefreshing(false);
    }
  };

  const handleShare = async () => {
    if (!selected) return;
    const url = new URL(location.href);
    url.searchParams.set('train', selected);
    try {
      await shareContent({
        title: `Train ${selected} on RailRelay`,
        text: `Track live status for train ${selected} on RailRelay`,
        url: url.toString(),
      });
      onNotify('Train link shared.');
    } catch (e) {
      onNotify(e?.message || 'Could not share train status.');
    }
  };

  const handleAlarm = async () => {
    if (!alarmStop) return onNotify('Choose a stop for the reminder.');
    const stopIndex = route.findIndex(s => getStopCode(s) === alarmStop);
    const stop = stopIndex >= 0 ? route[stopIndex] : null;
    const eta = stop?.expectedArrival || stop?.scheduledArrival || stop?.arrival;
    if (!stop || !eta) return onNotify('No arrival estimate is available for this stop yet.');
    const etaDate = resolveAlarmEtaDate({ eta, stop, route, stopIndex, journeyDate: live?.startDate || today });
    if (!etaDate) return onNotify('No valid arrival estimate is available for this stop yet.');
    const at = new Date(etaDate.getTime() - alarmMinutes * 60000);
    try {
      await scheduleDeviceNotification({
        id: getAlarmNotificationId(selected, alarmStop),
        title: 'Your train is approaching',
        body: `${getStopName(stop)} is about ${alarmMinutes} minutes away.`,
        at,
        channelId: NOTIFICATION_CHANNELS.STATION_ALARMS,
        extra: {
          kind: 'station-alarm',
          targetTab: 'spot',
          mode: 'track',
          train: selected,
          stopCode: alarmStop,
          stopName: getStopName(stop),
        },
      });
      setAlarmArmed(true);
      onNotify(`Reminder set for ${getStopName(stop)} (${alarmMinutes}m before).`);
    } catch (e) {
      onNotify(e?.message || 'Could not schedule reminder.');
    }
  };

  const handleCancelAlarm = async () => {
    if (!selected || !alarmStop) return;
    const stop = route.find(s => getStopCode(s) === alarmStop);
    try {
      await cancelDeviceNotification(getAlarmNotificationId(selected, alarmStop));
      setAlarmArmed(false);
      onNotify(stop ? `Reminder cancelled for ${getStopName(stop)}.` : 'Reminder cancelled.');
    } catch (e) {
      onNotify(e?.message || 'Could not cancel reminder.');
    }
  };

  const handleSaveTrip = () => {
    if (!detail || route.length < 2) return;
    const first = route[0];
    const last = route[route.length - 1];
    onSave?.({
      source: getStopName(first),
      destination: getStopName(last),
      date: live?.startDate || today,
      legs: [{
        id: Date.now(),
        from: getStopName(first),
        fromCode: getStopCode(first),
        stationFromCode: getStopCode(first),
        to: getStopName(last),
        toCode: getStopCode(last),
        stationToCode: getStopCode(last),
        operator: detail.train?.type || 'Indian Railways',
        train: live?.trainNumber || detail.train?.number || selected,
        trainName: live?.trainName || detail.train?.name || '',
        departure: hhmm(first.scheduledDeparture || first.expectedDeparture || first.departure),
        arrival: hhmm(last.scheduledArrival || last.expectedArrival || last.arrival),
        delay: Number(live?.delayMinutes || 0),
        platform: last.platform || first.platform || '',
      }],
    });
  };

  const submit = e => {
    e.preventDefault();
    loadTrain(input);
  };

  if (loading && !detail && !showingPicker) {
    return (
      <div className="spot-page spot-picker-page">
        <header className="spot-picker-top">
          <button type="button" className="wimt-nav-btn" onClick={onBack} aria-label="Go back">
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
          <span className="wimt-nav-kicker">
            <LocateFixed size={14} aria-hidden="true" />
            Spot Train
          </span>
          <button type="button" className="wimt-nav-btn" onClick={onOpenMenu} aria-label="Open menu">
            <Menu size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="spot-picker-body">
          <div className="spot-picker-card spot-loading-card" role="status" aria-live="polite">
            <span className="spot-picker-eyebrow">LIVE RUNNING STATUS</span>
            <div className="spot-loading-spinner">
              <RefreshCw size={24} className="spin" aria-hidden="true" />
            </div>
            <h1>Train {selected || input || initialTrain}</h1>
            <p>Fetching live running status and route stops…</p>
          </div>
        </div>
      </div>
    );
  }

  if (showingPicker || !detail) {
    return (
      <div className="spot-page spot-picker-page">
        <header className="spot-picker-top">
          <button type="button" className="wimt-nav-btn" onClick={onBack} aria-label="Go back">
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
          <span className="wimt-nav-kicker">
            <LocateFixed size={14} aria-hidden="true" />
            Spot Train
          </span>
          <button type="button" className="wimt-nav-btn" onClick={onOpenMenu} aria-label="Open menu">
            <Menu size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="spot-picker-body">
          <div className="spot-picker-card">
            <span className="spot-picker-eyebrow">LIVE WINTER RAIL TRACKER</span>
            <h1>Where is your<br />train right now?</h1>
            <p>Enter a train number for a full-screen live route timeline with optional in-train GPS matching and automatic API fallback.</p>

            <form className="spot-picker-form" onSubmit={submit}>
              <label className="sr-only" htmlFor="spot-train-input">Train number</label>
              <div className="spot-input-wrap">
                <Search size={18} aria-hidden="true" />
                <input
                  id="spot-train-input"
                  inputMode="numeric"
                  placeholder="Enter train number (e.g. 33812 or 12919)"
                  value={input}
                  onChange={e => {
                    setInput(e.target.value.replace(/[^0-9A-Za-z\s_/-]/g, '').slice(0, 20));
                    if (error) setError('');
                  }}
                  autoComplete="off"
                />
              </div>
              <button type="submit" className="spot-submit-btn" disabled={loading || !input.trim()}>
                {loading ? <RefreshCw size={16} className="spin" aria-hidden="true" /> : <LocateFixed size={16} aria-hidden="true" />}
                {loading ? 'Loading live status…' : 'Spot train live'}
              </button>
            </form>

            {error && (
              <div className="spot-error" role="alert">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            {activeTrainFromJourney && (
              <button
                type="button"
                className="spot-quick-chip"
                onClick={() => loadTrain(activeTrainFromJourney)}
                disabled={loading}
              >
                <span className="spot-quick-icon"><TrainFront size={16} aria-hidden="true" /></span>
                <span>
                  <b>Spot active train {activeTrainFromJourney}</b>
                  <small>{activeJourney.source} → {activeJourney.destination}</small>
                </span>
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            )}

            {detail && selected && (
              <button
                type="button"
                className="spot-resume-btn"
                onClick={() => setShowingPicker(false)}
              >
                Back to {selected} · {live?.trainName || detail.train?.name || 'Live track'}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="spot-page">
      <LiveTrackView
        fullScreen
        selected={selected}
        live={live}
        schedule={schedule}
        date={today}
        refreshing={refreshing}
        onRefresh={refreshLive}
        onBack={onBack}
        onChangeTrain={() => {
          setError('');
          setShowingPicker(true);
        }}
        onOpenMenu={onOpenMenu}
        onTrackOnDashboard={handleSaveTrip}
        onShare={handleShare}
        coachText={coachText}
        alarmStop={alarmStop}
        setAlarmStop={setAlarmStop}
        alarmMinutes={alarmMinutes}
        setAlarmMinutes={setAlarmMinutes}
        alarmArmed={alarmArmed}
        onSetAlarm={handleAlarm}
        onCancelAlarm={handleCancelAlarm}
      />
    </div>
  );
}
