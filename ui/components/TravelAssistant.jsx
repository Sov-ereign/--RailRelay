import React, { useEffect, useState } from 'react';
import { ArrowRight, Bell, RefreshCw, Send, Sparkles, X } from 'lucide-react';
import { authenticatedApiFetch } from '../services/api.js';
import { summarizeAlerts } from '../domain/journey.js';

const QUICK_PROMPTS = [
 'What if delay grows 10m?',
 'Weather impact?',
 'Backup options?'
];

export default function TravelAssistant({
 open,
 mode = 'briefing',
 onChangeMode,
 onClose,
 journey,
 riskSummary,
 statusData,
 weather,
 alternatives,
 alerts,
 onAction
}) {
 const [question, setQuestion] = useState('');
 const [busy, setBusy] = useState(false);
 const [reply, setReply] = useState(null);
 const [error, setError] = useState('');

 const fetchAssistant = async (targetMode, customQuestion = '') => {
  setBusy(true);
  setError('');
  try {
   const r = await authenticatedApiFetch('/api/assistant', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
     mode: targetMode,
     question: customQuestion,
     journey,
     riskSummary,
     statusData,
     weather,
     alternatives,
     alerts: alerts.slice(0, 10)
    })
   });
   const body = await r.json().catch(() => ({}));
   if (!r.ok) throw new Error(body.error || `Assistant unavailable (${r.status})`);
   setReply(body);
  } catch (e) {
   const fallbackDigest = summarizeAlerts(alerts);
   setError(e.message || 'Could not reach assistant service.');
   setReply({
    provider: 'offline',
    headline: riskSummary?.worst?.level === 'LOW' ? 'Journey on track' : 'Connection needs attention',
    summary: riskSummary?.worst?.text || 'Monitor live status updates for your itinerary.',
    alertSummary: fallbackDigest.text,
    actions: []
   });
  } finally {
   setBusy(false);
  }
 };

 useEffect(() => {
  if (!open) return;
  fetchAssistant(mode);
 }, [open, mode, journey?.legs, journey?.buffer, statusData?.lastUpdatedAt, alerts.length]);

 if (!open) return null;

 const ask = e => {
  e.preventDefault();
  const q = question.trim();
  if (!q || busy) return;
  fetchAssistant('chat', q);
  setQuestion('');
 };

 const providerLabel = reply?.provider === 'gemini' ? 'GEMINI AI' : 'SMART BRIEFING';

 return (
  <div className="assistant-panel" role="dialog" aria-label="AI Travel Assistant">
   <div className="notify-head">
    <div>
     <span className="label">AI TRAVEL ASSISTANT · {providerLabel}</span>
     <h3>{reply?.headline || 'Analyzing your journey…'}</h3>
    </div>
    <button type="button" className="icon-button" onClick={onClose} aria-label="Close assistant">
     <X size={15} />
    </button>
   </div>

   <div className="assistant-tabs">
    <button type="button" className={mode === 'briefing' ? 'active' : ''} onClick={() => onChangeMode?.('briefing')}>
     <Sparkles size={11} /> Journey brief
    </button>
    <button type="button" className={mode === 'alerts' ? 'active' : ''} onClick={() => onChangeMode?.('alerts')}>
     <Bell size={11} /> Alert summary ({alerts.length})
    </button>
    <button type="button" className="assistant-refresh" disabled={busy} onClick={() => fetchAssistant(mode)} title="Regenerate briefing">
     <RefreshCw size={11} className={busy ? 'spin' : ''} />
    </button>
   </div>

   <div className="assistant-body">
    {busy && !reply && <p className="assistant-muted">Summarizing live status, weather, and alerts…</p>}
    {reply && (
     <>
      <p className="assistant-summary">{reply.summary}</p>
      {mode === 'briefing' && reply.alertSummary && (
       <div className="assistant-digest">
        <span className="label">ALERT DIGEST</span>
        <p>{reply.alertSummary}</p>
       </div>
      )}
      {error && <small className="assistant-warn">{error}</small>}
      {Array.isArray(reply.actions) && reply.actions.length > 0 && (
       <div className="assistant-actions">
        {reply.actions.map(act => (
         <button key={act.type} type="button" className="notify-chip-btn primary" onClick={() => onAction?.(act.type)}>
          {act.label} <ArrowRight size={11} />
         </button>
        ))}
       </div>
      )}
     </>
    )}
   </div>

   <div className="assistant-prompts">
    {QUICK_PROMPTS.map(p => (
     <button key={p} type="button" className="assistant-prompt-chip" disabled={busy} onClick={() => fetchAssistant('chat', p)}>
      {p}
     </button>
    ))}
   </div>

   <form className="assistant-form" onSubmit={ask}>
    <input
     value={question}
     onChange={e => setQuestion(e.target.value)}
     placeholder="Ask about delays, weather, backups…"
     maxLength={240}
    />
    <button type="submit" className="primary-button" disabled={busy || !question.trim()} aria-label="Ask assistant">
     <Send size={13} />
    </button>
   </form>
  </div>
 );
}
