import {allocateLocalId} from "../../storage/offline-store.js";
import {trackDestinationWrites} from "../../storage/asset-writer-state.js";
import {backupPath, finishRecoveryImport, parallelRecoveryItems, persistRecoveryImport,
  restoreImportItem, streamImportBlob, verifyImportSize, writeImportBytes, writeImportStream} from "../../storage/recovery-import-journal.js";

async function prepareBackups(journal, batch, destinations, signal, onProgress, activity) {
  await parallelRecoveryItems(journal.items, async (item, itemIndex) => {
    for (const [entryIndex, entry] of item.entries.entries()) {
      signal.throwIfAborted();
      const old = await destinations.read(entry.destination_path);
      if ((old?.size ?? null) !== entry.oldSize) throw new Error("確認後に保存先が変更されました。");
      if (!old) continue;
      const {directory, name} = await destinations.locate(backupPath(journal, itemIndex, entryIndex), true);
      const snapshot = batch[itemIndex].previous.get(entry.destination_path);
      await writeImportBytes(directory, name, old.size, use => streamImportBlob(snapshot, signal, use), signal,
        detail => {
          onProgress("既存素材を保全中", detail);
          if (detail.bytes > 0) return activity();
        });
    }
  });
}

async function writeItem(item, candidate, destinations, signal, progress) {
  const handles = [];
  for (const {destination_path:path} of item.entries) {
    signal.throwIfAborted();
    const {directory, name} = await destinations.locate(path, true);
    signal.throwIfAborted();
    handles.push(await writeImportStream(directory, name, item.size,
      use => candidate.stream(signal, use), signal, progress));
  }
  return handles;
}

async function saveBatchItems(journal, batch, destinations, signal, onDone, onProgress, stopForQuota, stopped, activity) {
  const results = journal.items.map(item => ({...item, saved:false}));
  const written = [];
  const failures = new Map();
  const fail = (index, error) => {
    if (error.ioStopUnconfirmed || error.reason === "writer_stop_unconfirmed") throw error;
    if (error.name === "QuotaExceededError") {
      batch[index].storageFull = true;
      stopForQuota();
    }
    failures.set(index, error);
  };
  let completed = 0;
  const writing = detail => {
    onProgress("素材を書き込み中", {...detail, completed, total:batch.length});
    if (detail.bytes > 0) return activity();
  };
  writing({phaseStart:true});
  await parallelRecoveryItems(batch, async (candidate, index) => {
    try {
      const handles = await writeItem(journal.items[index], candidate, destinations, signal, writing);
      written.push({index, handles});
    } catch (error) {
      fail(index, error);
    }
    completed++;
    writing({phaseEnd:completed === batch.length});
  }, () => signal.aborted || stopped());

  // Every started writable has closed or aborted before metadata I/O begins.
  completed = 0;
  const verifying = detail => onProgress("保存結果を確認しています", {...detail, completed, total:written.length});
  verifying({phaseStart:true});
  await parallelRecoveryItems(written, async ({index, handles}) => {
    try {
      for (const handle of handles) await verifyImportSize(handle, journal.items[index].size);
      results[index].saved = true;
    } catch (error) {
      fail(index, error);
    }
    completed++;
    verifying({phaseEnd:completed === written.length});
    if (results[index].saved) onDone();
  });
  if (failures.size) {
    onProgress("未完了の保存を元に戻しています", {recovering:true});
    await parallelRecoveryItems([...failures], async ([index, error]) => {
      await restoreImportItem(journal, index, destinations);
      const candidate = batch[index];
      candidate.status = signal.aborted ? "unfinished" : "failed";
      candidate.reason = error.message;
      candidate.reasonCode = error.supportCode;
      onDone();
    });
  }
  return results;
}

export async function placeRecoveryBatch(batch, active, destinations, signal, onDone, onCommitted, onProgress = () => {}, activity = () => {}) {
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
      await prepareBackups(planned, batch, destinations, signal, onProgress, activity);
      await persistRecoveryImport(prepared, planned);
      writing = true;
      return saveBatchItems(prepared, batch, destinations, signal, onDone, onProgress,
        () => { stopped = true; }, () => stopped, activity);
    });
  } catch (error) {
    if (!writing && error.reason !== "writer_stop_unconfirmed") await finishRecoveryImport(planned);
    throw error;
  }
  const committed = {...prepared, phase:"committed", items};
  await persistRecoveryImport(committed, prepared);
  for (const [index, item] of items.entries()) {
    if (item.saved) batch[index].status = item.entries.some(entry => entry.oldSize !== null) ? "overwritten" : "new_saved";
  }
  onCommitted(committed.items.filter(item => item.saved));
  await finishRecoveryImport(committed);
  if (stopped) throw new DOMException("素材を保存する空き容量が不足しました。", "QuotaExceededError");
}
