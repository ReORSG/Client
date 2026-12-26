import {assetPolicy, opfsDirectory, writeFile} from "../../shared/io.js";
import {assetHash as contentHash, writeAssetBlob} from "../../storage/asset-blob.js";
import {recoveryRequired} from "../../storage/asset-operation-guard.js";
import {JOURNAL, OPERATION_ROOT, applyCommittedVerification, readFile,
  recoverOperation, verifyDestinations} from "../../storage/asset-operation-journal.js";
import {trackDestinationWrites} from "../../storage/asset-writer-state.js";
import {allocateLocalId} from "../../storage/offline-store.js";

async function prepareEntries(paths, operationId, file, approvedHashes, signal) {
  const sha256 = await contentHash(file, signal);
  const entries = [];
  const previousFiles = [];
  for (const path of paths) {
    const previous = await readFile(path);
    const previousHash = await contentHash(previous, signal);
    if (previous && previousHash !== sha256 && approvedHashes.get(path) !== previousHash)
      throw new Error(`既存素材の上書き確認が必要です: ${path}`);
    entries.push({
      destination_path: path, new_sha256: sha256, new_size_bytes: file.size,
      previous_existed: previous !== null,
      backup_path: previous ? `./cache/temp/asset_ops/${operationId}/backup/${entries.length}` : null,
      previous_sha256: previousHash,
    });
    previousFiles.push(previous);
  }
  return {entries, previousFiles};
}

export async function replaceImportedAsset(paths, file, approvedHashes, verification, signal) {
  const operationId = await allocateLocalId("operation_id");
  const {entries, previousFiles} = await prepareEntries(paths, operationId, file, approvedHashes, signal);
  signal?.throwIfAborted();
  const journal = {schema_version: 2, operation_id: operationId, kind: "multi_path_import",
    phase: "prepared", entries, verification};
  const changed = entries.filter(entry => entry.new_sha256 !== entry.previous_sha256);
  if (changed.length === 0) {
    await applyCommittedVerification(journal);
    return operationId;
  }
  const root = await opfsDirectory(OPERATION_ROOT, true);
  const name = String(operationId);
  const directory = await root.getDirectoryHandle(name, {create: true});
  const persist = async phase => {
    const text = JSON.stringify({...journal, phase});
    const checked = assetPolicy("assetOperationJournal", text, operationId);
    if (!checked.ok) throw new Error(checked.error);
    await writeFile(directory, JOURNAL, text);
    const saved = await (await directory.getFileHandle(JOURNAL)).getFile();
    if (await saved.text() !== text) throw new Error("Asset journal readback failed");
  };
  let prepared = false;
  try {
    await persist("prepared");
    prepared = true;
    let backup;
    for (const [index, previous] of previousFiles.entries()) {
      const entry = entries[index];
      if (!previous || entry.previous_sha256 === entry.new_sha256) continue;
      backup ??= await directory.getDirectoryHandle("backup", {create: true});
      await writeAssetBlob(backup, String(index), previous, signal);
      if (await contentHash(await readFile(entry.backup_path), signal) !== entry.previous_sha256)
        throw new Error(`旧素材の退避検証に失敗しました: ${entry.destination_path}`);
    }
    // Both callers provide an OPFS snapshot held under the writer lock.
    // Recovery restores from Backup or removes a new destination without reading this snapshot.
    await persist("staged");
    signal?.throwIfAborted();
    // After the first destination write, complete installation or rollback as a unit.
    await trackDestinationWrites(operationId, changed.map(entry => entry.destination_path), async () => {
      for (const entry of changed) {
        const parts = entry.destination_path.slice(2).split("/");
        await writeAssetBlob(await opfsDirectory(parts.slice(0, -1), true), parts.at(-1), file);
      }
    });
    await persist("installed");
    await verifyDestinations(journal, true);
    await persist("committed");
    await applyCommittedVerification(journal);
  } catch (error) {
    if (error.reason === "writer_stop_unconfirmed" || error.ioStopUnconfirmed)
      throw recoveryRequired(error);
    try {
      if (prepared) await recoverOperation(root, name, directory);
      else await root.removeEntry(name, {recursive: true});
    } catch (recoveryError) {
      throw recoveryRequired(new AggregateError([error, recoveryError],
        `素材操作 ${name} の復元が必要です（recovery_required）: ${recoveryError.message}`));
    }
    throw error;
  }
  await root.removeEntry(name, {recursive: true});
  return operationId;
}
