import React from 'react';
import { Check, TrainFront, TriangleAlert } from 'lucide-react';
import { levelClass } from '../domain/journey.js';

/**
 * Smart Connection Risk panel:
 * - Multi-leg journeys: full risk meter card with transfer window, buffer & onward booked train.
 * - Single-leg journeys: slim single-line status bar so Fog Mode sits high above the fold.
 */
export default function RiskPanel({ risk, journey, onOpenLiveStatus }) {
  const legs = journey?.legs || [];
  const connIndex = Number.isInteger(risk?.index) ? risk.index : 0;
  const next = legs[connIndex + 1] || legs[1] || null;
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
        : 'Direct journey'
      : `Buffer margin ${margin >= 0 ? `+${margin}` : margin} min`;

  // Slim banner for single-leg journeys
  if (legs.length <= 1) {
    const leg = legs[0];
    const delay = Number(leg?.delay || 0);
    const tone = delay >= 10 ? 'high' : delay > 0 ? 'moderate' : 'low';
    return (
      <div className={`risk-slim level-${tone}`} role="status">
        <span className="risk-symbol">
          {delay >= 10 ? <TriangleAlert size={14} /> : <Check size={14} />}
        </span>
        <b>{delay >= 10 ? `${delay}m late` : delay > 0 ? `+${delay}m` : 'On time'}</b>
        <span className="risk-slim-text">
          {delay >= 10
            ? 'Direct journey — Fog Mode checks faster trains along your route below.'
            : 'Direct journey — no connection changes required.'}
        </span>
      </div>
    );
  }

  return (
    <div className="risk-grid is-single">
      <section className={`risk-card level-${levelClass(risk.level)}`}>
        <div className="risk-top">
          <span className="risk-symbol">
            {risk.level === 'LOW' ? <Check size={15} /> : <TriangleAlert size={15} />}
          </span>
          <b>{risk.level}</b>
          <span className="confidence">CONNECTION RISK · LIVE + BUFFER</span>
        </div>
        <h3>
          {risk.level === 'LOW'
            ? 'Your connection looks manageable.'
            : risk.level === 'MISSED'
              ? 'Your connection is likely missed.'
              : 'Your connection needs attention.'}
        </h3>
        <p>{risk.text}</p>

        {next && (
          <div className="backup-service">
            <div>
              <b>{next.departure}</b>
              <small>BOOKED{next.boardingDate && ` · ${next.boardingDate}`}</small>
            </div>
            <i />
            <div>
              <b>
                {next.train ? `${next.train} · ` : ''}
                {next.trainName || next.operator || 'Onward train'}
              </b>
              <small>
                {next.from} → {next.to}
                {next.platform ? ` · PF ${next.platform}` : ''}
              </small>
            </div>
            {next.train && typeof onOpenLiveStatus === 'function' && (
              <button
                type="button"
                className="secondary-button risk-live-btn"
                onClick={() => onOpenLiveStatus(next.train)}
              >
                <TrainFront size={13} aria-hidden="true" /> Live status
              </button>
            )}
          </div>
        )}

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
    </div>
  );
}
