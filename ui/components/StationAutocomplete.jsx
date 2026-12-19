import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, LoaderCircle, MapPin, Search } from 'lucide-react';
import { apiFetch } from '../services/api.js';
import {
  buildStationSearchUrl,
  getSelectedStationCode,
  normalizeStationSearchResponse,
  stationSearchErrorMessage,
} from '../services/stationSearch.js';

const DEBOUNCE_MS = 300;
const suggestionCache = new Map();

export function clearStationSuggestionCache() {
  suggestionCache.clear();
}
export default function StationAutocomplete({
  id,
  value = '',
  selectedStation = null,
  onValueChange,
  onStationSelect,
  placeholder = 'Station name or code',
  className = '',
  required = false,
  disabled = false,
}) {
  const generatedId = useId();
  const inputId = id || `station-search-${generatedId}`;
  const listId = `${inputId}-suggestions`;
  const wrapperRef = useRef(null);
  const sequenceRef = useRef(0);
  const suppressNextSearchRef = useRef(false);
  const [suggestions, setSuggestions] = useState([]);
  const [loading, setLoading] = useState(false);
  const [requestError, setRequestError] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  useEffect(() => {
    const query = String(value || '').trim();
    const sequence = ++sequenceRef.current;
    let controller;
    let timeoutId;

    if (suppressNextSearchRef.current) {
      suppressNextSearchRef.current = false;
      setSuggestions([]);
      setRequestError('');
      setLoading(false);
      return undefined;
    }

    setActiveIndex(-1);
    if (query.length < 2) {
      setSuggestions([]);
      setRequestError('');
      setLoading(false);
      setOpen(false);
      return undefined;
    }

    const cacheKey = query.toLocaleLowerCase();
    if (suggestionCache.has(cacheKey)) {
      setSuggestions(suggestionCache.get(cacheKey));
      setRequestError('');
      setLoading(false);
      return undefined;
    }

    controller = new AbortController();
    setOpen(true);
    setSuggestions([]);
    setRequestError('');
    setLoading(true);

    timeoutId = setTimeout(async () => {
      try {
        const response = await apiFetch(buildStationSearchUrl(query), { signal: controller.signal });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(stationSearchErrorMessage(body, response.status));

        const matches = normalizeStationSearchResponse(body);
        if (sequence !== sequenceRef.current || controller.signal.aborted) return;
        suggestionCache.set(cacheKey, matches);
        setSuggestions(matches);
        setOpen(true);
      } catch (error) {
        if (controller.signal.aborted || error?.name === 'AbortError' || sequence !== sequenceRef.current) return;
        setSuggestions([]);
        setRequestError(error?.message || stationSearchErrorMessage({}, 0));
        setOpen(true);
      } finally {
        if (sequence === sequenceRef.current && !controller.signal.aborted) setLoading(false);
      }
    }, DEBOUNCE_MS);

    return () => {
      clearTimeout(timeoutId);
      controller?.abort();
    };
  }, [value]);

  const selectStation = station => {
    suppressNextSearchRef.current = true;
    setSuggestions([]);
    setRequestError('');
    setLoading(false);
    setOpen(false);
    setActiveIndex(-1);
    onStationSelect?.(station);
  };

  const handleKeyDown = event => {
    if (event.key === 'Escape') {
      setOpen(false);
      setActiveIndex(-1);
      return;
    }

    if (event.key === 'ArrowDown' && suggestions.length) {
      event.preventDefault();
      setOpen(true);
      setActiveIndex(index => (index + 1) % suggestions.length);
      return;
    }

    if (event.key === 'ArrowUp' && suggestions.length) {
      event.preventDefault();
      setOpen(true);
      setActiveIndex(index => (index <= 0 ? suggestions.length - 1 : index - 1));
      return;
    }

    if (event.key === 'Enter' && open && activeIndex >= 0 && suggestions[activeIndex]) {
      event.preventDefault();
      selectStation(suggestions[activeIndex]);
    }
  };

  const selectedCode = getSelectedStationCode(selectedStation);
  const showList = open && !selectedCode && String(value || '').trim().length >= 2;

  return (
    <div className={`station-autocomplete ${className}`.trim()} ref={wrapperRef}>
      <div className="station-autocomplete__input-wrap">
        <Search className="station-autocomplete__search-icon" size={15} aria-hidden="true" />
        <input
          id={inputId}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={activeIndex >= 0 ? `${listId}-option-${activeIndex}` : undefined}
          autoComplete="off"
          value={value}
          placeholder={placeholder}
          required={required}
          disabled={disabled}
          onChange={event => {
            suppressNextSearchRef.current = false;
            onValueChange?.(event.target.value);
            if (event.target.value.trim().length >= 2) setOpen(true);
          }}
          onFocus={() => {
            if (String(value || '').trim().length >= 2) setOpen(true);
          }}
          onBlur={event => {
            if (!wrapperRef.current?.contains(event.relatedTarget)) setOpen(false);
          }}
          onKeyDown={handleKeyDown}
        />
        {loading && <LoaderCircle className="station-autocomplete__spinner" size={16} aria-label="Searching stations" />}
      </div>

      {selectedCode && selectedStation?.name && (
        <span className="station-autocomplete__selected" role="status">
          <Check size={12} aria-hidden="true" /> Selected · {selectedCode}
        </span>
      )}

      {showList && (
        <div className="station-autocomplete__dropdown">
          <ul id={listId} className="station-autocomplete__list" role="listbox" aria-label="Station suggestions">
            {loading && (
              <li className="station-autocomplete__message" role="presentation">Searching stations…</li>
            )}
            {!loading && requestError && (
              <li className="station-autocomplete__message is-error" role="alert">{requestError}</li>
            )}
            {!loading && !requestError && suggestions.length === 0 && (
              <li className="station-autocomplete__message" role="status">No matching stations found.</li>
            )}
            {!loading && !requestError && suggestions.map((station, index) => (
              <li key={station.code} role="presentation">
                <button
                  id={`${listId}-option-${index}`}
                  className={`station-autocomplete__option ${activeIndex === index ? 'is-active' : ''}`}
                  type="button"
                  role="option"
                  aria-selected={activeIndex === index}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => selectStation(station)}
                >
                  <MapPin size={15} aria-hidden="true" />
                  <span className="station-autocomplete__option-copy">
                    <span className="station-autocomplete__option-name">{station.name}</span>
                    {station.aliases.length > 0 && (
                      <span className="station-autocomplete__alias">Also known as {station.aliases.join(', ')}</span>
                    )}
                  </span>
                  <span className="station-autocomplete__code">{station.code}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

