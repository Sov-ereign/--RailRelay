/** Small insertion-ordered TTL cache with a hard entry bound. */
export function createExpiringCache({ maxEntries = 1000, now = Date.now } = {}) {
  const entries = new Map();
  function pruneExpired() {
    const time = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= time) entries.delete(key);
    }
  }
  return {
    get size() { pruneExpired(); return entries.size; },
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) { entries.delete(key); return undefined; }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value, ttlMs) {
      pruneExpired();
      entries.delete(key);
      entries.set(key, { value, expiresAt: now() + Math.max(0, Number(ttlMs) || 0) });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      return this;
    },
    delete(key) { return entries.delete(key); },
    clear() { entries.clear(); },
  };
}
