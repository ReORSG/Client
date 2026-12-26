import {rustCore} from "../../shared/rust-core.js";
import {measureScenePhase} from "../runtime/scene-transition-timing.js";
import {pcmPriorityTurn} from "../../audio/pcm-priority.js";

export function sceneFileReadQueue(files, requiredBindings = new Set(), timing) {
  let order = new (rustCore().SceneFileReadOrderCore)(JSON.stringify([files, [...requiredBindings]]));
  let pending = [];
  let wakeDisposed;
  const disposed = new Promise(resolve => { wakeDisposed = resolve; });
  function waitForAudio() {
    const priority = pcmPriorityTurn();
    return priority ? Promise.race([priority, disposed]) : null;
  }
  const schedule = (path, start, binding) => new Promise((resolve, reject) => {
    if (!order) {
      reject(new DOMException("Scene file read queue disposed", "AbortError"));
      return;
    }
    if (!pending.length) queueMicrotask(flush);
    const read = timing && requiredBindings.has(binding)
      ? () => measureScenePhase(timing, "asset_io", start, binding) : start;
    pending.push({path, binding, start:read, resolve, reject});
  });
  schedule.dispose = () => {
    if (!order) return;
    order.free();
    order = null;
    wakeDisposed();
    const batch = pending;
    pending = [];
    for (const {reject} of batch) reject(new DOMException("Scene file read queue disposed", "AbortError"));
  };
  schedule.finishTiming = () => { timing = null; };
  schedule.decode = (binding, work) => {
    const decode = () => {
      if (!order) throw new DOMException("Scene file read queue disposed", "AbortError");
      return measureScenePhase(requiredBindings.has(binding) ? timing : null, "image_decode", work, binding);
    };
    const priority = waitForAudio();
    return priority ? priority.then(decode) : decode();
  };
  return schedule;

  async function flush() {
    const batch = pending;
    pending = [];
    if (!batch.length) return;
    let indices;
    try { indices = order.ready_indices(JSON.stringify(batch.map(({path, binding}) => [path, binding ?? null]))); }
    catch (error) {
      for (const {reject} of batch) reject(error);
      return;
    }
    for (const index of indices) {
      const {start, resolve, reject} = batch[index];
      const priority = waitForAudio();
      if (priority) await priority;
      if (!order) {
        reject(new DOMException("Scene file read queue disposed", "AbortError"));
        continue;
      }
      try { resolve(start()); }
      catch (error) { reject(error); }
    }
  }
}
