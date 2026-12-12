import {allocateLocalId} from "./storage/offline-store.js";
import {trackDestinationWrites} from "./storage/asset-writer-state.js";
import {backupPath, finishRecoveryImport, persistRecoveryImport,
  restoreImportItem, streamImportBlob, writeImportBytes} from "./storage/recovery-import-journal.js";

async function prepareBackups(journal, batch, destinations, signal) {
  for (const [itemIndex, item] of journal.items.entries()) {
    for (const [entryIndex, entry] of item.entries.entries()) {
      signal.throwIfAborted();
      const old = await destinations.read(entry.destination_path);
      if ((old?.size ?? null) !== entry.oldSize) throw new Error("確認後に保存先が変更されました。");
      if (!old) continue;
      const {directory, name} = await destinations.locate(backupPath(journal, itemIndex, entryIndex), true);
      const snapshot = batch[itemIndex].previous.get(entry.destination_path);
      await writeImportBytes(directory, name, old.size, use => streamImportBlob(snapshot, signal, use), signal);
    }
  }
}

async function saveItem(journal, index, candidate, destinations, signal) {
  const item = journal.items[index];
  try {
    for (const {destination_path:path} of item.entries) {
      signal.throwIfAborted();
      const {directory, name} = await destinations.locate(path, true);
      await writeImportBytes(directory, name, item.size, use => candidate.stream(signal, use), signal);
    }
    candidate.status = item.entries.some(entry => entry.oldSize !== null) ? "overwritten" : "new_saved";
    return {...item, saved:true};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    await restoreImportItem(journal, index, destinations);
    candidate.status = "failed";
    candidate.reason = error.message;
    candidate.reasonCode = error.supportCode;
    if (error.name === "QuotaExceededError") candidate.storageFull = true;
    return {...item, saved:false};
  }
}

export async function placeRecoveryBatch(batch, active, destinations, signal, onDone, onCommitted) {
  const current = (await reorsgClientBuildState()).active;
  if (current?.id !== active.id || current.active_revision !== active.active_revision ||
      current.dictionary?.generation_id !== active.dictionary.generation_id)
    throw new Error("取込中に有効な配布世代が変更されました。");
  const operation = await allocateLocalId("operation_id");
  const planned = {schema_version:2, operation_id:operation, phase:"planned",
    build_id:active.id, generation:active.dictionary.generation_id, revision:active.active_revision,
    items:batch.map(candidate => ({size:candidate.size, hash:candidate.hash ?? "",
      entries:candidate.writePaths.map(path => ({
        destination_path:path, oldSize:candidate.previous.get(path)?.size ?? null,
      }))}))};
  await persistRecoveryImport(planned);
  const paths = planned.items.flatMap((item, index) => item.entries.flatMap((entry, member) =>
    entry.oldSize === null ? [entry.destination_path] : [entry.destination_path, backupPath(planned, index, member)]));
  const prepared = {...planned, phase:"prepared"};
  let writing = false;
  let stopped = false;
  let items;
  try {
    items = await trackDestinationWrites(operation, paths, async () => {
      await prepareBackups(planned, batch, destinations, signal);
      await persistRecoveryImport(prepared, planned);
      writing = true;
      const results = [];
      for (const [index, candidate] of batch.entries()) {
        if (signal.aborted || stopped) results.push({...prepared.items[index], saved:false});
        else {
          results.push(await saveItem(prepared, index, candidate, destinations, signal));
          stopped = candidate.storageFull === true;
          onDone();
        }
      }
      return results;
    });
  } catch (error) {
    if (!writing && error.reason !== "writer_stop_unconfirmed") await finishRecoveryImport(planned);
    throw error;
  }
  const committed = {...prepared, phase:"committed", items};
  await persistRecoveryImport(committed, prepared);
  onCommitted(committed.items.filter(item => item.saved));
  await finishRecoveryImport(committed);
  if (stopped) throw new DOMException("素材を保存する空き容量が不足しました。", "QuotaExceededError");
}
