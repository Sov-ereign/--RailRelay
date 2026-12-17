import React from 'react';
import { ArrowRight, Check, RefreshCw, Search, TrainFront, TriangleAlert } from 'lucide-react';
import { levelClass } from '../domain/journey.js';

const fmtDur = min => (min ? `${Math.floor(min / 60)}h ${min % 60}m` : '');

export default function RiskPanel({ risk, journey, alternatives, onFindAlternatives, onSelectAlternative }) {
  const legs = journey?.legs || [];
  const connIndex = Number.isInteger(risk?.index) ? risk.index : 0;
  const next = legs[connIndex + 1] || legs[1];
  const target = next || legs[0];
  const requiredBuffer = risk?.requiredBuffer ?? journey?.buffer ?? 8;
  const margin = risk?.margin !== undefined ? risk.margin : risk?.slack ?? null;
  const transferWindow =
    risk?.transferWindow !== undefined
      ? risk.transferWindow
      : margin !== null
        ? margin + requiredBuffer
        : null;
  const pct =
    transferWindow === null
      ? 100
      : Math.min(100, Math.max(3, (Math.max(0, transferWindow) / (requiredBuffer + 12)) * 100));
  const marginLabel =
    margin === null
      ? risk?.connectionCount > 0 || legs.length > 1
        ? 'Timing unverified'
        : 'Final destination'
      : `Buffer margin ${margin >= 0 ? `+${margin}` : margin} min`;
  const alts = alternatives?.alternatives || [];
  const loading = Boolean(alternatives?.loading);

  return (
    <div className="risk-grid">
      <section className={`risk-card level-${levelClass(risk.level)}`}>
        <div className="risk-top">
          <span className="risk-symbol">
            {risk.level === 'LOW' ? <Check size={15} /> : <TriangleAlert size={15} />}
          </span>
          <b>{risk.level}</b>
          <span className="confidence">ESTIMATED FROM SCHEDULE + BUFFER</span>
        </div>
        <h3>
          {risk.level === 'LOW'
            ? 'Your connection looks manageable.'
            : risk.level === 'MISSED'
              ? 'Your connection is likely missed.'
              : 'Your connection needs attention.'}
        </h3>
        <p>{risk.text}</p>
        <div className="meter">
          <span>TRANSFER WINDOW</span>
          <b>{transferWindow === null ? '—' : `${Math.max(0, transferWindow)} min`}</b>
        </div>
        <div className="meter-line">
          <i style={{ width: `${pct}%` }} />
        </div>
        <div className="risk-foot">
          <span>
            Required buffer <b>{requiredBuffer} min</b>
          </span>
          <span>{marginLabel}</span>
        </div>
      </section>

      <section className="backup-card">
        <div className="backup-head">
          <div>
            <span className="label">NEXT SERVICE TO CONSIDER</span>
            <h3>
              {legs.length > 1
                ? risk.level === 'LOW'
                  ? 'Your onward service & backups'
                  : `If you miss ${next?.train || 'your connection'}`
                : `Alternative trains for ${target?.train || 'this route'}`}
            </h3>
          </div>
          {target && (
            <button
              type="button"
              className="notify-chip-btn"
              disabled={loading}
              onClick={() => onFindAlternatives?.({ nextDay: false, fresh: Boolean(alternatives?.available) })}
              title="Search live alternative trains"
            >
              {loading ? <RefreshCw size={11} className="spin" /> : <Search size={11} />}
              {alternatives?.available ? 'Refresh' : 'Find backups'}
            </button>
          )}
        </div>

        {next && (
          <div className="backup-service">
            <div>
              <b>{next.departure}</b>
              <small>BOOKED</small>
            </div>
            <i />
            <div>
              <b>
                {next.train ? `${next.train} · ` : ''}
                {next.operator || 'Train service'}
              </b>
              <small>
                {next.from} → {next.to}
                {next.platform ? ` · Plf ${next.platform}` : ''}
              </small>
            </div>
          </div>
        )}

        {loading && (
          <div className="alt-state">
            Searching catchable trains between {target?.from} and {target?.to}…
          </div>
        )}

        {!loading && alternatives?.error && <div className="alt-state alt-error">{alternatives.error}</div>}

        {!loading && alternatives && !alternatives.available && !alternatives.error && (
          <div className="alt-state">
            {alternatives.message || 'Alternative suggestions are unavailable for this route.'}
          </div>
        )}

        {!loading && alternatives?.available && alts.length === 0 && (
          <div className="alt-empty">
            <p>
              No catchable trains left on {alternatives.date} after {alternatives.after || 'arrival'}.
            </p>
            {!alternatives.nextDay && (
              <button
                type="button"
                className="notify-chip-btn primary"
                onClick={() => onFindAlternatives?.({ nextDay: true, fresh: false })}
              >
                Check tomorrow&apos;s trains <ArrowRight size={11} />
              </button>
            )}
          </div>
        )}

        {!loading && alternatives?.available && alts.length > 0 && (
          <div className="alt-list">
            {alts.map(alt => (
              <div className="alt-row" key={`${alt.trainNumber}-${alt.departure}`}>
                <div className="alt-times">
                  <b>{alt.expectedDeparture !== alt.departure ? alt.expectedDeparture : alt.departure}</b>
                  <small>{alt.expectedDeparture !== alt.departure ? `sched ${alt.departure}` : `arr ${alt.arrival}`}</small>
                </div>
                <div className="alt-info">
                  <b>
                    {alt.trainNumber} · {alt.trainName}
                  </b>
                  <small>
                    {alt.departure} → {alt.arrival}
                    {alt.durationMinutes ? ` · ${fmtDur(alt.durationMinutes)}` : ''}
                    {alt.delayMinutes > 0 ? ` · +${alt.delayMinutes}m` : ' · On time'}
                    {alt.platform ? ` · Plf ${alt.platform}` : ''}
                  </small>
                  {alt.waitMinutes !== null && (
                    <span className={`alt-wait ${alt.meetsBuffer ? 'ok' : 'tight'}`}>
                      {alt.waitMinutes} min after {legs.length > 1 ? 'arrival' : 'booked departure'}
                      {alt.meetsBuffer ? ' · Fits buffer' : ' · Tight'}
                    </span>
                  )}
                </div>
                <button type="button" className="alt-use-btn" onClick={() => onSelectAlternative?.(alt)}>
                  <TrainFront size={11} /> Use
                </button>
              </div>
            ))}
            <div className="alt-foot">
              <span>
                {alternatives.nextDay ? `Next-day trains (${alternatives.date})` : `Same-day trains (${alternatives.date})`}
              </span>
              {!alternatives.nextDay && (
                <button
                  type="button"
                  className="alt-link-btn"
                  onClick={() => onFindAlternatives?.({ nextDay: true, fresh: false })}
                >
                  Check tomorrow
                </button>
              )}
            </div>
          </div>
        )}

        {!alternatives && !loading && (
          <div className="backup-meta">
            {['HIGH RISK', 'MISSED'].includes(risk.level)
              ? 'Click “Find backups” to look up catchable Indian Railways alternatives.'
              : 'Check “Find backups” anytime to see later departures on this segment without spending API quota automatically.'}
          </div>
        )}
      </section>
    </div>
  );
}
