export function sceneFileReadQueue(files) {
  const order = new Map(files.map(({path}, index) => ["./assets/" + path, index]));
  let pending = [];
  return (file, start) => new Promise((resolve, reject) => {
    if (!pending.length) queueMicrotask(flush);
    pending.push({rank:order.get(file) ?? Number.MAX_SAFE_INTEGER, start, resolve, reject});
  });

  function flush() {
    const batch = pending;
    pending = [];
    batch.sort((left, right) => left.rank - right.rank);
    for (const {start, resolve, reject} of batch) {
      try { resolve(start()); }
      catch (error) { reject(error); }
    }
  }
}
