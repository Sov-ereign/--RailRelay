export const istToday = (now = Date.now()) => new Date(now + 330 * 60000).toISOString().slice(0, 10);

export function runDateISO(value) {
  const raw = String(value || '').trim();
  const match = raw.match(/^(\d{1,2})-([a-z]{3})-(\d{4})$/i);
  if (match) {
    const month = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(match[2].toLowerCase()) + 1;
    return runDateISO([match[3], String(month).padStart(2,'0'), match[1].padStart(2,'0')].join('-'));
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return '';
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(raw) ? raw : '';
}

export function shiftDate(iso, delta) {
  const date = new Date(iso);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

export const weekdays = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];

export function runningWeekdays(raw) {
  const text = String(raw || '').toLowerCase().trim();
  if (text === 'daily') return weekdays;
  const parts = text.split(/[,\s/]+/).filter(Boolean);
  const days = parts.map(part => weekdays.find(day => day.toLowerCase() === part || day.slice(0,3).toLowerCase() === part));
  return days.length && days.every(Boolean) ? days : [];
}
