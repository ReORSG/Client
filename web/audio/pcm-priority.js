let streams = 0;
const refills = new Set();

export function trackPcmStream() {
  streams++;
  return () => { streams--; };
}

export function beginPcmRefill() {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  refills.add(pending);
  return () => {
    refills.delete(pending);
    finish();
  };
}

export function pcmPriorityTurn() {
  if (!streams || globalThis.document?.hidden) return null;
  return (async () => {
    // Give the refill timer and decoder-worker messages a turn between asset jobs.
    await new Promise(resolve => setTimeout(resolve));
    while (refills.size) await Promise.all(refills);
  })();
}
