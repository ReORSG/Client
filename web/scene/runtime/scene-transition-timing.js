export function beginScenePhase(timing, name, reference) {
  if (!timing) return () => {};
  const start = performance.now();
  return () => timing.phases.push({name, reference, start, end:performance.now()});
}

export function measureScenePhase(timing, name, work, reference) {
  if (!timing) return work();
  const finish = beginScenePhase(timing, name, reference);
  return (async () => {
    try { return await work(); }
    finally { finish(); }
  })();
}
