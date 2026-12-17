import React from 'react';
import { Check, TriangleAlert } from 'lucide-react';
import { levelClass } from '../domain/journey.js';

export default function RiskPanel({ risk, journey }) {
  const connIndex = Number.isInteger(risk?.index) ? risk.index : 0;
  const next = journey?.legs?.[connIndex + 1] || journey?.legs?.[1];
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
      ? risk?.connectionCount > 0 || (journey?.legs?.length || 0) > 1
        ? 'Timing unverified'
        : 'Final destination'
      : `Buffer margin ${margin >= 0 ? `+${margin}` : margin} min`;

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
        <span className="label">NEXT SERVICE TO CONSIDER</span>
        <h3>{risk.level === 'LOW' ? 'Your backup plan' : `If you miss ${next?.train || 'your connection'}`}</h3>
        {next ? (
          <div className="backup-service">
            <div>
              <b>{next.departure}</b>
              <small>DEPARTS</small>
            </div>
            <i />
            <div>
              <b>{next.operator || 'Train service'}</b>
              <small>
                {next.from} → {next.to}
              </small>
            </div>
          </div>
        ) : (
          <p>Add a connecting leg to see onward services.</p>
        )}
        <div className="backup-meta">Schedule suggestions require a verified rail timetable feed.</div>
      </section>
    </div>
  );
}
