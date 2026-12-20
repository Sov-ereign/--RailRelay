import { dateItinerary } from '../domain/journey.js';
import TrainInput from './TrainInput.jsx';
import React, { useEffect, useState } from 'react';
import { ArrowRight, Plus, RefreshCw, TrainFront, Trash2, TriangleAlert, X } from 'lucide-react';
import { createDraftJourney } from '../domain/journey.js';
import { apiFetch } from '../services/api.js';
import { extractStationCode } from '../services/location.js';
import StationAutocomplete from './StationAutocomplete.jsx';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function toIsoDate(raw) {
  if (!raw) return new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{2})[-/]([A-Za-z]{3})[-/](\d{4})$/);
  if (m) {
    const idx = MONTHS.indexOf(m[2].toLowerCase());
    if (idx >= 0) return `${m[3]}-${String(idx + 1).padStart(2, '0')}-${m[1]}`;
  }
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : '';
}

function toHHMM(raw) {
  const m = String(raw || '').match(/(\d{1,2}):(\d{2})/);
  return m ? `${String(m[1]).padStart(2, '0')}:${m[2]}` : '';
}

function stationDisplay(name, code) {
  const cleanName = String(name || '').trim();
  const cleanCode = String(code || '').trim().toUpperCase();
  if (cleanName.includes(' · ')) return cleanName;
  if (cleanCode && cleanName) return `${cleanCode} · ${cleanName}`;
  return cleanName || cleanCode;
}

export default function JourneyEditor({ journey, onSave, onClose, inline = false, monitoringEnabled = true, onToggleMonitoring }) {
  const [draft, setDraft] = useState(() => {
    const base = journey ? structuredClone(journey) : createDraftJourney();
    base.date = toIsoDate(base.date);
    base.buffer = Math.max(2, Math.min(90, Number(base.buffer) || 8));
    base.legs = (base.legs || []).map(l => ({
      ...l,
      journeyDate: toIsoDate(l.journeyDate || l.travelDate || base.date),
      from: stationDisplay(l.from, l.stationFromCode || l.fromCode),
      to: stationDisplay(l.to, l.stationToCode || l.toCode),
      departure: toHHMM(l.departure) || '08:00',
      arrival: toHHMM(l.arrival) || '12:00',
      delay: Math.max(0, Number(l.delay) || 0),
    }));
    return base;
  });
  const [error, setError] = useState('');
  const [autofillingId, setAutofillingId] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = e => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const updateLeg = (id, patch) => {
    setError('');
    setDraft(j => ({
      ...j,
      legs: j.legs.map(l => (l.id === id ? { ...l, ...patch } : l)),
    }));
  };

  const addLeg = () => {
    if (draft.legs.length >= 3) return;
    const prev = draft.legs.at(-1);
    setDraft(j => ({
      ...j,
      legs: [
        ...j.legs,
        {
          id: Date.now(),
          journeyDate: prev?.journeyDate || draft.date,
          from: prev?.to || '',
          fromCode: prev?.stationToCode || prev?.toCode || '',
          stationFromCode: prev?.stationToCode || prev?.toCode || '',
          to: '',
          toCode: '',
          stationToCode: '',
          operator: 'Indian Railways',
          train: '',
          trainName: '',
          departure: prev?.arrival || '14:00',
          arrival: '18:00',
          delay: 0,
          platform: '',
        },
      ],
    }));
  };

  const withoutLeg = (j, id) => {
    const removedIndex = j.legs.findIndex(leg => leg.id === id);
    if (removedIndex <= 0) return j;
    const legs = j.legs.filter(leg => leg.id !== id).map(leg => ({ ...leg }));
    const previous = legs[removedIndex - 1];
    const next = legs[removedIndex];
    if (previous && next) {
      previous.to = next.from;
      previous.toCode = next.stationFromCode || next.fromCode || '';
      previous.stationToCode = previous.toCode;
    }
    const first = legs[0];
    const last = legs.at(-1);
    const updated = { ...j, source: first?.from || '', destination: last?.to || '', legs };
    return updated;
  };

  const deleteLeg = id => {
    setError('');
    setDraft(withoutLeg(draft, id));
    if (inline && journey?.legs.findIndex(l => l.id === id) > 0) {
      onSave?.(withoutLeg(journey, id));
    }
  };

  const autoFillLeg = async leg => {
    const trainNo = String(leg.train || '').trim();
    if (!/\d/.test(trainNo)) {
      setError('Enter a train number first to auto-fill its schedule.');
      return;
    }
    setAutofillingId(leg.id);
    setError('');
    try {
      const res = await apiFetch(`/api/trains/${encodeURIComponent(trainNo)}/schedule`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `Could not find schedule for ${trainNo}.`);
      const data = body?.data || body;
      const route = Array.isArray(data?.route) ? data.route : [];
      if (!route.length) throw new Error(`No schedule stops returned for train ${trainNo}.`);

      const fromCode = extractStationCode(leg.from) || leg.stationFromCode || leg.fromCode || '';
      const toCode = extractStationCode(leg.to) || leg.stationToCode || leg.toCode || '';
      const fromIdx = fromCode ? route.findIndex(s => String(s.stationCode || '').toUpperCase() === fromCode) : -1;
      const toIdx = toCode ? route.findIndex(s => String(s.stationCode || '').toUpperCase() === toCode) : -1;

      if (fromCode && fromIdx < 0) {
        throw new Error(`Station ${fromCode} is not on train ${trainNo}'s route.`);
      }
      if (toCode && toIdx < 0) {
        throw new Error(`Station ${toCode} is not on train ${trainNo}'s route.`);
      }
      if (fromIdx >= 0 && toIdx >= 0 && fromIdx >= toIdx) {
        throw new Error(`On train ${trainNo}, ${fromCode} must come before ${toCode}.`);
      }

      const pickFrom = fromIdx >= 0 ? route[fromIdx] : route[0];
      const pickTo = toIdx >= 0 ? route[toIdx] : route[route.length - 1];

      updateLeg(leg.id, {
        trainName: data.trainName || leg.trainName || '',
        from: stationDisplay(pickFrom.stationName, pickFrom.stationCode),
        fromCode: pickFrom.stationCode,
        stationFromCode: pickFrom.stationCode,
        to: stationDisplay(pickTo.stationName, pickTo.stationCode),
        toCode: pickTo.stationCode,
        stationToCode: pickTo.stationCode,
        departure: toHHMM(pickFrom.scheduledDeparture || pickFrom.departure || pickFrom.scheduledArrival) || leg.departure,
        arrival: toHHMM(pickTo.scheduledArrival || pickTo.arrival || pickTo.scheduledDeparture) || leg.arrival,
      });
    } catch (e) {
      setError(e.message || `Could not auto-fill train ${trainNo}.`);
    } finally {
      setAutofillingId(null);
    }
  };

  const submit = async e => {
    e.preventDefault();
    setError('');

    const normalizedLegs = draft.legs.map(l => {
      const fCode = extractStationCode(l.from) || l.stationFromCode || l.fromCode || '';
      const tCode = extractStationCode(l.to) || l.stationToCode || l.toCode || '';
      const fName = String(l.from || '').includes(' · ') ? String(l.from).split(' · ').slice(1).join(' · ').trim() : String(l.from || '').trim();
      const tName = String(l.to || '').includes(' · ') ? String(l.to).split(' · ').slice(1).join(' · ').trim() : String(l.to || '').trim();
      return {
        ...l,
        journeyDate: toIsoDate(l.journeyDate || l.travelDate || draft.date),
        travelDate: toIsoDate(l.journeyDate || l.travelDate || draft.date),
        from: fName || fCode,
        to: tName || tCode,
        fromCode: fCode,
        stationFromCode: fCode,
        toCode: tCode,
        stationToCode: tCode,
        train: String(l.train || '').trim(),
        delay: Math.max(0, Number(l.delay) || 0),
      };
    });

    for (let i = 0; i < normalizedLegs.length; i += 1) {
      const l = normalizedLegs[i];
      if (!l.from || !l.to) {
        setError(`Leg ${i + 1}: please choose both From and To stations.`);
        return;
      }
      if (l.fromCode && l.toCode && l.fromCode === l.toCode) {
        setError(`Leg ${i + 1}: From and To stations cannot be the same.`);
        return;
      }
      if (!/\d/.test(l.train)) {
        setError(`Leg ${i + 1}: please enter a train number.`);
        return;
      }
    }

    // Validate that each leg's From and To stations actually lie on that train's NTES route (in order)
    setSaving(true);
    try {
      for (let i = 0; i < normalizedLegs.length; i += 1) {
        const l = normalizedLegs[i];
        if (!l.fromCode || !l.toCode || !/^\d{4,5}$/.test(l.train)) continue;
        const res = await apiFetch(`/api/trains/${encodeURIComponent(l.train)}/schedule`);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(`Leg ${i + 1}: ${body?.error || `Could not verify train ${l.train} schedule.`}`);
          return;
        }
        const data = body?.data || body;
        const route = Array.isArray(data?.route) ? data.route : [];
        if (route.length > 0) {
          const fromIdx = route.findIndex(s => String(s.stationCode || '').toUpperCase() === l.fromCode);
          const toIdx = route.findIndex(s => String(s.stationCode || '').toUpperCase() === l.toCode);
          if (fromIdx < 0) {
            setError(`Leg ${i + 1}: station ${l.fromCode} is not on train ${l.train}'s route.`);
            return;
          }
          if (toIdx < 0) {
            setError(`Leg ${i + 1}: station ${l.toCode} is not on train ${l.train}'s route.`);
            return;
          }
          if (fromIdx >= toIdx) {
            setError(`Leg ${i + 1}: on train ${l.train}, ${l.fromCode} must come before ${l.toCode}.`);
            return;
          }
          if (inline) {
            const from = route[fromIdx], to = route[toIdx];
            l.departure = toHHMM(from.scheduledDeparture || from.departure) || l.departure;
            l.arrival = toHHMM(to.scheduledArrival || to.arrival) || l.arrival;
            l.routeArrivalDate = undefined;
            l.rideDays = Math.max(0, Number(to.day || 1) - Number(from.day || 1));
          }
          if (!l.trainName && data.trainName) l.trainName = data.trainName;
        }
      }
    } catch (err) {
      setError(err.message || 'Could not verify this journey.');
      return;
    } finally {
      setSaving(false);
    }

    const first = normalizedLegs[0];
    const last = normalizedLegs[normalizedLegs.length - 1];
    onSave?.({
      ...draft,
      source: first.from,
      destination: last.to,
      legs: inline ? dateItinerary({date:draft.date,legs:normalizedLegs}).legs : normalizedLegs.map(leg => leg.boardingDate
        ? dateItinerary({date:leg.journeyDate, legs:[leg]}).legs[0] : leg),
    });
    onClose?.();
  };

  if (inline) {
    const leg1 = draft.legs[0];
    const leg2 = draft.legs[1] || null;
    const isMulti = Boolean(leg2);
    const l1FromCode = extractStationCode(leg1?.from) || '';
    const l1ToCode = extractStationCode(leg1?.to) || '';

    const isFillingAny = autofillingId !== null;
    return (
      <form className="rr-fg-form" onSubmit={submit}>
        {error && (
          <div className="mj-editor-error" role="alert">
            <TriangleAlert size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
        <div className="rr-fg-grid">
          <label className="rr-fg-label">
            Leg 1 train
            <TrainInput
              placeholder="Train name or number"
              value={leg1?.train || ''}
              onValue={train => leg1 && updateLeg(leg1.id, { train })}
              required
            />
          </label>
          <label className="rr-fg-label">
            Boarding station
            <StationAutocomplete
              value={leg1?.from || ''}
              excludeCode={l1ToCode}
              onChange={v => leg1 && updateLeg(leg1.id, { from: v, fromCode: extractStationCode(v) || '', stationFromCode: extractStationCode(v) || '' })}
              placeholder="Station name or code"
              required
            />
          </label>
          <label className="rr-fg-label">
            {draft.legs.length === 3 ? 'Interchange station 1' : isMulti ? 'Interchange station' : 'Destination'}
            <StationAutocomplete
              value={leg1?.to || ''}
              excludeCode={l1FromCode}
              onChange={v => {
                if (!leg1) return;
                const code = extractStationCode(v) || '';
                updateLeg(leg1.id, { to: v, toCode: code, stationToCode: code });
                if (leg2 && !leg1.changeStations) updateLeg(leg2.id, { from: v, fromCode: code, stationFromCode: code });
              }}
              placeholder="Station name or code"
              required
            />
          </label>
          {draft.legs.slice(1).map((leg, i) => {
            const next = draft.legs[i + 2];
            return <React.Fragment key={leg.id}>
              <label className="rr-fg-label">
                Leg {i + 2} train
                <TrainInput placeholder="Train name or number" value={leg.train || ''}
                  onValue={train => updateLeg(leg.id, { train, trainName: '' })} required />
              </label>
              <label className="rr-fg-label">
                {next ? 'Interchange station 2' : 'Destination'}
                <StationAutocomplete value={leg.to || ''} excludeCode={extractStationCode(leg.from) || ''}
                  onChange={v => {
                    const code = extractStationCode(v) || '';
                    updateLeg(leg.id, { to:v, toCode:code, stationToCode:code });
                    if (next && !leg.changeStations) updateLeg(next.id, { from:v, fromCode:code, stationFromCode:code });
                  }} placeholder="Station name or code" required />
              </label>
              <div className="rr-fg-label">
                <span>Boards at {leg.from || 'the previous stop'}</span>
                <button type="button" className="secondary-button rr-fg-add-btn" disabled={saving}
                  onClick={() => deleteLeg(leg.id)}>
                  <Trash2 size={14}/> Remove leg {i + 2}
                </button>
              </div>
            </React.Fragment>;
          })}
          <label className="rr-fg-label">
            Journey date
            <input className="rr-fg-field" type="date" value={draft.date}
              onChange={e => {
                const date = e.target.value;
                setDraft(j => ({...j,date,legs:j.legs.map(l=>({...l,journeyDate:date,travelDate:date,routeArrivalDate:undefined}))}));
              }} required />
          </label>
          {draft.legs.length < 3 && <div className="rr-fg-label">
            <span>Connecting train</span>
            <button type="button" className="secondary-button rr-fg-add-btn" onClick={addLeg} disabled={saving}>
              <Plus size={14}/> Add leg {draft.legs.length + 1}
            </button>
          </div>}
          <label className="rr-fg-label rr-buffer-field">
            <span>Transfer buffer <output className="rr-buffer-output">{draft.buffer} min</output></span>
            <input
              aria-label="Transfer buffer"
              type="range"
              min="5"
              max="30"
              value={Math.max(5, Math.min(30, draft.buffer))}
              onChange={e => setDraft(j => ({ ...j, buffer: +e.target.value }))}
              className="rr-buffer-range"
            />
          </label>
          {typeof onToggleMonitoring === 'function' && (
            <button type="button" role="switch" aria-checked={monitoringEnabled} className="rr-setup-switch rr-fg-span-all" onClick={onToggleMonitoring}>
              <span className="rr-setup-switch-text"><strong>Proactive alerts</strong><span className="rr-setup-switch-meta">{monitoringEnabled ? 'Live monitoring · Auto-check every 5 min' : 'Live monitoring · Paused'}</span></span>
              <span aria-hidden="true" className={'rr-switch-track' + (monitoringEnabled ? ' is-on' : '')}><span className="rr-switch-knob"/></span>
            </button>
          )}
        </div>
        <div className="rr-fg-footer">
          <div className="rr-fg-footer-left">
            <button
              type="button"
              className="secondary-button"
              disabled={isFillingAny}
              onClick={() => leg1 && autoFillLeg(leg1)}
            >
              <RefreshCw size={13} className={isFillingAny ? 'spin' : ''} />
              {isFillingAny ? 'Loading…' : 'Auto-fill'}
            </button>
          </div>
          <button className="primary-button" disabled={saving}>
            {saving ? 'Verifying route…' : 'Save journey'} <ArrowRight size={14} />
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose?.()}>
      <form className="editor mj-editor" onSubmit={submit}>
        {!inline && (
          <div className="editor-head">
            <div>
              <span className="label">TRIP DETAILS</span>
              <h2>{journey ? 'Edit your journey' : 'Plan a journey'}</h2>
            </div>
            <button type="button" className="icon-button" onClick={onClose} aria-label="Close editor">
              <X size={17} />
            </button>
          </div>
        )}

        {error && (
          <div className="mj-editor-error" role="alert">
            <TriangleAlert size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <div className="mj-editor-meta">
          <label>
            JOURNEY DATE
            <input
              type="date"
              value={draft.date}
              onChange={e => setDraft(j => ({ ...j, date: e.target.value }))}
              required
            />
          </label>
          <label className="rr-buffer-field">
            <span>{inline ? 'Transfer buffer' : 'TRANSFER BUFFER (MIN)'} <output className="rr-buffer-output">{draft.buffer} min</output></span>
            {inline ? (
              <input
                aria-label="Transfer buffer"
                type="range"
                min="2"
                max="30"
                value={Math.min(30, draft.buffer)}
                onChange={e => setDraft(j => ({ ...j, buffer: +e.target.value }))}
                className="rr-buffer-range"
              />
            ) : (
              <div className="mj-editor-buffer">
                <input
                  type="range"
                  min="2"
                  max="30"
                  value={Math.min(30, draft.buffer)}
                  onChange={e => setDraft(j => ({ ...j, buffer: +e.target.value }))}
                />
                <b>{draft.buffer} min</b>
              </div>
            )}
          </label>
          {inline && typeof onToggleMonitoring === 'function' && (
            <button type="button" role="switch" aria-checked={monitoringEnabled} className="rr-setup-switch" onClick={onToggleMonitoring}>
              <span className="rr-setup-switch-text"><strong>Proactive alerts</strong><span className="rr-setup-switch-meta">Live monitoring · Auto-check every 5 min</span></span>
              <span aria-hidden="true" className={'rr-switch-track' + (monitoringEnabled ? ' is-on' : '')}><span className="rr-switch-knob"/></span>
            </button>
          )}
        </div>

        <div className="legs-head">
          <span className="label">TRAIN LEGS ({draft.legs.length})</span>
          <button type="button" className="add-leg" onClick={addLeg} disabled={draft.legs.length >= 3}>
            <Plus size={13} /> Add connecting train
          </button>
        </div>

        <div className="mj-editor-legs">
          {draft.legs.map((l, i) => {
            const fCode = extractStationCode(l.from) || '';
            const tCode = extractStationCode(l.to) || '';
            const isFilling = autofillingId === l.id;
            return (
              <div className="leg-editor mj-leg-card" key={l.id}>
                <div className="leg-title">
                  <span className="mj-leg-badge">
                    <TrainFront size={13} aria-hidden="true" /> Leg {i + 1}
                    {l.trainName ? <small>· {l.trainName}</small> : null}
                  </span>
                  {i > 0 && (
                    <button type="button" className="mj-leg-remove" onClick={() => deleteLeg(l.id)} aria-label="Remove leg">
                      <Trash2 size={13} /> Remove
                    </button>
                  )}
                </div>

                <div className="mj-leg-train-row">
                  <label>
                    TRAIN NAME OR NUMBER
                    <TrainInput placeholder="Name or number" value={l.train}
                      onValue={train => updateLeg(l.id, { train })} required
                    />
                  </label>
                  <button
                    type="button"
                    className="secondary-button mj-autofill-btn"
                    disabled={isFilling}
                    onClick={() => autoFillLeg(l)}
                    title="Auto-fill route and timings from NTES"
                  >
                    <RefreshCw size={13} className={isFilling ? 'spin' : ''} />
                    {isFilling ? 'Loading…' : 'Auto-fill'}
                  </button>
                </div>

                <div className="form-grid leg-fields">
                  <label>
                    FROM
                    <StationAutocomplete
                      value={l.from}
                      excludeCode={tCode}
                      onChange={v => updateLeg(l.id, { from: v, fromCode: extractStationCode(v) || '', stationFromCode: extractStationCode(v) || '' })}
                      placeholder="Station name or code"
                      required
                    />
                  </label>
                  <label>
                    TO
                    <StationAutocomplete
                      value={l.to}
                      excludeCode={fCode}
                      onChange={v => updateLeg(l.id, { to: v, toCode: extractStationCode(v) || '', stationToCode: extractStationCode(v) || '' })}
                      placeholder="Station name or code"
                      required
                    />
                  </label>
                  <label>
                    LEG DATE
                    <input
                      type="date"
                      value={l.journeyDate || draft.date}
                      onChange={e => updateLeg(l.id, { journeyDate: e.target.value, travelDate: e.target.value })}
                      required
                    />
                  </label>
                  <label>
                    DEPARTURE
                    <input
                      type="time"
                      value={l.departure}
                      onChange={e => updateLeg(l.id, { departure: e.target.value })}
                      required
                    />
                  </label>
                  <label>
                    ARRIVAL
                    <input
                      type="time"
                      value={l.arrival}
                      onChange={e => updateLeg(l.id, { arrival: e.target.value })}
                      required
                    />
                  </label>
                </div>
              </div>
            );
          })}
        </div>

        <div className="editor-actions">
          {!inline && (
            <button type="button" className="secondary-button" onClick={onClose}>
              Cancel
            </button>
          )}
          <button className="primary-button" disabled={saving}>
            {saving ? 'Verifying route…' : 'Save journey'} <ArrowRight size={14} />
          </button>
        </div>
      </form>
    </div>
  );
}
