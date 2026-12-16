export function sceneFileReadQueue(files, requiredBindings = new Set()) {
  const order = new Map(files.map(({path, required}, index) => ["./assets/" + path, {index, required}]));
  let pending = [];
  return (file, start, binding) => new Promise((resolve, reject) => {
    if (!pending.length) queueMicrotask(flush);
    const entry = order.get(file);
    const required = entry?.required || requiredBindings.has(binding);
    pending.push({priority:Number(required), rank:entry?.index ?? Number.MAX_SAFE_INTEGER,
      start, resolve, reject});
  });

  function flush() {
    const batch = pending;
    pending = [];
    batch.sort((left, right) => right.priority - left.priority || left.rank - right.rank);
    for (const {start, resolve, reject} of batch) {
      try { resolve(start()); }
      catch (error) { reject(error); }
    }
  }
}
