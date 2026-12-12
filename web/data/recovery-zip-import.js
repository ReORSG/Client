import {opfsDirectory} from "../shared/io.js";
import {allocateLocalId} from "./storage/offline-store.js";
import {verifyAssetWriterStopped, trackDestinationWrites} from "./storage/asset-writer-state.js";
import {writeAssetBlob, assetMatches} from "./storage/asset-blob.js";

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
    throw new Error("素材を取り込むための空き容量を確保できません。");
}

async function runZipWorker(request, signal, onProgress) {
  signal.throwIfAborted();
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  const hash = /\/__bootstrap_install\/([a-f0-9]{64})\//.exec(new URL(import.meta.url).pathname)?.[1];
  if (!scope || !hash) throw new Error("ZIP 検証用の配布ファイルを確認できません。");
  signal.throwIfAborted();
  const worker = new Worker(new URL(`__package_worker/${hash}/user-zip-worker.js`, scope), {type:"module"});
  const cancel = () => worker.postMessage({type:"cancel"});
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = ({data}) => {
        if (data.type === "progress") onProgress(data.done);
        if (data.type === "complete") resolve(data.entries);
        if (data.type === "failed") reject(data.cancelled && data.stopped ? signal.reason :
          Object.assign(new Error(data.error), {ioStopUnconfirmed:!data.stopped,
            supportCode:"ASSET_IMPORT_ZIP_INVALID"}));
      };
      const lostWorker = () => reject(Object.assign(new Error("ZIP 展開の終了を確認できません。"),
        {ioStopUnconfirmed:request.type === "extract"}));
      worker.onerror = worker.onmessageerror = lostWorker;
      worker.postMessage(request);
      signal.addEventListener("abort", cancel, {once:true});
    });
  } finally {
    signal.removeEventListener("abort", cancel);
    worker.terminate();
  }
}

export async function withRecoveryZip(archive, {signal, onProgress, supports}, use) {
  const operation = await allocateLocalId("operation_id");
  const name = `zip-${operation}`;
  const stagePath = "./" + [...stageParts, name].join("/");
  let root;
  let stage;
  let stopped = true;
  try {
    await verifyRecoveryCapacity(archive.size);
    onProgress("ZIP の構造を検証中", 0, 1);
    await trackDestinationWrites(operation, [stagePath + "/archive.zip"], async () => {
      root = await opfsDirectory(stageParts, true);
      stage = await root.getDirectoryHandle(name, {create:true});
      const {handle, hash} = await writeAssetBlob(stage, "archive.zip", archive, signal);
      if (!await assetMatches(await handle.getFile(), archive.size, hash, signal))
        throw new Error("選択した ZIP の一時保存を検証できません。");
    });
    const locations = await runZipWorker({type:"inspect", name}, signal);
    signal.throwIfAborted();
    onProgress("ZIP 内のファイルを列挙", locations.length, locations.length);
    const eligible = locations.filter(({entry}) => supports(entry.path.split("/").at(-1)));
    // All extracted candidates coexist until the user has reviewed the complete selection.
    await verifyRecoveryCapacity(eligible.reduce((sum, {entry}) => sum + entry.uncompressed, 0));
    if (eligible.length) {
      onProgress("ZIP を展開・検証中", 0, eligible.length);
      await trackDestinationWrites(operation, eligible.map((_, index) => `${stagePath}/${index}`), () =>
        runZipWorker({type:"extract", name, entries:eligible}, signal,
          done => onProgress("ZIP を展開・検証中", done, eligible.length)));
    }
    signal.throwIfAborted();
    const output = new Map(eligible.map(({entry}, index) => [entry.path, index]));
    return await use(locations.map(({entry}) => {
      const filename = entry.path.split("/").at(-1);
      return {name:filename, label:entry.path, async open() {
        const file = await (await stage.getFileHandle(String(output.get(entry.path)))).getFile();
        if (file.size !== entry.uncompressed) throw new Error("ZIP 展開後のサイズが一致しません。");
        return new File([file], filename);
      }};
    }));
  } catch (error) {
    stopped = error.reason !== "writer_stop_unconfirmed";
    throw error;
  } finally {
    if (stage && stopped) {
      // Placement may have replaced the drained ZIP ticket with its own ticket.
      await verifyAssetWriterStopped(stagePath);
      await root.removeEntry(name, {recursive:true});
    }
  }
}
