import React from 'react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { istToday, shiftDate } from '../domain/runDate.js';

export default function RunDatePicker({date, onChange, busy, error}) {
  const today = istToday();
  const choices = ['Yesterday', 'Today', 'Tomorrow'];
  const select = value => { if (value && value !== date) onChange(value); };
  return <div className="run-date" role="group" aria-label="Train start date" aria-busy={busy}>
    <div className="run-date-row">
      <button type="button" aria-label="Previous date" onClick={()=>select(shiftDate(date,-1))}><ChevronLeft size={17}/></button>
      {choices.map((text, i) => {
        const value = shiftDate(today,i-1);
        return <button type="button" key={text} aria-pressed={date===value} onClick={()=>select(value)}>{text}</button>;
      })}
      <button type="button" aria-label="Next date" onClick={()=>select(shiftDate(date,1))}><ChevronRight size={17}/></button>
      <label className="run-calendar">
        <CalendarDays size={16}/><span>Select date</span>
        <input aria-label="Choose train start date" type="date" value={date}
          onClick={e=>{try{e.currentTarget.showPicker?.();}catch{ /* Native picker fallback. */ }}}
          onChange={e=>select(e.target.value)}/>
      </label>
    </div>
    {busy && <small role="status">Loading timetable…</small>}
    {!busy && error && <small role="alert">{error}</small>}
  </div>;
}
