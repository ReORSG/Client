import {assetHash} from "../../storage/asset-blob.js";
import {discardZipEntry, readZipEntries, withZipEntry} from "./asset-import-zip.js";
import {reportError} from "../../../shared/error-log.js";

export async function createAssetReader(signal) {
  const fallback = {hash: assetHash, zip: readZipEntries, withZipEntry, close() {}};
  if (typeof Worker !== "function") return fallback;
  let worker;
  let stopInitialization;
  try {
    worker = new Worker(new URL("./asset-import-worker.js", import.meta.url), {type: "module"});
    await new Promise((resolve, reject) => {
      stopInitialization = () => reject(signal.reason);
      signal?.addEventListener("abort", stopInitialization, {once: true});
      signal?.throwIfAborted();
      worker.onerror = () => reject(new Error("Asset worker could not start"));
      worker.onmessage = ({data}) => data.ready ? resolve() : reject(new Error(data.error));
    });
  } catch (error) {
    worker?.terminate();
    signal?.throwIfAborted();
    reportError("ASSET_IMPORT_WORKER_INITIALIZATION_FAILED", {
      component:"asset_import_worker", operation:"initialize", exception:error, occurrence:error,
    });
    console.error("Asset import worker initialization failed", error);
    return fallback;
  } finally {
    if (stopInitialization) signal?.removeEventListener("abort", stopInitialization);
  }
  let serial = 0;
  const pending = new Map();
  let stopped;
  const close = error => {
    stopped = error;
    worker.terminate();
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  const workerFailed = message => {
    if (stopped) return;
    const exception = Object.assign(new Error(message), {supportCode:"ASSET_IMPORT_WORKER_STOPPED"});
    reportError(exception.supportCode, {component:"asset_import_worker", operation:"read_asset",
      exception, occurrence:exception});
    close(exception);
  };
  worker.onerror = () => workerFailed("Asset import worker stopped");
  worker.onmessageerror = () => workerFailed("Invalid asset import worker result");
  worker.onmessage = ({data}) => {
    const request = pending.get(data.id);
    if (!request) return;
    if (data.count !== undefined) {
      request.progress(data.count);
      return;
    }
    pending.delete(data.id);
    if (data.ok) request.resolve(data.value);
    else request.reject(Object.assign(new Error(data.error), {name: data.name, supportCode: data.code}));
  };
  const send = async (kind, file, signal, progress = () => {}, extra = {}) => {
    signal?.throwIfAborted();
    if (stopped) throw stopped;
    const id = ++serial;
    const cancel = () => worker.postMessage({id, kind: "cancel"});
    signal?.addEventListener("abort", cancel, {once: true});
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject, progress});
        worker.postMessage({id, kind, file, ...extra});
      });
    } finally {
      pending.delete(id);
      signal?.removeEventListener("abort", cancel);
    }
  };
  return {
    hash: (file, signal) => send("hash", file, signal),
    zip: (file, signal, progress) => send("zip", file, signal, progress),
    async withZipEntry(archive, location, signal, use) {
      const staged = await send("extract", archive, signal, undefined, {location});
      try {
        signal?.throwIfAborted();
        return await use(staged.file);
      } finally {
        await discardZipEntry(staged.name);
      }
    },
    close: () => close(new Error("Asset import finished")),
  };
}
