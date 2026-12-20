/** Serialize Nominatim calls and keep a minimum spacing between request starts. */
export function createNominatimQueue({ spacingMs = 1000, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  let tail = Promise.resolve();
  let lastStartedAt = -Infinity;
  return function schedule(task) {
    const run = tail.then(async () => {
      const waitMs = Math.max(0, spacingMs - (now() - lastStartedAt));
      if (waitMs) await sleep(waitMs);
      lastStartedAt = now();
      return task();
    });
    tail = run.catch(() => {});
    return run;
  };
}
