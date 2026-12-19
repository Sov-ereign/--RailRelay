import React from 'react';
import { Check, TrainFront, TriangleAlert } from 'lucide-react';
import { levelClass, minutesOfDay, formatMinutes } from '../domain/journey.js';
import ConnectionIllustration from './ConnectionIllustration.jsx';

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
  const visualTone = risk.level==='MISSED'?'missed':risk.level==='LOW'?'safe':'tight';
  const incoming=legs[connIndex];
  const arrival=minutesOfDay(incoming?.arrival,null);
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
      <section className={`risk-card level-${levelClass(risk.level)} connection-card`} data-connection-state={visualTone}>
        <div className="connection-hero">
          <ConnectionIllustration tone={visualTone} />
          <div className="connection-message">
           <span className="rr-pill">● {margin===null?'Timing unverified':visualTone==='safe'?'Safe connection':visualTone==='missed'?'Missed connection':risk.level==='HIGH RISK'?'High risk':'Tight connection'}</span>
           <h3>{margin===null?'Check your train times':visualTone==='safe'?'You have time to transfer':visualTone==='missed'?'Connection likely missed':'Your transfer is tight'}</h3>
           <p>{margin===null?risk.text:<><strong>{Math.abs(margin)} min</strong> {margin<0?'short of your buffer':'buffer remaining'} · {Math.max(0,transferWindow)} min between trains</>}</p>
          </div>
        </div>
        <div className="meter-line"><i style={{width:margin===null?'0%':pct+'%'}}/></div>
        <dl>
         <div><dt>Leg {connIndex+1} ETA</dt><dd>{arrival===null?'—':formatMinutes(arrival+Number(incoming.delay||0))}</dd><small>{incoming.train}</small></div>
         <div><dt>Platform transfer</dt><dd>{risk.station||incoming.to}</dd><small>{requiredBuffer} min buffer</small></div>
         <div><dt>Leg {connIndex+2} booked</dt><dd>{next.departure}</dd><small>{next.train}{next.platform&&' · PF '+next.platform}</small></div>
        </dl>
      </section>
    </div>
  );
}
