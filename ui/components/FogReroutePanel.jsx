import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CloudFog, Plus, RefreshCw, TriangleAlert } from 'lucide-react';
import { authenticatedApiFetch } from '../services/api.js';
import { extractStationCode } from '../services/location.js';

const DEFAULT_THRESHOLD_MIN = 10;

function resolveStopCode(leg, side = 'to') {
  const rawCode = side === 'to' ? leg?.stationToCode || leg?.toCode : leg?.stationFromCode || leg?.fromCode;
  const rawName = side === 'to' ? leg?.to : leg?.from;
  return (
    String(rawCode || '').trim().toUpperCase() ||
    extractStationCode(rawName || '', { allowLowercase: true }) ||
    ''
  );
}

function resolveDestCode(journey) {
  const last = journey?.legs?.at?.(-1);
  return resolveStopCode(last, 'to') || extractStationCode(journey?.destination || '', { allowLowercase: true }) || '';
}

/**
 * Dynamic Fog Mode en-route rerouting panel.
 * - Auto-checks POST /api/fog/reroute whenever the active train delay >= 10 min.
 * - Shows earliest-arrival live backup trains from the current or next halt to the final destination.
 * - Lets the passenger switch freely (no max-change limit).
 */
export default function FogReroutePanel({ journey, activeLegIndex = 0, statusData, onSwitchTrain, onAddLeg, previousTrain = null, onUndoSwitch = null, onOpenLiveStatus = null, refreshTrigger = null }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const autoCheckedKeyRef = useRef('');
  const panelRef = useRef(null);
  const lastTriggerSeqRef = useRef(0);

  const activeLeg = journey?.legs?.[activeLegIndex] || null;
  const activeTrain = String(activeLeg?.train || '').trim();
  const leg1DestCode = resolveStopCode(activeLeg, 'to');
  const finalDestCode = resolveDestCode(journey);
  const isMultiLeg = (journey?.legs?.length || 0) > 1 && Boolean(leg1DestCode && finalDestCode && leg1DestCode !== finalDestCode);
  const destCode = leg1DestCode || finalDestCode;
  const currentDelay = Math.max(
    Number(activeLeg?.delay || 0),
    Number(statusData?.overallDelayMinutes ?? statusData?.delayMinutes ?? 0)
  );
  const bufferMinutes = 5;
  const isDelayedEnough = currentDelay >= DEFAULT_THRESHOLD_MIN;

  const runCheck = useCallback(
    async ({ force = false, fresh = false } = {}) => {
      if (!activeTrain || !destCode) return;
      setLoading(true);
      setError('');
      try {
        const queryTarget = async targetDest => {
          const res = await authenticatedApiFetch('/api/fog/reroute', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              currentTrain: activeTrain,
              destination: targetDest,
              currentStation: statusData?.currentLocation?.stationCode || '',
              delayThresholdMin: DEFAULT_THRESHOLD_MIN,
              bufferMinutes,
              force,
              fresh,
            }),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(body?.error || `Fog reroute check failed (${res.status}).`);
          return body;
        };

        // Priority 1: reach Leg 1's destination (connection hub) earlier to save the onward train
        const primary = await queryTarget(destCode);
        if (isMultiLeg && (!primary.options || primary.options.length === 0)) {
          // Priority 2: fallback directly to the final destination (Leg 2's destination)
          const fallback = await queryTarget(finalDestCode);
          if (fallback.options && fallback.options.length > 0) {
            setResult({ ...fallback, targetMode: 'final', targetCode: finalDestCode });
            return;
          }
          setResult({ ...primary, targetMode: 'connection', targetCode: destCode, checkedFinalToo: finalDestCode });
          return;
        }
        setResult({ ...primary, targetMode: isMultiLeg ? 'connection' : 'final', targetCode: destCode });
      } catch (e) {
        setError(e.message || 'Could not check live reroute options.');
      } finally {
        setLoading(false);
      }
    },
    [activeTrain, destCode, finalDestCode, isMultiLeg, bufferMinutes, statusData?.currentLocation?.stationCode]
  );

  // Auto-run once per (train, delay bucket) when delay hits >= 10 min
  useEffect(() => {
    if (!activeTrain || !destCode || !isDelayedEnough) return;
    const key = `${activeTrain}:${destCode}:${Math.floor(currentDelay / 5)}`;
    if (autoCheckedKeyRef.current === key) return;
    autoCheckedKeyRef.current = key;
    runCheck({ force: false, fresh: false });
  }, [activeTrain, destCode, isDelayedEnough, currentDelay, runCheck]);

  // Force-refresh and scroll into view when opened from a push notification tap
  useEffect(() => {
    const seq = Number(refreshTrigger?.seq || 0);
    if (!seq || seq === lastTriggerSeqRef.current) return;
    if (refreshTrigger?.legIndex != null && Number(refreshTrigger.legIndex) !== activeLegIndex) return;
    lastTriggerSeqRef.current = seq;
    runCheck({ force: true, fresh: true });
    panelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  }, [refreshTrigger, activeLegIndex, runCheck]);

  if (!activeLeg || !activeTrain || !destCode) return null;

  const options = Array.isArray(result?.options) ? result.options : [];
  const lastChecked = Array.isArray(result?.stationsChecked) && result.stationsChecked.length
    ? result.stationsChecked[result.stationsChecked.length - 1]
    : null;
  const checkedText = lastChecked ? `${lastChecked.name} (${lastChecked.code})` : '';

  return (
    <section ref={panelRef} className={`panel fog-panel ${isDelayedEnough ? 'is-active' : ''}`}>
      <div className="panel-head">
        <div>
          <span className="label">
            <CloudFog size={12} aria-hidden="true" /> FOG MODE · EN-ROUTE REROUTE
          </span>
          <h3>
            {isDelayedEnough
              ? `${activeTrain} is ${currentDelay} min late — faster trains along your route`
              : `Watching ${activeTrain} (triggers at ≥ ${DEFAULT_THRESHOLD_MIN} min late)`}
          </h3>
        </div>
        <div className="fog-actions">
          {previousTrain && typeof onUndoSwitch === 'function' && (
            <button
              type="button"
              className="secondary-button fog-check-btn"
              onClick={onUndoSwitch}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              Back to {previousTrain.train}
            </button>
          )}
          <button
            type="button"
            className="secondary-button fog-check-btn"
            disabled={loading}
            onClick={() => runCheck({ force: true, fresh: true })}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            {loading ? 'Checking…' : result ? 'Re-check' : 'Check now'}
          </button>
        </div>
      </div>

      {error && (
        <div className="fog-error">
          <TriangleAlert size={14} aria-hidden="true" /> <span>{error}</span>
        </div>
      )}

      {!error && result && (
        <>
          <p className="fog-reason">
            {checkedText
              ? options.length > 0
                ? `Checked for stations till ${checkedText} · Found ${options.length} faster train${options.length === 1 ? '' : 's'}.`
                : `Checked for stations till ${checkedText} · Not found.`
              : result.reason}
          </p>

          {options.length > 0 && (
            <div className="fog-options">
              {options.map((opt, idx) => (
                <article key={`${opt.trainNumber}-${opt.boardingStation?.code || idx}`} className={`fog-option ${idx === 0 ? 'is-best' : ''}`}>
                  <div className="fog-option-main">
                    <div className="fog-option-title">
                      {idx === 0 && <span className="fastest-badge">EARLIEST</span>}
                      <b>{opt.trainNumber} · {opt.trainName || 'Express'}</b>
                      {Array.isArray(opt.tags) && opt.tags.map(tag => (
                        <span key={tag.id} className={`fog-badge is-tag-${tag.tone || 'fast'}`}>{tag.label}</span>
                      ))}
                      {opt.timeSavedMinutes > 0 && (
                        <span className="fog-badge is-live">Saves {opt.timeSavedMinutes} min</span>
                      )}
                      <span className={`fog-badge ${opt.liveVerified ? (opt.delayMinutes > 0 ? 'is-late' : 'is-live') : 'is-est'}`}>
                        {opt.liveVerified ? (opt.delayMinutes > 0 ? `+${opt.delayMinutes}m late` : 'LIVE ON TIME') : 'EST. (NOT LIVE YET)'}
                      </span>
                    </div>
                    <div className="fog-option-route">
                      <span>Board at <b>{opt.boardingStation?.name}</b> ({opt.boardingStation?.code})</span>
                      {opt.platform && <span className="wimt-platform">PF {opt.platform}</span>}
                      {opt.waitMinutes != null && <small>~{opt.waitMinutes}m wait</small>}
                      {Number.isFinite(Number(opt.durationMinutes)) && opt.durationMinutes > 0 && (
                        <small>{Math.floor(opt.durationMinutes / 60)}h {opt.durationMinutes % 60}m run</small>
                      )}
                    </div>
                    <div className="fog-option-times">
                      <span>
                        <small>Default:</small> <b>{opt.scheduledDeparture || '—'}</b>
                        {' → '}
                        <b>{opt.scheduledArrival || '—'}</b> at {opt.destinationStation?.code}
                      </span>
                      <span className="fog-time-sep">·</span>
                      <span className={opt.delayMinutes > 0 ? 'is-delayed' : 'is-ontime'}>
                        <small>Expected:</small> <b>{opt.expectedDeparture || opt.scheduledDeparture || '—'}</b>
                        {' → '}
                        <b>{opt.expectedArrival || opt.scheduledArrival || '—'}</b> at {opt.destinationStation?.code}
                      </span>
                    </div>
                  </div>
                  <div className="fog-option-actions">
                    {typeof onOpenLiveStatus === 'function' && (
                      <button
                        type="button"
                        className="secondary-button fog-live-btn"
                        onClick={() => onOpenLiveStatus(opt.trainNumber)}
                      >
                        Live status
                      </button>
                    )}
                    {typeof onAddLeg === 'function' && <button type="button" className="secondary-button fog-add-leg-btn" disabled={(journey?.legs?.length || 0) >= 3} onClick={() => onAddLeg(opt, activeLegIndex)}>
                      <Plus size={13} aria-hidden="true" /> Add this train as leg
                    </button>}
                  </div>
                </article>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
