import {assetPolicy, opfsDirectory, requireNormalClientStorage} from "../shared/io.js";
import {assetImportTransaction} from "./offline-store.js";
import {verifyAssetWriterStopped, trackDestinationWrites} from "./asset-writer-state.js";
import {isManagedAssetPath, managedAssetPathKeys} from "../game-data/managed/managed-asset-paths.js";

export const importScratch = ["cache", "temp", "asset_import"];
const validId = id => Number.isSafeInteger(id) && id > 0;
const validSize = size => Number.isSafeInteger(size) && size >= 0;
const validHash = hash => typeof hash === "string" && /^(?:[0-9a-f]{64})?$/.test(hash);
const backupName = (item, entry) => `${item}-${entry}`;
const backupRoot = id => [...importScratch, `save-${id}`];
const MAX_CONCURRENT_IMPORTS = 16;

// All tasks are part of the Controller's current I/O ticket. Stop assigning
// new work on failure, but join every started operation before draining it.
export async function parallelRecoveryItems(items, work, stopped = () => false) {
  let next = 0;
  let failure;
  const rememberFailure = error => {
    const issue = error || new Error("素材処理が停止しました。");
    if (!failure || issue.ioStopUnconfirmed || issue.reason === "writer_stop_unconfirmed") {
      failure = issue.reason === "writer_stop_unconfirmed" && !issue.ioStopUnconfirmed
        ? Object.assign(new Error(issue.message, {cause:issue}), {ioStopUnconfirmed:true}) : issue;
    }
  };
  const run = async () => {
    while (!failure && !stopped() && next < items.length) {
      const index = next++;
      try {
        await work(items[index], index);
      } catch (error) {
        rememberFailure(error);
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({length:Math.min(items.length, MAX_CONCURRENT_IMPORTS)}, run));
  for (const result of settled) if (result.status === "rejected") rememberFailure(result.reason);
  if (failure) throw failure;
}

export function checkedRecoveryImport(journal) {
  const {operation_id, build_id, generation, revision, phase, items} = journal;
  if (!validId(operation_id) || !validId(build_id) || !validId(generation) || !validId(revision) ||
      !["planned", "prepared", "committed"].includes(phase) || !Array.isArray(items) || !items.length)
    throw new Error("素材取込の耐久記録が不正です。");
  const seen = new Set();
  for (const item of items) {
    const paths = item.entries?.map(entry => entry.destination_path);
    if (!validSize(item.size) || !validHash(item.hash) || !Array.isArray(paths) || !paths.length ||
        !assetPolicy("assetOperationDestinations", paths).ok ||
        (phase === "committed" && typeof item.saved !== "boolean"))
      throw new Error("素材取込の対象記録が不正です。");
    for (const entry of item.entries) {
      if (seen.has(entry.destination_path) || !(entry.oldSize === null || validSize(entry.oldSize)))
        throw new Error("素材取込の保存先記録が不正です。");
      seen.add(entry.destination_path);
    }
  }
  return journal;
}

export function pendingRecoveryImports() {
  return assetImportTransaction(({batches, handle, complete}) => {
    const request = batches.getAll();
    request.onsuccess = handle(() =>
      complete(request.result.filter(item => item?.schema_version === 2).map(checkedRecoveryImport)));
  });
}

export function persistRecoveryImport(journal, previous = null) {
  checkedRecoveryImport(journal);
  return assetImportTransaction(({batches, verification, handle}) => {
    const key = journal.operation_id;
    const read = batches.get(key);
    read.onsuccess = handle(() => {
      if (previous === null ? read.result !== undefined : JSON.stringify(read.result) !== JSON.stringify(previous))
        throw new Error("素材取込の記録が変更されました。");
      batches.put(journal, key);
      if (journal.phase !== "committed") return;
      for (const item of journal.items.filter(item => item.saved)) {
        for (const {destination_path:path} of item.entries) {
          verification.put({schema_version:1, path, sha256:item.hash, size_bytes:item.size,
            dictionary_generation_id:journal.generation, local_change_revision:key}, path);
        }
      }
    });
  }, true);
}

export function importDestinations() {
  const folders = new Map();
  function folder(parts, create) {
    const key = parts.join("/");
    const cached = folders.get(key);
    if (cached && (!create || cached.create)) return cached.promise;
    const entry = {create};
    entry.promise = (async () => {
      const existing = cached && await cached.promise;
      if (existing) return existing;
      if (!parts.length) return opfsDirectory([], create);
      const parent = await folder(parts.slice(0, -1), create);
      return parent ? parent.getDirectoryHandle(parts.at(-1), {create}) : null;
    })().catch(error => {
      if (!create && error.name === "NotFoundError") return null;
      if (folders.get(key) === entry) folders.delete(key);
      throw error;
    });
    folders.set(key, entry);
    return entry.promise;
  }
  const locate = async (path, create = false) => {
    if (create) requireNormalClientStorage();
    const parts = path.slice(2).split("/");
    const name = parts.pop();
    return {directory:await folder(parts, create), name};
  };
  const read = async path => {
    const {directory, name} = await locate(path);
    try {
      return directory ? await (await directory.getFileHandle(name)).getFile() : null;
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
  };
  return {locate, read};
}

export function streamImportBlob(blob, signal, use) {
  return (async () => {
    const chunk = 1 << 20;
    for (let offset = 0; offset < blob.size; offset += chunk) {
      signal?.throwIfAborted();
      const length = Math.min(chunk, blob.size - offset);
      const bytes = new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
      if (bytes.length !== length) throw new Error("取込元を読み取れません。");
      signal?.throwIfAborted();
      await use(bytes);
    }
  })();
}

export async function writeImportStream(directory, name, size, stream, signal, progress = () => {}) {
  signal?.throwIfAborted();
  progress({waiting:true});
  const handle = await directory.getFileHandle(name, {create:true});
  signal?.throwIfAborted();
  const writer = await handle.createWritable();
  let written = 0;
  try {
    await stream(async bytes => {
      signal?.throwIfAborted();
      written += bytes.byteLength;
      if (written > size) throw new Error("書込サイズが予定値を超えました。");
      progress({waiting:true});
      await writer.write(bytes);
      await progress({bytes:written});
    });
    signal?.throwIfAborted();
    if (written !== size) throw new Error("書込サイズが一致しません。");
    progress({waiting:true});
    await writer.close();
  } catch (error) {
    try {
      await writer.abort();
    } catch (cause) {
      throw Object.assign(new AggregateError([error, cause], "素材書込みの停止を確認できません。"),
        {ioStopUnconfirmed:true});
    }
    throw error;
  }
  return handle;
}

export async function verifyImportSize(handle, size, progress = () => {}) {
  progress({waiting:true});
  if ((await handle.getFile()).size !== size) throw new Error("保存サイズが一致しません。");
  progress({bytes:size, verified:true});
}

export async function writeImportBytes(directory, name, size, stream, signal, progress = () => {}) {
  const handle = await writeImportStream(directory, name, size, stream, signal, progress);
  await verifyImportSize(handle, size, progress);
  return handle;
}

export function backupPath(journal, item, entry) {
  return "./" + [...backupRoot(journal.operation_id), backupName(item, entry)].join("/");
}

export async function restoreImportItem(journal, itemIndex, destinations) {
  for (const [index, entry] of journal.items[itemIndex].entries.entries()) {
    const path = entry.destination_path;
    const {directory, name} = await destinations.locate(path, entry.oldSize !== null);
    if (entry.oldSize === null) {
      try { await directory?.removeEntry(name); }
      catch (error) { if (error.name !== "NotFoundError") throw error; }
    } else {
      const backup = await destinations.read(backupPath(journal, itemIndex, index));
      if (backup?.size !== entry.oldSize) throw new Error("復元用素材のサイズを確認できません。");
      await writeImportBytes(directory, name, entry.oldSize, use => streamImportBlob(backup, null, use));
    }
  }
}

export async function finishRecoveryImport(journal) {
  await verifyAssetWriterStopped();
  if (journal.items.some(item => item.entries.some(entry => entry.oldSize !== null))) {
    try {
      const root = await opfsDirectory(importScratch);
      await root.removeEntry(backupRoot(journal.operation_id).at(-1), {recursive:true});
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
  await assetImportTransaction(({batches}) => batches.delete(journal.operation_id), true);
}

export async function recoverInterruptedImports(journals, destinations = importDestinations()) {
  if (!journals.length) return;
  const {active} = await reorsgClientBuildState();
  const managed = await managedAssetPathKeys();
  for (let journal of journals) {
    const paths = journal.items.flatMap(item => item.entries.map(entry => entry.destination_path));
    if (active?.id !== journal.build_id || active.active_revision !== journal.revision ||
        active.dictionary?.generation_id !== journal.generation ||
        paths.some(path => isManagedAssetPath(managed, path)))
      throw new Error("復元する素材の配布世代または保存先を確認できません。");
    await verifyAssetWriterStopped();
    if (journal.phase === "prepared") {
      await trackDestinationWrites(journal.operation_id, paths, async () => {
        for (const index of journal.items.keys()) await restoreImportItem(journal, index, destinations);
      });
      const restored = {...journal, phase:"planned"};
      await persistRecoveryImport(restored, journal);
      journal = restored;
    }
    if (journal.phase === "committed") {
      for (const item of journal.items.filter(item => item.saved)) {
        for (const {destination_path:path} of item.entries) {
          const file = await destinations.read(path);
          if (file?.size !== item.size && file) {
            await assetImportTransaction(({verification}) => verification.put({
              schema_version:1, path, sha256:"", size_bytes:item.size, unavailable:true,
            }, path), true);
          }
        }
      }
    }
    await finishRecoveryImport(journal);
  }
}
