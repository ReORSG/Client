import {opfsDirectory} from "../shared/io.js";
import {allocateLocalId} from "../storage/offline-store.js";
import {verifyAssetWriterStopped, trackDestinationWrites} from "../storage/asset-writer-state.js";
import {streamImportBlob, writeImportBytes} from "../storage/recovery-import-journal.js";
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

async function inspectZip(archive, signal, activeHash, onProgress, activity) {
  const workerUnavailable = cause => Object.assign(new Error("ZIP の検証に必要な処理を起動できませんでした。", {cause}),
    {supportCode:"ASSET_IMPORT_ZIP_WORKER_UNAVAILABLE"});
  signal.throwIfAborted();
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  const hash = activeHash ?? /\/__bootstrap_install\/([a-f0-9]{64})\//.exec(new URL(import.meta.url).pathname)?.[1];
  if (!scope || !/^[a-f0-9]{64}$/.test(hash ?? "")) throw workerUnavailable();
  signal.throwIfAborted();
  let worker;
  let cancel;
  try {
    worker = new Worker(new URL(`__user_zip_worker/${hash}/user-zip-worker.js`, scope), {type:"module"});
    return await new Promise((resolve, reject) => {
      let lastCount = 0;
      let pendingActivity;
      // Inspection only reads the input Blob. Termination cannot interrupt a storage write.
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, {once:true});
      signal.throwIfAborted();
      worker.onmessage = ({data}) => {
        if (data.type === "progress") {
          onProgress("ZIP の構造を検証中", data.count, data.total);
          if (data.count > lastCount) {
            lastCount = data.count;
            pendingActivity ??= Promise.resolve().then(() => activity()).catch(reject)
              .finally(() => { pendingActivity = undefined; });
          }
        }
        if (data.type === "complete") Promise.resolve(pendingActivity).then(() => resolve(data.entries), reject);
        if (data.type === "failed") reject(Object.assign(new Error(data.error),
          {supportCode:data.code ?? "ASSET_IMPORT_ZIP_INVALID"}));
        if (data.type === "unavailable") reject(workerUnavailable(data.error));
      };
      worker.onerror = worker.onmessageerror = cause => reject(workerUnavailable(cause));
      worker.postMessage({type:"inspect", archive});
    });
  } catch (error) {
    signal.throwIfAborted();
    throw error.supportCode ? error : workerUnavailable(error);
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
    worker?.terminate();
  }
}

export async function withRecoveryZip(archive, {signal, onProgress, activeHash, activity = () => {}}, use) {
  onProgress("ZIP の構造を検証中", 0);
  const locations = await inspectZip(archive, signal, activeHash, onProgress, activity);
  signal.throwIfAborted();
  onProgress("ZIP の候補を列挙", locations.length, locations.length);
  const operation = await allocateLocalId("operation_id");
  const name = `zip-${operation}`;
  const path = "./" + [...stageParts, name].join("/");
  let root;
  let directory;
  let stopped = true;
  let expanded = 0;
  const reader = createZipReader(rustCore(), {payloadArchive:archive});
  try {
    const sources = locations.map((location, index) => {
      const {entry} = location;
      const stream = (signal, useBytes) => reader.streamZipEntry(archive, location, signal, useBytes);
      let snapshot;
      return {name:entry.path.split("/").at(-1), label:entry.path, size:entry.uncompressed, readOrder:location.dataOffset,
        stream:(signal, useBytes) => snapshot ? streamImportBlob(snapshot, signal, useBytes) : stream(signal, useBytes),
        async open() {
          if (snapshot) return snapshot;
          onProgress("照合用の ZIP 素材を展開中", expanded);
          await verifyRecoveryCapacity(entry.uncompressed);
          await trackDestinationWrites(operation, [`${path}/${index}`], async () => {
            root ??= await opfsDirectory(stageParts, true);
            directory ??= await root.getDirectoryHandle(name, {create:true});
            const handle = await writeImportBytes(directory, String(index), entry.uncompressed,
              useBytes => stream(signal, useBytes), signal,
              detail => {
                onProgress("照合用の ZIP 素材を展開中", expanded, undefined, detail);
                if (detail.bytes > 0) return activity();
              });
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
    reader.releasePayloadCache();
    if (directory && stopped) {
      await verifyAssetWriterStopped(path);
      await root.removeEntry(name, {recursive:true});
    }
  }
}
