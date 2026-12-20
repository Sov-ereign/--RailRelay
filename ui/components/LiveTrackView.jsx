import { runningWeekdays, weekdays } from '../domain/runDate.js';
import RunDatePicker from './RunDatePicker.jsx';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Bell,
  CalendarDays,
  ChevronRight,
  Compass,
  LocateFixed,
  MapPin,
  Menu,
  RefreshCw,
  Search,
  Share2,
  TrainFront,
  TriangleAlert,
  Volume2,
} from 'lucide-react';
import {
  buildStationDirectionsUrl,
  extractStopCoords,
  formatClock12,
  formatJourneyDateChip,
  formatRelativeTime,
  getStopCode,
  getStopName,
  matchGpsToRoute,
  resolveApiPosition,
} from '../domain/liveTrack.js';
import { authenticatedApiFetch } from '../services/api.js';
import { formatDistance, watchCoordinates } from '../services/location.js';
import {
  ALARM_LEADS,
  formatClockLabel,
  getStopArrivalCandidate,
  playAlarmSound,
  stopAlarmSound,
} from '../services/trainAlarm.js';

export function createStationCoordsState(activeTrain = '') {
  return {
    fetchedFor: '',
    inFlightFor: '',
    activeTrain,
    mounted: true,
  };
}

/**
 * Fetch missing station coordinates once per train while preventing duplicate
 * concurrent requests, preserving in-flight results across effect re-invocations
 * for the same train (e.g. StrictMode or route.length updates), ignoring stale
 * responses after unmount or train changes, and allowing retries after failures.
 */
export async function loadMissingStationCoords({
  train,
  stations,
  state,
  fetchImpl = authenticatedApiFetch,
  onStart,
  onSuccess,
  onFinish,
  isCancelled = () => false,
}) {
  if (!train || !Array.isArray(stations) || !stations.length) return { status: 'skipped' };
  if (!state?.mounted || isCancelled()) return { status: 'cancelled' };
  if (state.activeTrain && state.activeTrain !== train) return { status: 'stale' };
  if (state.fetchedFor === train) return { status: 'cached' };
  if (state.inFlightFor === train) return { status: 'in-flight' };

  state.activeTrain = train;
  state.inFlightFor = train;

  const isStillOwner = () =>
    Boolean(state.mounted) &&
    state.activeTrain === train &&
    !isCancelled();

  onStart?.();
  try {
    const response = await fetchImpl('/api/stations/coordinates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trainNumber: train, stations }),
    });
    if (!response || !response.ok) {
      if (state.inFlightFor === train) state.inFlightFor = '';
      return { status: 'error', httpStatus: response?.status ?? 0 };
    }
    const body = await response.json().catch(() => null);
    if (!body || typeof body.coords !== 'object' || body.coords === null) {
      if (state.inFlightFor === train) state.inFlightFor = '';
      return { status: 'error', httpStatus: response.status };
    }
    const apply = isStillOwner() && state.inFlightFor === train;
    if (state.inFlightFor === train) state.inFlightFor = '';
    if (apply) {
      state.fetchedFor = train;
      onSuccess?.(body.coords);
      return { status: 'success', coords: body.coords };
    }
    return { status: 'cancelled' };
  } catch {
    if (state.inFlightFor === train) state.inFlightFor = '';
    return { status: 'error', httpStatus: 0 };
  } finally {
    if (isStillOwner()) onFinish?.();
  }
}

export default function LiveTrackView({
  selected,
  live,
  schedule,
  date,
  onDateChange, dateLoading, dateError,
  refreshing = false,
  onRefresh,
  onBack,
  onChangeTrain,
  onOpenMenu,
  onTrackOnDashboard,
  onShare,
  coachText = '',
  alarmStop,
  setAlarmStop,
  alarmMinutes,
  setAlarmMinutes,
  alarmArmed,
  armedAlarm = null,
  previewPlaying = false,
  onTestSound,
  onSetAlarm,
  onCancelAlarm,
  panelRef,
  fullScreen = false,
}) {
  const [gpsEnabled, setGpsEnabled] = useState(false);
  const [gpsLocating, setGpsLocating] = useState(false);
  const [gpsPosition, setGpsPosition] = useState(null);
  const [gpsError, setGpsError] = useState('');
  const [coordsByCode, setCoordsByCode] = useState({});
  const [coordsLoading, setCoordsLoading] = useState(false);
  const [alarmOpen, setAlarmOpen] = useState(false);
  const [coachesOpen, setCoachesOpen] = useState(false);
  const [expandedStopKey, setExpandedStopKey] = useState('');
  const [expandedIntermediates, setExpandedIntermediates] = useState({});
  const [nowTick, setNowTick] = useState(() => Date.now());
  const stopWatchRef = useRef(null);
  const markerRef = useRef(null);
  const autoScrolledKeyRef = useRef('');
  const coordsLoadStateRef = useRef(createStationCoordsState());

  const noRun = schedule?.noRun;
  const days = runningWeekdays(schedule?.daysOfRun);
  const detail = live || schedule;
  const route = live?.route || schedule?.route || [];
  const lastStop = route.length ? route[route.length - 1] : null;
  const firstStop = route.length ? route[0] : null;
  const displayDate = onDateChange ? date : live?.startDate || date;
  const hasCoaches = Boolean(coachText && coachText.trim());

  // Keep relative "Updated X ago" fresh while viewing live status.
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 30000);
    return () => clearInterval(id);
  }, []);

  // Track actual mount/unmount lifecycle separately from effect re-invocations
  // (e.g. StrictMode double-effect or route.length changes for the same train).
  useEffect(() => {
    coordsLoadStateRef.current.mounted = true;
    return () => {
      coordsLoadStateRef.current.mounted = false;
    };
  }, []);

  // Reset per-train transient state when switching trains.
  useEffect(() => {
    setGpsPosition(null);
    setGpsError('');
    setExpandedStopKey('');
    setExpandedIntermediates({});
    setAlarmOpen(false);
    setCoachesOpen(false);
    autoScrolledKeyRef.current = '';
    const prev = coordsLoadStateRef.current;
    if (prev.fetchedFor !== selected && prev.inFlightFor !== selected) {
      prev.mounted = false;
      prev.activeTrain = '';
      coordsLoadStateRef.current = createStationCoordsState(selected);
      setCoordsByCode({});
      setCoordsLoading(false);
    } else {
      prev.activeTrain = selected;
    }
  }, [selected]);

  // Fetch missing station coordinates once when the user turns on in-train GPS.
  useEffect(() => {
    if (!gpsEnabled || !route.length || !selected) return undefined;
    const missing = [];
    for (const stop of route) {
      const code = getStopCode(stop);
      if (!code) continue;
      if (!extractStopCoords(stop, coordsByCode)) {
        missing.push({ code, name: getStopName(stop) });
      }
    }
    if (!missing.length) return undefined;

    loadMissingStationCoords({
      train: selected,
      stations: missing,
      state: coordsLoadStateRef.current,
      fetchImpl: authenticatedApiFetch,
      onStart: () => setCoordsLoading(true),
      onSuccess: coords => setCoordsByCode(prev => ({ ...prev, ...coords })),
      onFinish: () => setCoordsLoading(false),
    });

    return undefined;
  }, [gpsEnabled, route.length, selected]);

  // Manage live GPS watching lifecycle cleanly.
  useEffect(() => {
    if (!gpsEnabled) {
      if (stopWatchRef.current) {
        stopWatchRef.current();
        stopWatchRef.current = null;
      }
      setGpsLocating(false);
      setGpsPosition(null);
      setGpsError('');
      return undefined;
    }

    let cancelled = false;
    setGpsLocating(true);
    setGpsError('');

    watchCoordinates(
      position => {
        if (cancelled) return;
        setGpsLocating(false);
        setGpsError('');
        setGpsPosition(position);
      },
      err => {
        if (cancelled) return;
        setGpsLocating(false);
        setGpsError(err?.message || 'Unable to read your live GPS location.');
      }
    )
      .then(stop => {
        if (cancelled) {
          stop?.();
        } else {
          stopWatchRef.current = stop;
        }
      })
      .catch(err => {
        if (cancelled) return;
        setGpsLocating(false);
        setGpsError(err?.message || 'Live GPS tracking could not be started.');
      });

    return () => {
      cancelled = true;
      if (stopWatchRef.current) {
        stopWatchRef.current();
        stopWatchRef.current = null;
      }
    };
  }, [gpsEnabled, selected]);

  const apiPosition = useMemo(() => resolveApiPosition({ live, route }), [live, route]);

  const gpsMatch = useMemo(() => {
    if (!gpsEnabled || !gpsPosition) return null;
    return matchGpsToRoute({ position: gpsPosition, route, coordsByCode });
  }, [gpsEnabled, gpsPosition, route, coordsByCode]);

  const usingGps = Boolean(gpsEnabled && gpsMatch?.onRoute);
  const activePos = usingGps ? gpsMatch : apiPosition;

  // Scroll the live train marker into view once per train/mode switch.
  useEffect(() => {
    const key = `${selected}:${usingGps ? 'gps' : 'api'}`;
    if (!markerRef.current || activePos.stopIndex < 0 || autoScrolledKeyRef.current === key) return;
    autoScrolledKeyRef.current = key;
    requestAnimationFrame(() => {
      const marker = markerRef.current;
      const list = marker?.closest('.wimt-scroll-area');
      if (!list || list.scrollHeight <= list.clientHeight) return;
      const offset = marker.getBoundingClientRect().top - list.getBoundingClientRect().top;
      list.scrollBy({ top: offset + (marker.offsetHeight - list.clientHeight) / 2, behavior: 'smooth' });
    });
  }, [selected, usingGps, activePos.stopIndex]);

  const trainName = detail?.trainName || detail?.train?.name || `Train ${selected}`;
  const originName = firstStop ? getStopName(firstStop) : '';
  const destName = lastStop ? getStopName(lastStop) : '';
  const destEtaRaw = lastStop
    ? lastStop.expectedArrival || lastStop.actualArrival || lastStop.scheduledArrival || lastStop.arrival
    : '';
  const delayMin = Number(live?.delayMinutes || 0);

  const completed = live?.arrivedDestination || apiPosition.status === 'arrived';
  const chipLabel = usingGps ? 'GPS LIVE'
    : completed ? 'COMPLETED'
    : !live ? 'SCHEDULED'
    : live.status === 'not-started' ? 'NOT STARTED'
    : !live.isLive || live.stale ? 'LAST REPORT'
    : delayMin > 0 ? `LATE BY ${delayMin} MIN` : 'ON TIME';
  const chipTone = usingGps ? 'is-gps'
    : completed || !live?.isLive || live.stale || live.status === 'not-started' ? 'is-neutral'
    : delayMin > 0 ? 'is-late' : 'is-ontime';

  const markerRowIndex = activePos.status === 'between-stations' ? activePos.fromIndex : activePos.stopIndex;
  const markerBetween = activePos.status === 'between-stations';
  const markerProgress = Math.max(0.14, Math.min(0.86, Number(activePos.progress || 0.5)));

  const statusHeadline = usingGps
    ? gpsMatch.label
    : apiPosition.label || 'Waiting for live report';

  const statusMetaParts = [];
  if (usingGps) {
    if (gpsMatch.distanceToNextKm != null && gpsMatch.toIndex != null && route[gpsMatch.toIndex]) {
      statusMetaParts.push(`${formatDistance(gpsMatch.distanceToNextKm)} to ${getStopName(route[gpsMatch.toIndex])}`);
    } else if (gpsMatch.accuracyM != null) {
      statusMetaParts.push(`GPS ±${gpsMatch.accuracyM} m`);
    }
    if (gpsMatch.speedKmh != null) {
      statusMetaParts.push(`${gpsMatch.speedKmh} km/h`);
    }
    statusMetaParts.push(`Updated ${formatRelativeTime(gpsPosition?.timestamp, nowTick)}`);
  } else {
    if (gpsEnabled && gpsMatch && !gpsMatch.onRoute) {
      statusMetaParts.push('Not near route · using API');
    }
    if (live?.lastUpdatedAt) {
      statusMetaParts.push(`Updated ${formatRelativeTime(live.lastUpdatedAt, nowTick)}`);
    } else {
      statusMetaParts.push(live ? 'Update time unavailable' : 'Scheduled timetable');
    }
    if (apiPosition.speedKmh != null) {
      statusMetaParts.push(`${apiPosition.speedKmh} km/h`);
    }
  }

  return (
    <section
      className={`wimt-shell ${fullScreen ? 'is-fullscreen' : ''}`}
      ref={panelRef}
      aria-label="Live train tracking"
    >
      <div className="wimt-top-anchor">
        <header className="wimt-header">
          {fullScreen && (
            <div className="wimt-nav-row">
              {onBack && (
                <button
                  type="button"
                  className="wimt-nav-btn"
                  onClick={onBack}
                  aria-label="Go back"
                >
                  <ArrowLeft size={18} aria-hidden="true" />
                </button>
              )}
              <span className="wimt-nav-kicker">
                <TrainFront size={14} aria-hidden="true" />
                Spot Train
              </span>
              <div className="wimt-nav-actions">
                {onChangeTrain && (
                  <button
                    type="button"
                    className="wimt-nav-btn"
                    onClick={onChangeTrain}
                    aria-label="Search another train"
                    title="Search another train"
                  >
                    <Search size={17} aria-hidden="true" />
                  </button>
                )}
                {onOpenMenu && (
                  <button
                    type="button"
                    className="wimt-nav-btn"
                    onClick={onOpenMenu}
                    aria-label="Open menu"
                    title="Open menu"
                  >
                    <Menu size={18} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="wimt-header-layout">
          <div className="wimt-header-top">
            <div className="wimt-title-group">
              <div className="wimt-train-meta">
                <span className="wimt-train-no">{selected}</span>
                {!noRun && <div className="wimt-header-controls">
                  <span className={`wimt-status-pill ${chipTone}`}>{chipLabel}</span>
                  {onDateChange && <button type="button" className="wimt-pill" onClick={onRefresh}
                    disabled={refreshing} aria-label="Refresh live train status">
                    <RefreshCw size={16} className={refreshing ? 'spin' : ''} aria-hidden="true" />
                  </button>}
                </div>}
              </div>
              <div className="run-title">
                <h2>{trainName}</h2>
                {days.length > 0 && <span className="run-days" role="img" aria-label={'Runs on '+days.join(', ')}>
                  {weekdays.map(day => <span key={day} title={day} className={days.includes(day)?'runs':''}>{day[0]}</span>)}
                </span>}
              </div>
              {noRun ? <p className="run-message" role="status">Train is not running on this day.</p> : <>
              <p>
                {originName && destName ? `${originName} → ${destName}` : detail?.train?.type || 'Indian Railways'}
                {destEtaRaw && formatClock12(destEtaRaw) !== '---' ? ` · Arrive ${destName || 'destination'} ${formatClock12(destEtaRaw).replace(' ', '\u00a0')}` : ''}
              </p></>}
            </div>

          </div>

          {onDateChange && live?.isLive && !completed && (
            <div className="wimt-position-summary">
              <LocateFixed size={17} aria-hidden="true" />
              <div><b>{statusHeadline}</b>
              {(live.nextStoppage?.stationName || live.nextHalt?.stationName) &&
                <small>Next stop · {live.nextStoppage?.stationName || live.nextHalt?.stationName}</small>}</div>
            </div>
          )}
          <div className="wimt-header-actions">
          {onDateChange && <RunDatePicker date={date} onChange={onDateChange} busy={dateLoading} error={dateError}/>}
          {!noRun && <div className="wimt-actions" role="toolbar" aria-label="Train actions">
            <span className="wimt-pill is-date">
              <CalendarDays size={13} aria-hidden="true" />
              {onDateChange && 'Train start date · '}{formatJourneyDateChip(displayDate)}{onDateChange && ' · ' + date.slice(0,4)}
            </span>
            <button
              type="button"
              className={`wimt-pill ${alarmArmed || alarmOpen ? 'is-active' : ''}`}
              onClick={() => {
                setCoachesOpen(false);
                setAlarmOpen(v => !v);
              }}
              aria-expanded={alarmOpen}
            >
              <Bell size={13} aria-hidden="true" />
              {alarmArmed ? 'Alarm on' : 'Alarm'}
            </button>
            <button type="button" className="wimt-pill" onClick={onShare}>
              <Share2 size={13} aria-hidden="true" />
              Share
            </button>
            {route.length >= 2 && (
              <button type="button" className="wimt-pill" onClick={onTrackOnDashboard}>
                <Activity size={13} aria-hidden="true" />
                Save trip
              </button>
            )}
            {hasCoaches && (
              <button
                type="button"
                className={`wimt-pill ${coachesOpen ? 'is-active' : ''}`}
                onClick={() => {
                  setAlarmOpen(false);
                  setCoachesOpen(v => !v);
                }}
                aria-expanded={coachesOpen}
              >
                <TrainFront size={13} aria-hidden="true" />
                Coaches
              </button>
            )}
          </div>}

          </div>
          </div>

          {alarmOpen && (() => {
            const selectableStops = route.length > 1 ? route.slice(1) : route;
            const selectedStopObj = route.find(s => getStopCode(s) === alarmStop) || null;
            const selectedEtaRaw = getStopArrivalCandidate(selectedStopObj);
            const selectedEtaClock = selectedEtaRaw ? formatClock12(selectedEtaRaw) : '';
            const handlePreviewClick = onTestSound || (() => (
              previewPlaying ? stopAlarmSound() : playAlarmSound({ preview: true })
            ));
            const buttonLabel = alarmArmed
              ? `Cancel alarm (${armedAlarm?.minutesBefore || alarmMinutes}m)`
              : armedAlarm
                ? `Update alarm (${alarmMinutes}m before)`
                : `Set alarm (${alarmMinutes}m before)`;

            return (
              <div className="wimt-alarm-drawer">
                <label className="wimt-alarm-select">
                  <span>BEFORE STATION (DEFAULT: DESTINATION)</span>
                  <select value={alarmStop} onChange={e => setAlarmStop(e.target.value)}>
                    {selectableStops.map((stop, idx) => {
                      const code = getStopCode(stop);
                      if (!code) return null;
                      const isDest = stop === lastStop;
                      const etaRaw = getStopArrivalCandidate(stop);
                      const etaText = etaRaw ? formatClock12(etaRaw) : '';
                      return (
                        <option key={code || idx} value={code}>
                          {getStopName(stop)} ({code}){etaText ? ` · ${etaText}` : ''}{isDest ? ' · Destination' : ''}
                        </option>
                      );
                    })}
                  </select>
                </label>
                <div className="wimt-alarm-lead-group">
                  <span className="wimt-alarm-sub">RING BEFORE ARRIVAL</span>
                  <div className="wimt-alarm-leads">
                    {ALARM_LEADS.map(min => (
                      <button
                        key={min}
                        type="button"
                        className={`wimt-lead-chip ${alarmMinutes === min ? 'active' : ''}`}
                        onClick={() => setAlarmMinutes(min)}
                      >
                        {min}m
                      </button>
                    ))}
                  </div>
                </div>
                <div className="wimt-alarm-controls">
                  <button
                    type="button"
                    className={`wimt-alarm-btn ${alarmArmed ? 'is-armed' : ''}`}
                    onClick={alarmArmed ? onCancelAlarm : onSetAlarm}
                  >
                    {buttonLabel}
                  </button>
                  <button
                    type="button"
                    className={`wimt-alarm-test ${previewPlaying ? 'is-playing' : ''}`}
                    onClick={handlePreviewClick}
                    title="Preview RailRelay loud train alert sound"
                  >
                    <Volume2 size={14} aria-hidden="true" />
                    {previewPlaying ? 'Stop sound' : 'Test sound'}
                  </button>
                </div>
                <div className={`wimt-alarm-meta ${armedAlarm ? 'is-armed' : ''}`}>
                  {armedAlarm ? (
                    <span>
                      Alarm armed for <b>{armedAlarm.stopName} ({armedAlarm.stopCode})</b> · rings at{' '}
                      <b>{formatClockLabel(armedAlarm.triggerAtMs)}</b> ({armedAlarm.minutesBefore} min before{' '}
                      {formatClockLabel(armedAlarm.etaMs)} ETA) with RailRelay loud alert.
                    </span>
                  ) : selectedStopObj ? (
                    <span>
                      Rings <b>{alarmMinutes} min</b> before {getStopName(selectedStopObj)}
                      {selectedEtaClock ? ` (ETA ${selectedEtaClock})` : ''} using the RailRelay loud train alert.
                    </span>
                  ) : (
                    <span>Select a station along this train&apos;s route and choose 5m, 10m, 15m, or 30m before arrival.</span>
                  )}
                </div>
              </div>
            );
          })()}
        </header>

        {hasCoaches && coachesOpen && (
          <div className="wimt-coach-strip">
            <span className="label">COACH POSITION</span>
            <p>{coachText}</p>
          </div>
        )}

        {gpsEnabled && (
          <div
            className={`wimt-gps-banner ${
              gpsError
                ? 'is-error'
                : gpsLocating || coordsLoading
                  ? 'is-loading'
                  : usingGps
                    ? 'is-locked'
                    : 'is-fallback'
            }`}
            role="status"
            aria-live="polite"
          >
            {gpsError ? (
              <>
                <TriangleAlert size={15} aria-hidden="true" />
                <span>{gpsError} Showing live API status.</span>
              </>
            ) : gpsLocating || coordsLoading ? (
              <>
                <RefreshCw size={14} className="spin" aria-hidden="true" />
                <span>{gpsLocating ? 'Acquiring your live GPS signal…' : 'Matching station coordinates along this route…'}</span>
              </>
            ) : usingGps ? (
              <>
                <LocateFixed size={15} aria-hidden="true" />
                <span>
                  <b>GPS locked · {gpsMatch.label}</b>
                  {gpsMatch.accuracyM != null ? ` (±${gpsMatch.accuracyM} m)` : ''}
                </span>
              </>
            ) : (
              <>
                <Compass size={15} aria-hidden="true" />
                <span>{gpsMatch?.reason || 'Not near this train route. Showing live API status.'}</span>
              </>
            )}
          </div>
        )}

      </div>
      {!noRun && <><div className="wimt-columns" aria-hidden="true">
          <span>Arrival</span>
          <span className="wimt-col-date">{formatJourneyDateChip(displayDate)}</span>
          <span>Departure</span>
      </div>

      <div className="wimt-scroll-area">
        <div className="wimt-timeline" role="list" aria-label="Train route stops">
          {route.map((stop, idx) => {
            const code = getStopCode(stop);
            const name = getStopName(stop);
            const rowKey = code || String(idx);
            const isFirst = idx === 0;
            const isLast = idx === route.length - 1;

            const schedArr = isFirst ? null : stop.scheduledArrival || stop.arrival;
            const liveArr = isFirst ? null : stop.actualArrival || stop.expectedArrival;
            const arrDelay = Number(stop.delayArrival || 0);
            const arrText = isFirst ? 'Start' : formatClock12(schedArr || liveArr);
            const arrLiveText = isFirst ? '' : liveArr ? formatClock12(liveArr) : '';

            const schedDep = isLast ? null : stop.scheduledDeparture || stop.departure;
            const liveDep = isLast ? null : stop.actualDeparture || stop.expectedDeparture;
            const depDelay = Number(stop.delayDeparture || 0);
            const depText = isLast ? 'End' : formatClock12(schedDep || liveDep);
            const depLiveText = isLast ? '' : liveDep ? formatClock12(liveDep) : '';

            const passedByStatus = String(stop.status || '').toLowerCase() === 'departed' || String(stop.status || '').toLowerCase() === 'passed';
            const passedByPos = activePos.stopIndex >= 0 && idx < activePos.stopIndex;
            const isUpcoming = !completed && !usingGps && Boolean(code) &&
              code === (live?.nextStoppage?.stationCode || live?.nextHalt?.stationCode);
            const isPassed = passedByPos || (!usingGps && passedByStatus);
            const isCurrentDot = activePos.stopIndex === idx && !markerBetween;
            const hasMarkerHere = markerRowIndex === idx;
            const isExpanded = expandedStopKey === rowKey;
            const showDirections = isCurrentDot || isExpanded || (markerBetween && activePos.toIndex === idx);
            const filledBelow = activePos.stopIndex >= 0 && (idx < activePos.stopIndex || (idx === markerRowIndex && markerBetween));
            const filledAbove = activePos.stopIndex >= 0 && idx <= activePos.stopIndex;
            const distanceText = stop.distance != null && stop.distance !== '' ? `${stop.distance} km` : isFirst ? '0 km' : '';
            const intermediates = !isLast && Array.isArray(stop.intermediateStations) ? stop.intermediateStations : [];
            const nextCodeUpper = String(live?.nextHalt?.stationCode || '').toUpperCase();
            const activeSegment = !usingGps && hasMarkerHere && markerBetween;
            const currentInterIdx = activeSegment ? activePos.intermediateIndex ?? -1 : -1;
            const nextInterIdx = activeSegment && nextCodeUpper ? intermediates.findIndex(w => w.code === nextCodeUpper) : -1;
            const activeInterIdx = currentInterIdx >= 0 ? currentInterIdx : nextInterIdx;
            const hasActiveIntermediate = activeInterIdx >= 0;
            const interOverride = expandedIntermediates[rowKey];
            const interOpen = interOverride === undefined ? hasActiveIntermediate : Boolean(interOverride);
            const showMarkerOnIntermediate = hasActiveIntermediate && interOpen;

            return (
              <React.Fragment key={rowKey}>
              <div
                role="listitem"
                className={`wimt-stop-row ${isPassed ? 'is-passed' : ''} ${isCurrentDot ? 'is-current' : ''} ${hasMarkerHere ? 'has-marker' : ''} ${isExpanded ? 'is-expanded' : ''}`}
                onClick={() => setExpandedStopKey(prev => (prev === rowKey ? '' : rowKey))}
              >
                <div className="wimt-time-col wimt-arr">
                  <b className={isFirst ? 'is-marker-label' : ''}>{arrText}</b>
                  {arrLiveText && arrLiveText !== arrText && (
                    <small className={arrDelay > 0 ? 'is-delayed' : 'is-ontime'}>{arrLiveText}</small>
                  )}
                  {!arrLiveText && arrDelay > 0 && !isFirst && (
                    <small className="is-delayed">+{arrDelay}m</small>
                  )}
                </div>

                <div className="wimt-rail-col" aria-hidden="true">
                  {!isFirst && <span className={`wimt-rail-line top ${filledAbove ? 'is-filled' : ''}`} />}
                  {!isLast && <span className={`wimt-rail-line bottom ${filledBelow ? 'is-filled' : ''}`} />}
                  <span className={`wimt-dot ${isPassed || isCurrentDot ? 'is-filled' : ''} ${isCurrentDot ? 'is-active' : ''} ${usingGps && isCurrentDot ? 'is-gps' : ''}`} />
                  {hasMarkerHere && !showMarkerOnIntermediate && (
                    <span
                      ref={markerRef}
                      className={`wimt-train-marker ${usingGps ? 'is-gps' : 'is-api'} ${markerBetween ? 'is-between' : ''}`}
                      style={markerBetween ? { top: `calc(50% + ${Math.round(markerProgress * 100)}%)` } : undefined}
                      title={statusHeadline}
                    >
                      <TrainFront size={13} />
                    </span>
                  )}
                </div>

                <div className="wimt-station-col">
                  <div className="wimt-station-title">
                    <b>{name}</b>
                    {code && <span className="wimt-code">{code}</span>}
                  </div>
                  <div className="wimt-station-meta">
                    {distanceText && <span>{distanceText}</span>}
                    {stop.platform && <span className="wimt-platform">PF {stop.platform}</span>}
                    {isUpcoming && !isCurrentDot && <span className="wimt-badge-api">NEXT STOP</span>}
                    {isCurrentDot && usingGps && <span className="wimt-badge-gps">YOU ARE HERE</span>}
                    {isCurrentDot && !usingGps && !completed && live?.isLive && <span className="wimt-badge-api">LIVE</span>}
                    {arrDelay > 0 && !isFirst && <span className="wimt-delay-tag">{arrDelay}m late</span>}
                  </div>
                  {showDirections && (
                    <div className="wimt-directions-wrap" onClick={e => e.stopPropagation()}>
                      <a
                        className="wimt-directions-btn"
                        href={buildStationDirectionsUrl(stop, coordsByCode)}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <MapPin size={13} aria-hidden="true" />
                        Get directions
                        <ChevronRight size={12} aria-hidden="true" />
                      </a>
                    </div>
                  )}
                </div>

                <div className="wimt-time-col wimt-dep">
                  <b className={isLast ? 'is-marker-label' : ''}>{depText}</b>
                  {depLiveText && depLiveText !== depText && (
                    <small className={depDelay > 0 ? 'is-delayed' : 'is-ontime'}>{depLiveText}</small>
                  )}
                  {!depLiveText && depDelay > 0 && !isLast && (
                    <small className="is-delayed">+{depDelay}m</small>
                  )}
                </div>
              </div>
              {intermediates.length > 0 && (
                <div className="wimt-intermediate-group">
                  <button
                    type="button"
                    className={`wimt-intermediate-toggle ${interOpen ? 'is-open' : ''}`}
                    onClick={e => {
                      e.stopPropagation();
                      setExpandedIntermediates(prev => ({ ...prev, [rowKey]: !interOpen }));
                    }}
                  >
                    <span className="wimt-time-col" />
                    <span className="wimt-rail-col" aria-hidden="true">
                      <span className={`wimt-rail-line top ${filledBelow || hasActiveIntermediate ? 'is-filled' : ''}`} />
                      <span className={`wimt-rail-line bottom ${filledBelow || hasActiveIntermediate ? 'is-filled' : ''}`} />
                      <span className={`wimt-inter-pill-dot ${filledBelow || hasActiveIntermediate ? 'is-filled' : ''}`} />
                    </span>
                    <span className="wimt-inter-label">
                      {interOpen ? '▾' : '▸'} {intermediates.length} non-stopping station{intermediates.length === 1 ? '' : 's'}
                      {hasActiveIntermediate && !interOpen
                        ? ` · ${currentInterIdx >= 0 ? 'at' : 'next'}: ${intermediates[activeInterIdx].name}`
                        : ''}
                    </span>
                    <span className="wimt-time-col" />
                  </button>
                  {interOpen && (
                    <div className="wimt-intermediate-list">
                      {intermediates.map((w, wi) => {
                        const isCurrentNonStop = currentInterIdx >= 0 && wi === currentInterIdx;
                        const isNextNonStop = currentInterIdx < 0 && nextInterIdx >= 0 && wi === nextInterIdx;
                        const isActiveNonStop = isCurrentNonStop || isNextNonStop;
                        const isPassedNonStop = isPassed || (hasActiveIntermediate ? wi < activeInterIdx : filledBelow);
                        const interFillTop = hasActiveIntermediate ? wi <= activeInterIdx : filledBelow;
                        const interFillBottom = hasActiveIntermediate ? wi < activeInterIdx : filledBelow;
                        return (
                          <div
                            key={`${rowKey}-w-${w.code || wi}`}
                            className={`wimt-intermediate-row ${isPassedNonStop ? 'is-passed' : ''} ${isActiveNonStop ? 'is-next' : ''}`}
                          >
                            <div className="wimt-time-col wimt-arr">
                              <small>{w.scheduledArrival ? formatClock12(w.scheduledArrival) : ''}</small>
                            </div>
                            <div className="wimt-rail-col" aria-hidden="true">
                              <span className={`wimt-rail-line top ${interFillTop ? 'is-filled' : ''}`} />
                              <span className={`wimt-rail-line bottom ${interFillBottom ? 'is-filled' : ''}`} />
                              <span className={`wimt-inter-dot ${isPassedNonStop ? 'is-filled' : ''} ${isActiveNonStop ? 'is-active' : ''}`} />
                              {isActiveNonStop && (
                                <span
                                  ref={markerRef}
                                  className="wimt-train-marker is-api is-inter"
                                  title={statusHeadline}
                                >
                                  <TrainFront size={11} />
                                </span>
                              )}
                            </div>
                            <div className="wimt-inter-station">
                              <span>{w.name}</span>
                              {w.code && <span className="wimt-code">{w.code}</span>}
                              {w.distance != null && <small>{w.distance} km</small>}
                              {isCurrentNonStop && <span className="wimt-badge-api">LIVE</span>}
                              {isNextNonStop && <span className="wimt-badge-api">PASSING</span>}
                              {isActiveNonStop && delayMin > 0 && <span className="wimt-delay-tag">{delayMin}m late</span>}
                            </div>
                            <div className="wimt-time-col wimt-dep">
                              <small>{w.scheduledDeparture && w.scheduledDeparture !== w.scheduledArrival ? formatClock12(w.scheduledDeparture) : ''}</small>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      <div className="wimt-bottom-dock">
        <div className="wimt-gps-row">
          <label className={`wimt-gps-card ${gpsEnabled ? 'is-on' : ''}`}>
            <span className="wimt-gps-label">
              <LocateFixed size={14} aria-hidden="true" />
              Inside this train?
            </span>
            <span className="wimt-switch-wrap">
              <input
                type="checkbox"
                role="switch"
                className="wimt-switch-input"
                checked={gpsEnabled}
                onChange={e => setGpsEnabled(e.target.checked)}
                aria-label="Enable GPS tracking inside this train"
              />
              <span className="wimt-switch-track" aria-hidden="true">
                <span className="wimt-switch-thumb" />
              </span>
              <span className="wimt-switch-state">{gpsEnabled ? 'Yes' : 'Off'}</span>
            </span>
          </label>
        </div>

        {!onDateChange && <div className="wimt-footer">
          <div className="wimt-footer-copy">
            <div className="wimt-footer-headline">
              <span className={`wimt-source-badge ${usingGps ? 'is-gps' : live ? 'is-api' : 'is-sched'}`}>
                {usingGps ? 'GPS' : live ? 'API' : 'SCHED'}
              </span>
              <b>{statusHeadline}</b>
            </div>
            <small>{statusMetaParts.join(' · ')}</small>
          </div>
          <button
            type="button"
            className="wimt-refresh-btn"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="Refresh live train status"
            title="Refresh live train status"
          >
            <RefreshCw size={18} className={refreshing ? 'spin' : ''} aria-hidden="true" />
          </button>
        </div>}
      </div></>}
    </section>
  );
}
