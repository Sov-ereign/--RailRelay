import React from 'react';
import { Bell, BellOff, Check, CheckCheck, Sparkles, Trash2, TriangleAlert, X } from 'lucide-react';
import { isNative } from '../platform/native.js';

const KIND_LABELS = {
  'delay-threshold': '20+ MIN LATE',
  'delay-surge': 'DELAY SURGE',
  'approaching-station': '1 STOP AWAY',
  'arriving-soon': 'ARRIVING SOON',
  'leg-cancelled': 'CANCELLED',
  'leg-rescheduled': 'RESCHEDULED',
  'connection-saved': 'SAVED',
  recovered: 'RECOVERED',
  'platform-change': 'PLATFORM',
  'leg-handoff': 'NEXT LEG',
  'boarding-reminder': 'BOARDING',
  'fog-advisory': 'FOG',
};

const badgeLabel = a => KIND_LABELS[a?.kind] || a?.level || 'UPDATE';

export default function NotificationCenter({
  open,
  onClose,
  alerts = [],
  onMarkAllRead,
  onClear,
  prefs,
  onUpdatePrefs,
  permission,
  pushStatus = null,
  onEnablePermission,
}) {
  if (!open) return null;
  const unreadCount = alerts.filter(a => !a.read).length;
  const permLabel =
    permission === 'granted'
      ? 'Device notifications active'
      : permission === 'denied'
        ? isNative()
          ? 'Blocked in device settings'
          : 'Blocked in browser settings'
        : permission === 'unsupported'
          ? 'In-app alerts only (device unsupported)'
          : 'Device notifications not enabled';

  return (
    <div className="notify-panel" role="dialog" aria-label="Smart notifications">
      <div className="notify-head">
        <div>
          <span className="label">NOTIFICATIONS</span>
          <h3>Journey alerts</h3>
        </div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Close notifications">
          <X size={15} />
        </button>
      </div>

      <div className="notify-perm">
        <div className="notify-perm-info">
          <span className={`perm-dot ${permission === 'granted' ? 'granted' : permission === 'denied' ? 'denied' : ''}`} />
          <small>{permLabel}</small>
        </div>
        {permission !== 'granted' && permission !== 'denied' && permission !== 'unsupported' && (
          <div className="notify-perm-actions">
            <button type="button" className="notify-chip-btn primary" onClick={onEnablePermission}>
              Enable
            </button>
          </div>
        )}
      </div>

      {pushStatus?.error && (
        <div className="notify-push-error" role="status">
          <TriangleAlert size={13} aria-hidden="true" />
          <span>{pushStatus.error}</span>
        </div>
      )}

      <div className="notify-rules">
        <div className="notify-rule-row">
          <span>Alerts</span>
          <button
            type="button"
            className={`notify-chip-btn ${prefs.enabled ? 'active' : ''}`}
            onClick={() => onUpdatePrefs(p => ({ ...p, enabled: !p.enabled }))}
          >
            {prefs.enabled ? (
              <>
                <Bell size={11} /> Active
              </>
            ) : (
              <>
                <BellOff size={11} /> Muted
              </>
            )}
          </button>
        </div>
        <div className="notify-rule-row">
          <span>Sensitivity</span>
          <div className="notify-seg">
            <button
              type="button"
              className={prefs.mode !== 'critical' ? 'active' : ''}
              onClick={() => onUpdatePrefs(p => ({ ...p, mode: 'smart' }))}
            >
              <Sparkles size={11} /> Smart
            </button>
            <button
              type="button"
              className={prefs.mode === 'critical' ? 'active' : ''}
              onClick={() => onUpdatePrefs(p => ({ ...p, mode: 'critical' }))}
            >
              <TriangleAlert size={11} /> Critical
            </button>
          </div>
        </div>
        <label className="notify-check">
          <input
            type="checkbox"
            checked={prefs.delaySurge !== false}
            onChange={e => onUpdatePrefs(p => ({ ...p, delaySurge: e.target.checked }))}
          />
          <span>Notify on +{prefs.delayJumpMinutes || 10} min delay jumps</span>
        </label>
      </div>

      <div className="notify-feed-head">
        <span className="label">RECENT ALERTS ({alerts.length})</span>
        <div className="notify-feed-actions">
          {unreadCount > 0 && (
            <button type="button" onClick={onMarkAllRead}>
              <CheckCheck size={12} /> Mark read
            </button>
          )}
          {alerts.length > 0 && (
            <button type="button" onClick={onClear}>
              <Trash2 size={12} /> Clear
            </button>
          )}
        </div>
      </div>

      <div className="notify-feed">
        {alerts.length === 0 ? (
          <div className="notify-empty">
            <Check size={18} />
            <p>No alerts yet.</p>
          </div>
        ) : (
          alerts.map(item => (
            <article key={item.id} className={`notify-item kind-${item.kind} ${item.read ? '' : 'unread'}`}>
              <div className="notify-item-top">
                <span className={`notify-badge kind-${item.kind}`}>{badgeLabel(item)}</span>
                <small>{new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small>
              </div>
              <b>{item.title}</b>
              <p>{item.body}</p>
            </article>
          ))
        )}
      </div>
    </div>
  );
}
