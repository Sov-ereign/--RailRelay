import React, { useState } from 'react';
import { ArrowRight, Plus, Trash2, X } from 'lucide-react';
import { createDraftJourney } from '../domain/journey.js';

export default function JourneyEditor({ journey, onSave, onClose }) {
 const [draft, setDraft] = useState(() => journey ? structuredClone(journey) : createDraftJourney());

 const addLeg = () => setDraft(j => ({
  ...j,
  legs: [...j.legs, {
   id: Date.now(),
   from: j.legs.at(-1)?.to || '',
   to: '',
   operator: 'Indian Railways',
   train: '',
   departure: '14:00',
   arrival: '18:00',
   delay: 0,
   platform: ''
  }]
 }));

 const deleteLeg = id => setDraft(j => ({ ...j, legs: j.legs.filter(l => l.id !== id) }));

 const submit = e => {
  e.preventDefault();
  onSave?.(draft);
  onClose();
 };

 return (
  <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
   <form className="editor" onSubmit={submit}>
    <div className="editor-head">
     <div>
      <span className="label">TRIP DETAILS</span>
      <h2>{journey ? 'Edit your journey' : 'Add a journey'}</h2>
     </div>
     <button type="button" className="icon-button" onClick={onClose}><X size={17} /></button>
    </div>

    <div className="form-grid">
     <label>Starting station<input placeholder="e.g. Gwalior Jn" value={draft.source} onChange={e => setDraft(j => ({ ...j, source: e.target.value }))} required /></label>
     <label>Destination<input placeholder="e.g. New Delhi" value={draft.destination} onChange={e => setDraft(j => ({ ...j, destination: e.target.value }))} required /></label>
     <label>Journey date<input type="date" value={draft.date} onChange={e => setDraft(j => ({ ...j, date: e.target.value }))} required /></label>
     <label>Transfer buffer (minutes)<input type="number" min="1" max="90" value={draft.buffer} onChange={e => setDraft(j => ({ ...j, buffer: +e.target.value }))} /></label>
    </div>

    <div className="legs-head">
     <span className="label">TRAIN LEGS</span>
     <button type="button" className="add-leg" onClick={addLeg}><Plus size={13} /> Add train leg</button>
    </div>

    {draft.legs.map((l, i) => (
     <div className="leg-editor" key={l.id}>
      <div className="leg-title">
       <b>Leg {i + 1}</b>
       {draft.legs.length > 1 && <button type="button" onClick={() => deleteLeg(l.id)} aria-label="Remove leg"><Trash2 size={13} /></button>}
      </div>
      <div className="form-grid leg-fields">
       <label>From<input placeholder="e.g. Gwalior Jn" value={l.from} onChange={e => setDraft(j => ({ ...j, legs: j.legs.map(x => x.id === l.id ? { ...x, from: e.target.value } : x) }))} required /></label>
       <label>To<input placeholder="e.g. New Delhi" value={l.to} onChange={e => setDraft(j => ({ ...j, legs: j.legs.map(x => x.id === l.id ? { ...x, to: e.target.value } : x) }))} required /></label>
       <label>Operator<input placeholder="Indian Railways" value={l.operator} onChange={e => setDraft(j => ({ ...j, legs: j.legs.map(x => x.id === l.id ? { ...x, operator: e.target.value } : x) }))} /></label>
       <label>Train number<input placeholder="e.g. 12919" value={l.train} onChange={e => setDraft(j => ({ ...j, legs: j.legs.map(x => x.id === l.id ? { ...x, train: e.target.value } : x) }))} required /></label>
       <label>Departure<input type="time" value={l.departure} onChange={e => setDraft(j => ({ ...j, legs: j.legs.map(x => x.id === l.id ? { ...x, departure: e.target.value } : x) }))} required /></label>
       <label>Arrival<input type="time" value={l.arrival} onChange={e => setDraft(j => ({ ...j, legs: j.legs.map(x => x.id === l.id ? { ...x, arrival: e.target.value } : x) }))} required /></label>
       <label>Current delay (min)<input type="number" min="0" max="360" value={l.delay} onChange={e => setDraft(j => ({ ...j, legs: j.legs.map(x => x.id === l.id ? { ...x, delay: +e.target.value } : x) }))} /></label>
      </div>
     </div>
    ))}

    <div className="editor-actions">
     <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
     <button className="primary-button">Save journey <ArrowRight size={14} /></button>
    </div>
   </form>
  </div>
 );
}
