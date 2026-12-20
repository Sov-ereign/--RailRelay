import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, LocateFixed, MapPin, RefreshCw, TrainFront, TriangleAlert } from 'lucide-react';
import {
  findNearbyStations,
  formatDistance,
  getCurrentCoordinates,
  getStationSelectionKey,
} from '../services/location.js';

export default function NearbyStations({
  mode = 'find',
  selectedStationKey = '',
  onSelectStation,
}) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [coords, setCoords] = useState(null);
  const [stations, setStations] = useState([]);
  const [searchRadiusKm, setSearchRadiusKm] = useState(25);
  const [notice, setNotice] = useState('');
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const detectNearby = async () => {
    const requestId = ++requestSeqRef.current;
    const isCurrent = () => mountedRef.current && requestSeqRef.current === requestId;

    setExpanded(true);
    setLoading(true);
    setError('');
    setNotice('');

    try {
      const position = await getCurrentCoordinates();
      if (!isCurrent()) return;
      setCoords(position);

      const result = await findNearbyStations({
        latitude: position.latitude,
        longitude: position.longitude,
      });
      if (!isCurrent()) return;

      setStations(result.stations || []);
      setSearchRadiusKm(result.radiusKm || 25);
      setNotice(result.notice || '');
    } catch (err) {
      if (!isCurrent()) return;
      setCoords(null);
      setStations([]);
      setNotice('');
      setBlocked(['UNSUPPORTED', 'INSECURE_CONTEXT'].includes(err?.code));
      setError(err?.message || 'Unable to retrieve your current location.');
    } finally {
      if (isCurrent()) {
        setLoading(false);
      }
    }
  };


  return (
    <section className="nearby-panel" aria-label="Nearby railway stations">
      <div className="nearby-head">
        <div className="nearby-title">
          <strong>Nearby stations</strong>
          <span className="nearby-sub" role="status">
            {!loading && coords && stations.length
              ? stations.length + (stations.length === 1 ? ' station' : ' stations') + ' · Nearest first'
              : 'Within ' + searchRadiusKm + ' km'}
          </span>
        </div>

        <div className="nearby-mobile-summary">
          <p>Find real railway stations near your current location, sorted nearest first.</p>
          <span className="nearby-radar-badge" aria-hidden="true">
            <MapPin size={18} />
          </span>
        </div>

        <div className="nearby-head-actions">
          {coords && !loading && (
            <button
              type="button"
              className="icon-button" aria-label={expanded ? "Hide stations" : "Show stations"}
              onClick={() => setExpanded(v => !v)}
              aria-expanded={expanded}
              title={expanded ? 'Collapse nearby stations' : 'Expand nearby stations'}
            >
              {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>
          )}
          <button
            type="button"
            className="secondary-button nearby-detect-btn"
            onClick={() => { setCoords(null); detectNearby(); }}
            disabled={loading || blocked}
          >
            {loading ? (
              <RefreshCw size={13} className="spin" />
            ) : (
              <LocateFixed size={13} />
            )}
            <span>
              {blocked ? 'Unavailable' : loading ? 'Locating…' : error ? 'Try again' : coords ? 'Refresh' : 'Use my location'}
            </span>
            <ArrowRight size={14} className="nearby-mobile-arrow" aria-hidden="true" />
          </button>
        </div>
      </div>

      <p className="nearby-mobile-caption">
        Searches passenger railway stations within 25 km and sorts them by distance. Location is requested only when you tap the button.
      </p>

      {expanded && !loading && (
        <div className="nearby-body">
          {error && (
            <div className="api-error nearby-error" role="alert">
              <div className="nearby-error-copy">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>{error}</span>
              </div>
            </div>
          )}

          {!error && notice && (
            <p className="nearby-empty">{notice}</p>
          )}

          {stations.length > 0 && (
            <div className="nearby-list" role="region" aria-label="Nearby station results" tabIndex={0}>
              {stations.map(station => {
                const stationKey = getStationSelectionKey(station);
                const isSelected = Boolean(selectedStationKey && selectedStationKey === stationKey);

                return (
                  <article
                    key={stationKey}
                    className={`nearby-station ${isSelected ? 'selected' : ''}`}
                  >
                    <div className="nearby-station-main">
                      <div className="nearby-station-top">
                        {station.code && (
                          <span className="nearby-code">{station.code}</span>
                        )}
                        <b>{station.name}</b>
                      </div>
                      <small>
                        <TrainFront size={11} aria-hidden="true" />
                        <span>{formatDistance(station.distanceKm)} away</span>
                        {station.city &&
                        station.city.toLowerCase() !== station.name.toLowerCase()
                          ? ` · ${station.city}`
                          : ''}
                      </small>
                    </div>

                    <div className="nearby-station-actions">
                      {mode === 'station' ? (
                        <button
                          type="button"
                          className="nearby-pick-btn primary"
                          onClick={() => onSelectStation?.(station, 'board')}
                        >
                          {station.code ? 'View live board' : 'Choose station code'}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="nearby-pick-btn primary"
                            onClick={() => onSelectStation?.(station, 'from')}
                          >
                            Start here
                          </button>
                          <button
                            type="button"
                            className="nearby-pick-btn"
                            onClick={() => onSelectStation?.(station, 'to')}
                          >
                            End here
                          </button>
                          {station.code && (
                            <button
                              type="button"
                              className="nearby-pick-btn"
                              onClick={() => onSelectStation?.(station, 'board')}
                            >
                              Live board
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
