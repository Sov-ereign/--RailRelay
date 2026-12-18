import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, LocateFixed, Navigation, RefreshCw, TrainFront, TriangleAlert } from 'lucide-react';
import {
  findNearbyStations,
  formatDistance,
  getCurrentCoordinates,
  getStationSelectionKey,
  isGeolocationSupported,
} from '../services/location.js';

export default function NearbyStations({
  mode = 'find',
  selectedStationKey = '',
  onSelectStation,
}) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [coords, setCoords] = useState(null);
  const [locationLabel, setLocationLabel] = useState('');
  const [stations, setStations] = useState([]);
  const [searchRadiusKm, setSearchRadiusKm] = useState(25);
  const [source, setSource] = useState('');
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
    setErrorCode('');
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

      setLocationLabel(result.locationLabel || '');
      setStations(result.stations || []);
      setSearchRadiusKm(result.radiusKm || 25);
      setSource(result.source || '');
      setNotice(result.notice || '');
    } catch (err) {
      if (!isCurrent()) return;
      setCoords(null);
      setLocationLabel('');
      setStations([]);
      setSource('');
      setNotice('');
      setError(err?.message || 'Unable to retrieve your current location.');
      setErrorCode(err?.code || 'UNKNOWN');
    } finally {
      if (isCurrent()) {
        setLoading(false);
      }
    }
  };

  const supported = isGeolocationSupported();

  return (
    <section className="nearby-panel" aria-label="Nearby railway stations">
      <div className="nearby-head">
        <div className="nearby-title">
          <span className="label">NEAREST RAILWAY STATIONS</span>
          <div className="nearby-sub">
            <TrainFront size={14} aria-hidden="true" />
            <span>
              {coords
                ? `Stations near ${locationLabel || 'your current location'} · within ${searchRadiusKm} km`
                : 'Find real railway stations near your current location, sorted nearest first.'}
            </span>
          </div>
        </div>

        <div className="nearby-head-actions">
          {coords && (
            <button
              type="button"
              className="icon-button"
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
            onClick={detectNearby}
            disabled={loading}
          >
            {loading ? (
              <RefreshCw size={13} className="spin" />
            ) : (
              <LocateFixed size={13} />
            )}
            <span>
              {loading
                ? 'Locating…'
                : coords
                  ? 'Refresh stations'
                  : 'Find stations'}
            </span>
          </button>
        </div>
      </div>

      {!expanded && (
        <p className="nearby-hint">
          {supported
            ? 'Searches named passenger railway stations within 25 km and sorts them by distance. Location is requested only when you tap the button.'
            : 'Location access requires HTTPS or the RailRelay mobile app. Tap the button to search for nearby passenger railway stations.'}
        </p>
      )}

      {expanded && (
        <div className="nearby-body">
          {coords && (
            <div className="nearby-coords-bar">
              <span>
                <Navigation size={12} aria-hidden="true" />
                Within {searchRadiusKm} km of your current location
                {coords.accuracy != null ? ` · GPS accuracy ±${coords.accuracy} m` : ''}
              </span>
              {source && source !== 'unavailable' && (
                <small className="nearby-source">
                  {source === 'railradar' ? 'RAILRADAR' : 'OPENSTREETMAP'}
                </small>
              )}
            </div>
          )}

          {loading && (
            <div className="nearby-loading">
              Getting your location and searching for nearby railway stations…
            </div>
          )}

          {error && (
            <div className="api-error nearby-error" role="alert">
              <div className="nearby-error-copy">
                <TriangleAlert size={15} aria-hidden="true" />
                <span>{error}</span>
              </div>
              {errorCode !== 'UNSUPPORTED' && errorCode !== 'INSECURE_CONTEXT' && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={detectNearby}
                  disabled={loading}
                >
                  Try again
                </button>
              )}
            </div>
          )}

          {!loading && !error && notice && (
            <p className="nearby-empty">{notice}</p>
          )}

          {!loading && stations.length > 0 && (
            <div className="nearby-list">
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
                          {isSelected ? 'Selected' : 'Use station'}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="nearby-pick-btn primary"
                            onClick={() => onSelectStation?.(station, 'from')}
                          >
                            Set From
                          </button>
                          <button
                            type="button"
                            className="nearby-pick-btn"
                            onClick={() => onSelectStation?.(station, 'to')}
                          >
                            Set To
                          </button>
                          {station.code && (
                            <button
                              type="button"
                              className="nearby-pick-btn"
                              onClick={() => onSelectStation?.(station, 'board')}
                            >
                              Board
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
          {!loading && (
            <p className="nearby-privacy">
              Location is checked only when requested. Approximate coordinates are sent to OpenStreetMap for lookup; RailRelay and OpenStreetMap station results are sorted by distance.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
