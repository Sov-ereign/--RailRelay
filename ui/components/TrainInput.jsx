import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

let directory;
export default function TrainInput({ value = '', onValue, allowStation = false, onPick, ...props }) {
  const ref = useRef(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [lookup, setLookup] = useState(() => directory);
  const [position, setPosition] = useState(null);
  const matches = useMemo(() => open && lookup ? lookup(value) : [], [open, lookup, value]);
  const show = open && position && (matches.length || (!allowStation && /^[a-z]/i.test(value) && value.length >= 2));
  useEffect(() => {
    if (!open) return;
    if (!lookup) import('../services/trainSearch.js').then(m => {
      directory = m.searchTrains;
      setLookup(() => directory);
    }).catch(() => setLookup(() => () => []));
    const place = () => {
      const r = ref.current.getBoundingClientRect();
      const width = Math.min(innerWidth - 24, Math.max(300, r.width));
      const above = innerHeight - r.bottom < 210 && r.top > innerHeight - r.bottom;
      setPosition({ width, left: Math.max(12, Math.min(r.left, innerWidth - width - 12)),
        top: above ? undefined : r.bottom + 5, bottom: above ? innerHeight - r.top + 5 : undefined,
        maxHeight: Math.min(280, (above ? r.top : innerHeight - r.bottom) - 16) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, lookup]);
  useEffect(() => {
    const valid = allowStation || !value || /^(?=.*\d)[0-9A-Za-z\s_/-]{1,20}$/.test(value.trim());
    ref.current.setCustomValidity(valid ? '' : 'Select a matching train or enter its number.');
  }, [value, allowStation]);
  const pick = item => {
    onValue(item.number);
    setOpen(false);
    setActive(-1);
    onPick?.(item.number);
  };
  return <>
    <input {...props} ref={ref} value={value} autoComplete="off" role="combobox"
      aria-autocomplete="list" aria-expanded={Boolean(show)} aria-controls={show ? id : undefined}
      aria-activedescendant={show && matches[active] ? id + active : undefined}
      maxLength={80} onFocus={() => setOpen(true)} onBlur={() => { setOpen(false); setActive(-1); }}
      onChange={e => { onValue(e.target.value); setActive(-1); setOpen(true); }}
      onKeyDown={e => {
        if (e.key === 'Escape') { setOpen(false); setActive(-1); }
        if (matches.length && ['ArrowDown','ArrowUp'].includes(e.key)) {
          e.preventDefault();
          const next = e.key === 'ArrowDown' ? (active + 1) % matches.length : active <= 0 ? matches.length - 1 : active - 1;
          setActive(next);
          document.getElementById(id + next)?.scrollIntoView({block:'nearest'});
        }
        if (e.key === 'Enter' && matches[active]) { e.preventDefault(); pick(matches[active]); }
      }}/>
    {Boolean(show) && createPortal(<div id={id} className="train-matches" style={position} role="listbox" aria-label="Matching trains">
      {matches.map((item,i) => <div key={item.number} id={id+i} role="option" aria-selected={i===active}
        onMouseDown={e=>e.preventDefault()} onClick={()=>pick(item)}>
        <b>{item.number}</b> {item.name}
      </div>)}
      {!matches.length && <div>{lookup ? 'No matching names. Try a shorter name or train number.' : 'Loading trains…'}</div>}
    </div>, document.body)}
  </>;
}
