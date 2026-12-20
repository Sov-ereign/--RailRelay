import { istToday, runDateISO, runningWeekdays, weekdays } from '../domain/runDate.js';
import TrainInput from './TrainInput.jsx';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, LocateFixed, RefreshCw, Search, TrainFront, TriangleAlert } from 'lucide-react';
import LiveTrackView from './LiveTrackView.jsx';
import { apiErrorMessage, apiFetch } from '../services/api.js';
import { extractCoachPositionText, getStopCode, getStopName, resolveCoachBoardingStation } from '../domain/liveTrack.js';
import { shareContent } from '../platform/native.js';
import { usePersistentState } from '../hooks/usePersistentState.js';
import {
  armTrainAlarm,
  cancelTrainAlarm,
  DEFAULT_ALARM_LEAD,
  formatClockLabel,
  getArmedAlarm,
  getTrainAlarmSnapshot,
  pickDefaultAlarmStop,
  playAlarmSound,
  stopAlarmSound,
  subscribeTrainAlarms,
} from '../services/trainAlarm.js';

const LIVE_POLL_MS = 5 * 60 * 1000;
export const SPOT_HISTORY_KEY = 'railrelay-spot-history';
export const MAX_SPOT_HISTORY = 5;

export function recordSpotHistory(history, entry) {
  const train = String(entry?.train || '').trim();
  if (!train) return Array.isArray(history) ? history.slice(0, MAX_SPOT_HISTORY) : [];
  const list = Array.isArray(history) ? history : [];
  const key = train.toUpperCase();
  const next = {
    train,
    trainName: String(entry?.trainName || '').trim(),
    from: String(entry?.from || '').trim(),
    to: String(entry?.to || '').trim(),
    spottedAt: entry?.spottedAt || new Date().toISOString(),
  };
  return [next, ...list.filter(item => String(item?.train || '').trim().toUpperCase() !== key)].slice(0, MAX_SPOT_HISTORY);
}

export function removeSpotHistoryItem(history, train) {
  const key = String(train || '').trim().toUpperCase();
  if (!Array.isArray(history)) return [];
  return history.filter(item => String(item?.train || '').trim().toUpperCase() !== key);
}

export function probeCoachComposition({
  train,
  date,
  activeJourney = null,
  liveData = null,
  schedData = null,
  fetchImpl = apiFetch,
  isCurrent = () => true,
  onCoachText = () => {},
}) {
  const boardingStation = resolveCoachBoardingStation({
    train,
    activeJourney,
    liveData,
    schedData,
  });
  if (!boardingStation) return null;

  const coachParams = new URLSearchParams({
    date: date || istToday(),
    boardingStation,
  });
  return fetchImpl(`/api/trains/${encodeURIComponent(train)}/coaches?${coachParams}`)
    .then(async r => (r.ok ? r.json().catch(() => null) : null))
    .then(body => {
      if (!isCurrent()) return '';
      const text = extractCoachPositionText(body);
      onCoachText(text);
      return text;
    })
    .catch(() => {
      if (isCurrent()) onCoachText('');
      return '';
    });
}

function hhmm(value) {
  const m = String(value || '').match(/(\d{1,2}:\d{2})/);
  if (!m) return '00:00';
  const [h, min] = m[1].split(':');
  return `${h.padStart(2, '0')}:${min}`;
}

export default function SpotTrainView({
  inline = false,
  initialTrain = '',
  initialDate = '',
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
  const [alarmMinutes, setAlarmMinutes] = useState(DEFAULT_ALARM_LEAD);
  const [alarmState, setAlarmState] = useState(() => getTrainAlarmSnapshot());
  const [, setSpotHistory] = usePersistentState(SPOT_HISTORY_KEY, []);
  const loadSeqRef = useRef(0);
  const loadedTrainRef = useRef('');
  const activeJourneyRef = useRef(activeJourney);
  activeJourneyRef.current = activeJourney;
  const activeTrainFromJourney = activeJourney?.legs?.[0]?.train || '';
  const [runDate, setRunDate] = useState(istToday);
  useEffect(() => () => { loadSeqRef.current++; loadedTrainRef.current = ''; }, []);

  const loadTrain = useCallback(async (trainRaw, requested = '', fresh = false) => {
    const train = String(trainRaw || '').trim();
    if (!train) return;
    const seq = ++loadSeqRef.current;
    const isCurrent = () => loadSeqRef.current === seq;
    const switching = Boolean(requested) && loadedTrainRef.current === train;
    loadedTrainRef.current = train;
    if (!switching) {
      setSelected(train);
      setInput(train);
      setShowingPicker(false);
      setLive(null);
      setSchedule(null);
    }
    setRefreshing(fresh);
    setLoading(!fresh);
    setError('');
    const future = requested && requested > istToday();
    const read = async (endpoint, date = requested) => {
      const params = new URLSearchParams();
      if (date) params.set('date', date);
      if (fresh && endpoint === 'live') params.set('authoritative', 'true');
      const url = `/api/trains/${encodeURIComponent(train)}/${endpoint}`;
      const response = await apiFetch(params.size ? url + '?' + params : url);
      const body = await response.json();
      if (!response.ok) throw new Error(apiErrorMessage(body, response.status));
      return body.data ?? body;
    };
    try {
      const [lr, sr] = await Promise.allSettled([future ? null : read('live'), read('schedule')]);
      if (!isCurrent()) return;
      const liveData = lr.value?.route?.length ? lr.value : null;
      const schedData = sr.value;
      const date = requested || runDateISO(lr.value?.startDate) || istToday();
      let timetable = schedData;
      if (!liveData && !schedData?.daysOfRun && requested) {
        timetable = await read('schedule', '').catch(() => null);
        if (!isCurrent()) return;
      }
      const days = runningWeekdays(timetable?.daysOfRun);
      const weekday = weekdays[(new Date(date).getUTCDay()+6)%7];
      if (!liveData && days.length && !days.includes(weekday) && !(requested && schedData?.route?.length)) {
        setRunDate(date);
        setLive(null);
        setSchedule({ ...timetable, route: [], noRun: true });
        setCoachText('');
        setAlarmStop('');
        return;
      }
      if (!liveData && !schedData?.route?.length) {
        if (lr.value && !lr.value.isLive) {
          const date = requested || runDateISO(lr.value.startDate) || istToday();
          throw new Error(`NTES has no route for train ${train} starting on ${date}. Check the departure date at the origin station.${switching ? ' The previous date is still shown.' : ''}`);
        }
        throw new Error(switching ? 'No timetable available for this start date. The previous date is still shown.'
          : lr.reason?.message || sr.reason?.message || 'Could not load this train.');
      }
      const actual = runDateISO(liveData?.startDate);
      if (requested && actual && actual !== requested) throw new Error('A different train run was returned. The previous date is still shown.');
      setRunDate(actual || requested || istToday());
      setLive(liveData || null);
      setSchedule(schedData || null);
      setCoachText('');
      if (!inline) {
        const loadedRoute = liveData?.route || schedData?.route || [];
        const firstStop = loadedRoute[0];
        const lastStop = loadedRoute[loadedRoute.length - 1];
        const resolvedTrain = String(liveData?.trainNumber || schedData?.train?.number || train).trim();
        const resolvedName = String(liveData?.trainName || schedData?.trainName || schedData?.train?.name || '').trim();
        setSpotHistory(prev => recordSpotHistory(prev, {
          train: resolvedTrain,
          trainName: resolvedName,
          from: firstStop ? getStopName(firstStop) : '',
          to: lastStop && loadedRoute.length > 1 ? getStopName(lastStop) : '',
        }));
      }
      if (!fresh) setAlarmStop('');
      if (!future && !liveData) setError('Live data unavailable for this date. Showing the timetable.');
      if (future) return;

      // Silently probe coach composition only when a valid boarding station code is known;
      // keep Coaches button hidden unless real data is returned.
      probeCoachComposition({
        train,
        date: actual || requested || istToday(),
        activeJourney: activeJourneyRef.current,
        liveData,
        schedData,
        isCurrent,
        onCoachText: setCoachText,
      });
    } catch (e) {
      if (!isCurrent()) return;
      setError(e?.message || 'Could not load live train status.');
      if (!switching) setShowingPicker(true);
    } finally {
      if (isCurrent()) { setLoading(false); setRefreshing(false); }
    }
  }, [inline, setSpotHistory]);

  // Load initialTrain immediately on mount or whenever a new train is passed in.
  useEffect(() => {
    const trimmed = String(initialTrain || '').trim();
    if (!trimmed) {
      loadedTrainRef.current = '';
      setShowingPicker(true);
      return;
    }
    if (trimmed !== loadedTrainRef.current) {
      loadTrain(trimmed, initialDate);
    }
  }, [initialTrain, initialDate, loadTrain]);

  // Periodically refresh live status while visible.
  useEffect(() => {
    if (schedule?.noRun || !selected || showingPicker || loading || refreshing || live?.arrivedDestination) return undefined;
    const seq = loadSeqRef.current;
    const id = setInterval(async () => {
      if (document.visibilityState !== 'visible' || runDate > istToday()) return;
      try {
        const r = await apiFetch(`/api/trains/${encodeURIComponent(selected)}/live?date=${runDate}`);
        const j = await r.json().catch(() => ({}));
        const data = j.data ?? j;
        if (r.ok && data.route?.length && seq === loadSeqRef.current && runDateISO(data.startDate) === runDate) {
          setLive(data);
          setError('');
        }
      } catch {}
    }, LIVE_POLL_MS);
    return () => clearInterval(id);
  }, [selected, showingPicker, runDate, loading, refreshing, live?.arrivedDestination, schedule?.noRun]);

  const detail = live || schedule;
  const route = live?.route || schedule?.route || [];

  useEffect(() => subscribeTrainAlarms(setAlarmState), []);

  useEffect(() => {
    if (!route.length) return;
    if (!alarmStop || !route.some(s => getStopCode(s) === alarmStop)) {
      setAlarmStop(pickDefaultAlarmStop(route, { train: selected, activeJourney }));
    }
  }, [route, alarmStop, selected, activeJourney]);

  const armedAlarm = getArmedAlarm(selected, alarmStop);
  const alarmArmed = Boolean(armedAlarm && Number(armedAlarm.minutesBefore) === Number(alarmMinutes));

  const refreshLive = () => loadTrain(selected, runDate, true);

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
    if (!alarmStop) return onNotify('Choose a destination or intermediate stop for the alarm.');
    const stopIndex = route.findIndex(s => getStopCode(s) === alarmStop);
    const stop = stopIndex >= 0 ? route[stopIndex] : null;
    try {
      const scheduled = await armTrainAlarm({
        train: selected,
        trainName: live?.trainName || detail?.train?.name || '',
        stop,
        route,
        stopIndex,
        journeyDate: runDate,
        minutesBefore: alarmMinutes,
        targetTab: 'spot',
      });
      onNotify(
        `Alarm set for ${getStopName(stop)} · rings at ${formatClockLabel(scheduled.triggerAtMs)} (${alarmMinutes}m before).`
      );
    } catch (e) {
      onNotify(e?.message || 'Could not schedule alarm.');
    }
  };

  const handleCancelAlarm = async () => {
    if (!selected || !alarmStop) return;
    const stop = route.find(s => getStopCode(s) === alarmStop);
    try {
      await cancelTrainAlarm({ train: selected, stopCode: alarmStop });
      onNotify(stop ? `Alarm cancelled for ${getStopName(stop)}.` : 'Alarm cancelled.');
    } catch (e) {
      onNotify(e?.message || 'Could not cancel alarm.');
    }
  };

  const handleTestSound = async () => {
    if (alarmState.previewPlaying) {
      stopAlarmSound();
      return;
    }
    const res = await playAlarmSound({ preview: true });
    if (!res?.started) {
      onNotify('Audio playback was blocked by browser — tap once on the page and check device volume.');
    }
  };

  const handleSaveTrip = () => {
    if (!detail || route.length < 2) return;
    const first = route[0];
    const last = route[route.length - 1];
    onSave?.({
      source: getStopName(first),
      destination: getStopName(last),
      date: runDate,
      legs: [{
        id: Date.now(),
        boardingDate: runDate,
        journeyDate: runDate,
        departureDate: runDate,
        from: getStopName(first),
        fromCode: getStopCode(first),
        stationFromCode: getStopCode(first),
        to: getStopName(last),
        toCode: getStopCode(last),
        stationToCode: getStopCode(last),
        operator: detail.train?.type || 'Indian Railways',
        train: live?.trainNumber || detail.train?.number || selected,
        trainName: live?.trainName || detail.trainName || detail.train?.name || '',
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

  if (inline && !detail) {
    return error ? <div className="api-error" role="alert">{error}</div>
      : <div className="loading-state" role="status">Loading train {initialTrain}…</div>;
  }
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
          <span aria-hidden="true" />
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
          <span aria-hidden="true" />
        </header>

        <div className="spot-picker-body">
          <div className="spot-picker-card">
            <span className="spot-picker-eyebrow">LIVE WINTER RAIL TRACKER</span>
            <h1>Where is your<br />train right now?</h1>
            <p>Search by train name or number for a full-screen live route timeline with optional in-train GPS matching and automatic API fallback.</p>

            <form className="spot-picker-form" onSubmit={submit}>
              <label className="sr-only" htmlFor="spot-train-input">Train name or number</label>
              <div className="spot-input-wrap">
                <Search size={18} aria-hidden="true" />
                <TrainInput id="spot-train-input" placeholder="Train name or number" value={input}
                  onValue={value => { setInput(value); if (error) setError(''); }}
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
                Back to {selected} · {live?.trainName || detail.trainName || detail.train?.name || 'Live track'}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={inline ? "spot-inline" : "spot-page"}>
      <LiveTrackView
        fullScreen={!inline}
        selected={selected}
        live={live}
        schedule={schedule}
        key={selected + runDate}
        date={runDate}
        onDateChange={value => loadTrain(selected, value)}
        dateError={error}
        dateLoading={loading}
        refreshing={refreshing || loading}
        onRefresh={refreshLive}
        onBack={onBack}
        onChangeTrain={() => {
          loadSeqRef.current++;
          setLoading(false);
          setRefreshing(false);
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
        armedAlarm={armedAlarm}
        previewPlaying={alarmState.previewPlaying}
        onTestSound={handleTestSound}
        onSetAlarm={handleAlarm}
        onCancelAlarm={handleCancelAlarm}
      />
    </div>
  );
}
