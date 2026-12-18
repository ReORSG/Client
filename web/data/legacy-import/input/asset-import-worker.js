import initialize, * as wasm from "../../../pkg/reorsg_client.js";
import {assetHash} from "../../storage/asset-blob.js";
import {readZipEntries, stageZipEntry} from "./asset-import-zip.js";
import {setRustCore} from "../../../shared/rust-core.js";

const requests = new Map();
const ready = initialize().then(() => {
  setRustCore(wasm);
  self.postMessage({ready: true});
}, error => self.postMessage({ready: false, error: String(error)}));

self.onmessage = async ({data}) => {
  const {id, kind, file} = data;
  if (kind === "cancel") {
    requests.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  requests.set(id, controller);
  try {
    await ready;
    controller.signal.throwIfAborted();
    let last = -Infinity;
    const progress = count => {
      const now = performance.now();
      if (now - last < 100) return;
      last = now;
      self.postMessage({id, count});
    };
    const value = kind === "zip" ? await readZipEntries(file, controller.signal, progress)
      : kind === "extract" ? await stageZipEntry(file, data.location, controller.signal)
        : await assetHash(file, controller.signal);
    self.postMessage({id, ok: true, value});
  } catch (error) {
    self.postMessage({id, ok: false, error: String(error?.message ?? error),
      code: error?.supportCode, name: error?.name});
  } finally {
    requests.delete(id);
  }
};
