import init, * as core from "./distribution_decoder.js";
import {createZipReader} from "./user-zip-reader.js";

const controller = new AbortController();
const {signal} = controller;
const reader = createZipReader(core);

async function stageEntry(directory, archive, location, index) {
  const path = location.entry.path;
  const handle = await directory.getFileHandle(String(index), {create:true});
  const writer = await handle.createWritable();
  try {
    await reader.streamZipEntry(archive, location, signal, bytes => writer.write(bytes));
    signal.throwIfAborted();
    await writer.close();
  } catch (error) {
    try {
      await writer.abort();
    } catch (abortError) {
      throw Object.assign(new Error(`${path}: ${error.message}; ${abortError.message}`), {ioStopUnconfirmed:true});
    }
    if (error.name === "AbortError") throw error;
    throw new Error(`${path}: ${error.message}`);
  }
}

async function openStage(name) {
  if (!/^zip-[1-9][0-9]*$/.test(name)) throw new Error("Invalid user ZIP staging directory");
  let directory = await navigator.storage.getDirectory();
  for (const part of ["cache", "temp", "asset_import", name])
    directory = await directory.getDirectoryHandle(part);
  return directory;
}

let started = false;
self.addEventListener("message", async ({data}) => {
  if (data.type === "cancel") {
    controller.abort();
    return;
  }
  if (started) return;
  started = true;
  try {
    await init();
    const stage = await openStage(data.name);
    const archive = await (await stage.getFileHandle("archive.zip")).getFile();
    if (data.type === "inspect") {
      const entries = await reader.readZipEntries(archive, signal);
      self.postMessage({type:"complete", entries});
      return;
    }
    if (data.type !== "extract") throw new Error("Invalid user ZIP worker request");
    for (const [index, location] of data.entries.entries()) {
      signal.throwIfAborted();
      await stageEntry(stage, archive, location, index);
      self.postMessage({type:"progress", done:index + 1});
    }
    self.postMessage({type:"complete"});
  } catch (error) {
    self.postMessage({type:"failed", error:error.message ?? String(error), stopped:!error.ioStopUnconfirmed,
      cancelled:error.name === "AbortError"});
  }
});
