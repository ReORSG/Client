import {opfsDirectory} from "../shared/io.js";
import {allocateLocalId} from "./storage/offline-store.js";
import {verifyAssetWriterStopped, trackDestinationWrites} from "./storage/asset-writer-state.js";
import {streamImportBlob, writeImportBytes} from "./storage/recovery-import-journal.js";
import {createZipReader} from "./distribution/packages/user-zip-reader.js";
import {rustCore} from "../shared/rust-core.js";

const stageParts = ["cache", "temp", "asset_import"];

export async function recoverZipStages() {
  let root;
  try {
    root = await opfsDirectory(stageParts);
  } catch (error) {
    if (error.name === "NotFoundError") return;
    throw error;
  }
  for await (const [name, handle] of root.entries()) {
    if (handle.kind !== "directory" || !/^zip-[1-9][0-9]*$/.test(name)) continue;
    await verifyAssetWriterStopped("./" + [...stageParts, name].join("/"));
    await root.removeEntry(name, {recursive:true});
  }
}

export async function verifyRecoveryCapacity(required) {
  if (required === 0) return;
  const {quota, usage} = await navigator.storage.estimate();
  if (!Number.isSafeInteger(required) || !Number.isFinite(quota) || !Number.isFinite(usage) || required > quota - usage)
    throw new DOMException("素材を取り込むための空き容量を確保できません。", "QuotaExceededError");
}

async function inspectZip(archive, signal) {
  signal.throwIfAborted();
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  const hash = /\/__bootstrap_install\/([a-f0-9]{64})\//.exec(new URL(import.meta.url).pathname)?.[1];
  if (!scope || !hash) throw new Error("ZIP validation worker is unavailable");
  signal.throwIfAborted();
  const worker = new Worker(new URL(`__user_zip_worker/${hash}/user-zip-worker.js`, scope), {type:"module"});
  const cancel = () => worker.postMessage({type:"cancel"});
  try {
    return await new Promise((resolve, reject) => {
      const invalid = message => reject(signal.aborted ? signal.reason :
        Object.assign(new Error(message), {supportCode:"ASSET_IMPORT_ZIP_INVALID"}));
      worker.onmessage = ({data}) => {
        if (data.type === "complete") resolve(data.entries);
        if (data.type === "failed") invalid(data.error);
      };
      worker.onerror = worker.onmessageerror = () => invalid("ZIP validation worker failed");
      worker.postMessage({type:"inspect", archive});
      signal.addEventListener("abort", cancel, {once:true});
    });
  } finally {
    signal.removeEventListener("abort", cancel);
    worker.terminate();
  }
}

export async function withRecoveryZip(archive, {signal, onProgress}, use) {
  onProgress("ZIP の構造を検証中", 0, 1);
  const locations = await inspectZip(archive, signal);
  signal.throwIfAborted();
  onProgress("ZIP の候補を列挙", locations.length, locations.length);
  const operation = await allocateLocalId("operation_id");
  const name = `zip-${operation}`;
  const path = "./" + [...stageParts, name].join("/");
  let root;
  let directory;
  let stopped = true;
  let expanded = 0;
  const reader = createZipReader(rustCore());
  try {
    const sources = locations.map((location, index) => {
      const {entry} = location;
      const stream = (signal, useBytes) => reader.streamZipEntry(archive, location, signal, useBytes);
      let snapshot;
      return {name:entry.path.split("/").at(-1), label:entry.path, size:entry.uncompressed,
        stream:(signal, useBytes) => snapshot ? streamImportBlob(snapshot, signal, useBytes) : stream(signal, useBytes),
        async open() {
          if (snapshot) return snapshot;
          onProgress("照合用の ZIP 素材を展開中", expanded);
          await verifyRecoveryCapacity(entry.uncompressed);
          await trackDestinationWrites(operation, [`${path}/${index}`], async () => {
            root ??= await opfsDirectory(stageParts, true);
            directory ??= await root.getDirectoryHandle(name, {create:true});
            const handle = await writeImportBytes(directory, String(index), entry.uncompressed,
              useBytes => stream(signal, useBytes), signal);
            snapshot = await handle.getFile();
          });
          expanded++;
          return snapshot;
        },
      };
    });
    return await use(sources);
  } catch (error) {
    stopped = !error.ioStopUnconfirmed && error.reason !== "writer_stop_unconfirmed";
    throw error;
  } finally {
    if (directory && stopped) {
      await verifyAssetWriterStopped(path);
      await root.removeEntry(name, {recursive:true});
    }
  }
}
