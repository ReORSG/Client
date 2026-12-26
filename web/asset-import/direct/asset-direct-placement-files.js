import {opfsDirectory} from "../../shared/io.js";
import {assetHash, assetMatches, writeAssetBlob} from "../../storage/asset-blob.js";
import {validateImportFormat} from "../planning/asset-import-format.js";
import {trackDestinationWrites} from "../../storage/asset-writer-state.js";
import {importPayloadPath, removeCommittedPayload, restoreImportPayload, verifiedPayloadHandle} from "../storage/asset-import-payloads.js";

export async function exists(directory, name) {
  try {
    await directory.getFileHandle(name);
    return true;
  } catch (error) {
    if (error.name === "NotFoundError") return false;
    throw error;
  }
}

export async function readDestination(path) {
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  try {
    const directory = await opfsDirectory(parts);
    const handle = await directory.getFileHandle(name);
    return {directory, name, handle};
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

export async function verifyPrevious(entry, signal) {
  const destination = await readDestination(entry.destination_path);
  const file = await destination?.handle.getFile();
  if (!file || await assetHash(file, signal) !== entry.previous_sha256)
    throw new Error("上書き確認後に既存素材が変わりました。");
  return file;
}

export async function backupPrevious(entry, signal) {
  const file = await verifyPrevious(entry, signal);
  const parts = entry.backup_path.slice(2).split("/");
  const name = parts.pop();
  const {handle} = await writeAssetBlob(await opfsDirectory(parts, true), name, file, signal);
  if (await assetHash(await handle.getFile(), signal) !== entry.previous_sha256)
    throw new Error("既存素材のバックアップを検証できません。");
}

async function previousFromSibling(entry, siblings) {
  const extension = entry.destination_path.split(".").at(-1);
  for (const sibling of siblings) {
    if (sibling === entry || sibling.previous_sha256 !== entry.previous_sha256) continue;
    for (const path of [sibling.backup_path, sibling.destination_path]) {
      if (!path) continue;
      const copy = await readDestination(path);
      const file = await copy?.handle.getFile();
      if (!file || await assetHash(file) !== entry.previous_sha256) continue;
      await validateImportFormat(file, extension);
      return file;
    }
  }
  return null;
}

export async function revertPath(entry, siblings = []) {
  const destination = await readDestination(entry.destination_path);
  if (!entry.previous_existed) {
    if (destination) await destination.directory.removeEntry(destination.name);
    if (await readDestination(entry.destination_path)) throw new Error("未確定の素材が残っています。");
    return;
  }
  const current = await destination?.handle.getFile();
  const digest = await assetHash(current);
  if (digest === entry.previous_sha256) return;
  if (current && digest !== entry.new_sha256) throw new Error("復元対象の既存素材が変わりました。");
  const backup = await readDestination(entry.backup_path);
  const saved = await backup?.handle.getFile();
  const previous = await assetHash(saved) === entry.previous_sha256 ? saved : await previousFromSibling(entry, siblings);
  if (!previous) throw new Error("既存素材のバックアップを確認できません。");
  const parts = entry.destination_path.slice(2).split("/");
  const name = parts.pop();
  await writeAssetBlob(await opfsDirectory(parts, true), name, previous, undefined, entry.previous_sha256);
  await verifyPrevious(entry);
}

export async function verifyRetainedPath(path, size, sha256, signal) {
  const destination = await readDestination(path);
  const file = await destination?.handle.getFile();
  if (file?.size !== size || await assetHash(file, signal) !== sha256)
    throw new Error("既存素材が確認時の内容と一致しません。");
}

async function removeEmptyBackupDirectory(parts) {
  const name = parts.at(-1);
  try {
    const parent = await opfsDirectory(parts.slice(0, -1));
    const directory = await parent.getDirectoryHandle(name);
    for await (const _entry of directory.entries()) return;
    await parent.removeEntry(name);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
}

async function inspectMovePayload(item) {
  try {
    return {payload:await verifiedPayloadHandle(item), missing:false};
  } catch (error) {
    if (error.name === "NotFoundError") return {missing:true};
    if (error.supportCode === "ASSET_PAYLOAD_INVALID") return {missing:false};
    throw error;
  }
}

async function verifiedMoveDestination(item, entry) {
  const destination = await readDestination(entry.destination_path);
  if (!destination) return {exists:false};
  const file = await destination.handle.getFile();
  const valid = await assetMatches(file, item.size_bytes, item.content_sha256);
  return {exists:true, file:valid ? file : null};
}

export async function ensureMovePayload(item, entry) {
  if ((await inspectMovePayload(item)).payload) return;
  const {file} = await verifiedMoveDestination(item, entry);
  if (!file) throw new Error("移動前後のどちらからも配置待ちの素材を復元できません。");
  await validateImportFormat(file, item.original_filename.split(".").at(-1));
  await restoreImportPayload(item, file);
}

export async function moveReadyPayload(item, entry, directory, name, signal) {
  const {handle, file} = await verifiedPayloadHandle(item);
  if (typeof handle.move !== "function") return false;
  await validateImportFormat(file, item.original_filename.split(".").at(-1));
  signal.throwIfAborted();
  let moveError;
  try {
    await handle.move(directory, name);
  } catch (error) {
    moveError = error;
  }
  const source = await inspectMovePayload(item);
  const destination = await verifiedMoveDestination(item, entry);
  if (moveError?.name === "QuotaExceededError") throw moveError;
  if (source.missing && destination.file) {
    await validateImportFormat(destination.file, item.original_filename.split(".").at(-1));
    return true;
  }
  if (source.payload) {
    if (destination.exists) await revertPath(entry);
    return false;
  }
  throw new Error("移動元と保存先の状態を確認できません。", {cause:moveError});
}

export async function restoreMissingCommittedPath(path, repair) {
  if (await readDestination(path)) throw new Error("復元先に別の素材があります: " + path);
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  const parent = await opfsDirectory(parts, true);
  try {
    await writeAssetBlob(parent, name, repair.source, undefined, repair.sha256);
    await verifyRetainedPath(path, repair.size, repair.sha256);
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    const destination = await readDestination(path);
    if (destination && (await destination.handle.getFile()).size === 0)
      await destination.directory.removeEntry(name);
    throw error;
  }
}

export async function cleanPlacement(batch, items) {
  const placed = batch.items.flatMap((plan, index) =>
    plan.mode === "payload" && ["new_saved", "overwritten", "identical"].includes(plan.result_on_commit) ? [items[index]] : []);
  const entries = batch.items.flatMap(item => item.entries);
  const backups = entries.filter(entry => entry.backup_path).map(entry => ({entry,
    evidence:entry.backup_path.replace("/asset_ops/", "/asset_repair/").replace("/backup/", "/backup-evidence/")}));
  if (!placed.length && !backups.length) return;
  const paths = [...entries.map(entry => entry.destination_path), ...backups.flatMap(({entry, evidence}) => [entry.backup_path, evidence]),
    ...placed.map(item => importPayloadPath(item.import_id))];
  await trackDestinationWrites(batch.operation_id, paths, async () => {
    for (const item of placed) await removeCommittedPayload(item);
    const backupParents = new Set();
    for (const {entry, evidence} of backups) {
      const path = entry.backup_path;
      const backup = await readDestination(path);
      if (backup) {
        const file = await backup.handle.getFile();
        const sha256 = await assetHash(file);
        if (sha256 !== entry.previous_sha256) {
          const archived = await readDestination(evidence);
          if (archived) await verifyRetainedPath(evidence, file.size, sha256);
          else await restoreMissingCommittedPath(evidence, {source:file, size:file.size, sha256});
        }
        await backup.directory.removeEntry(backup.name);
      }
      backupParents.add(path.slice(2, path.lastIndexOf("/")));
    }
    // OPFS retains empty directories. An orphaned operation directory would
    // be treated as an interrupted file-journal operation on the next startup.
    for (const path of backupParents) {
      const parts = path.split("/");
      await removeEmptyBackupDirectory(parts);
      await removeEmptyBackupDirectory(parts.slice(0, -1));
    }
    if (backups.length)
      await removeEmptyBackupDirectory(["cache", "temp", "asset_ops", String(batch.operation_id)]);
  }, batch);
}
