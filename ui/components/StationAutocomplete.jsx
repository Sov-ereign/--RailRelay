import React, { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../services/api.js';

/**
 * Custom styled station autocomplete replacing native <datalist>.
 * Features per-field state, 120ms debounce, AbortController cancellation,
 * keyboard navigation (ArrowUp/ArrowDown/Enter/Escape), and click-outside close.
 */
export default function StationAutocomplete({
  value,
  onChange,
  onSelect,
  excludeCode = '',
  placeholder = 'Station name or code',
  required = false,
  minChars = 1,
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const wrapRef = useRef(null);
  const inputRef = useRef(null);
  const abortRef = useRef(null);
  const skipNextFetchRef = useRef(false);
  const isSelected = String(value || '').includes(' · ');

  // Close on click outside
  useEffect(() => {
    const onDocDown = e => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, []);

  // Debounced fetch with stale request cancellation
  useEffect(() => {
    if (skipNextFetchRef.current) {
      skipNextFetchRef.current = false;
      return undefined;
    }
    const q = String(value || '').trim();
    // Extract search query if user already picked "CODE · Name"
    if (q.includes(' · ') || q.length < minChars) {
      abortRef.current?.abort();
      setItems([]);
      setLoading(false);
      setActiveIndex(-1);
      return undefined;
    }

    const timer = setTimeout(async () => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      try {
        const res = await apiFetch(`/api/stations?q=${encodeURIComponent(q)}`, { signal: controller.signal });
        if (!res.ok) return;
        const json = await res.json();
        const excluded = String(excludeCode || '').trim().toUpperCase();
        const rawList = Array.isArray(json?.data) ? json.data : [];
        const list = excluded ? rawList.filter(s => String(s?.code || '').toUpperCase() !== excluded) : rawList;
        setItems(list);
        setActiveIndex(list.length > 0 ? 0 : -1);
      } catch (err) {
        if (err?.name !== 'AbortError') {
          setItems([]);
        }
      } finally {
        if (abortRef.current === controller) {
          setLoading(false);
        }
      }
    }, 120);

    return () => clearTimeout(timer);
  }, [value, minChars]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const pick = station => {
    const label = station.code ? `${station.code} · ${station.name}` : station.name;
    skipNextFetchRef.current = true;
    setOpen(false);
    setItems([]);
    setActiveIndex(-1);
    onChange(label);
    onSelect?.(station, label);
  };

  const clearSelection = () => {
    skipNextFetchRef.current = true;
    setOpen(false);
    setItems([]);
    setActiveIndex(-1);
    onChange('');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const onKeyDown = e => {
    if (isSelected) {
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        clearSelection();
      }
      return;
    }
    if (!open || items.length === 0) {
      if (e.key === 'ArrowDown' && items.length > 0) setOpen(true);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex(prev => (prev + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex(prev => (prev <= 0 ? items.length - 1 : prev - 1));
    } else if (e.key === 'Enter' && activeIndex >= 0 && items[activeIndex]) {
      e.preventDefault();
      pick(items[activeIndex]);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  const showMenu = open && !isSelected && String(value || '').trim().length >= minChars && (loading || items.length > 0);

  return (
    <div className={`stn-ac ${isSelected ? 'is-selected' : ''}`} ref={wrapRef}>
      <input
        ref={inputRef}
        value={value}
        readOnly={isSelected}
        onChange={e => {
          if (isSelected) return;
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => {
          if (!isSelected && (items.length > 0 || loading)) setOpen(true);
        }}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        autoComplete="off"
        required={required}
        role="combobox"
        aria-expanded={showMenu}
        aria-autocomplete="list"
      />
      {isSelected && (
        <button
          type="button"
          className="stn-ac-clear"
          aria-label="Clear selected station"
          title="Clear station"
          onClick={clearSelection}
        >
          ×
        </button>
      )}
      {showMenu && (
        <ul className="stn-ac-menu" role="listbox">
          {loading && items.length === 0 && (
            <li className="stn-ac-status">Searching stations…</li>
          )}
          {items.map((s, idx) => {
            const sub = [s.city, s.state].filter(Boolean).join(', ');
            return (
              <li
                key={`${s.code || 'nc'}-${s.name}-${idx}`}
                role="option"
                aria-selected={idx === activeIndex}
                className={`stn-ac-item ${idx === activeIndex ? 'is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseDown={e => {
                  e.preventDefault();
                  pick(s);
                }}
              >
                <span className="stn-ac-code">{s.code || '—'}</span>
                <span className="stn-ac-meta">
                  <b>{s.name}</b>
                  {sub && <small>{sub}</small>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
