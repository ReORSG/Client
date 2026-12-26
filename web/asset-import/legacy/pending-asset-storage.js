import {assetPolicy, digest, opfsDirectory, writeFile} from "../../shared/io.js";
import {assetHash as contentHash, writeAssetBlob} from "../../storage/asset-blob.js";
import {recoveryRequired} from "../../storage/asset-operation-guard.js";
import {readFile} from "../../storage/asset-operation-journal.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "../../storage/offline-store.js";

export async function readAssignmentText() {
  const assignments = await readFile("./cache/unknown_resource/assignments.json");
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || (assignments && assignments.size > limit.value))
    throw new Error("素材の保留記録がサイズ上限を超えています。");
  return assignments
    ? new TextDecoder("utf-8", {fatal: true}).decode(await assignments.arrayBuffer())
    : '{"schema_version":2,"items":{}}';
}

export async function listPendingAssets() {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    const checked = assetPolicy("assetAssignments", await readAssignmentText());
    if (!checked.ok) throw new Error(checked.error);
    const items = [];
    for (const [id, record] of Object.entries(checked.value.items)) {
      let issue = null;
      if (!record.current_path.startsWith(`cache/unknown_resource/${id}/`)) {
        issue = "保留領域の保存先を確認できません。";
      } else {
        const stored = await readFile("./" + record.current_path);
        if (!stored) issue = "保留したファイルが見つかりません。";
        else if (await contentHash(stored) !== record.content_sha256)
          issue = "保留したファイルの SHA-256 が一致しません。";
      }
      items.push({id, name: record.original_filename, category: record.category,
        targetId: record.target_id, status: issue ? "invalid" : record.dictionary_status, issue});
    }
    return items;
  });
}

export async function removePendingAsset(currentPath, updated) {
  const directory = await opfsDirectory(["cache", "unknown_resource"]);
  const next = JSON.stringify(updated);
  await writeFile(directory, "assignments.json", next);
  if (await readAssignmentText() !== next) throw new Error("保留記録の更新を確認できませんでした。");
  const parts = currentPath.split("/");
  const parent = await opfsDirectory(parts.slice(0, -1));
  await parent.removeEntry(parts.at(-1));
}

export async function savePendingAsset(file, name, hash, pending, signal) {
  const importId = await allocateLocalId("import_id");
  const directory = await opfsDirectory(["cache", "unknown_resource"], true);
  const text = await readAssignmentText();
  const updated = assetPolicy("addAssetAssignment", text, importId, {
    original_filename: name, content_sha256: hash,
    current_path: `cache/unknown_resource/${importId}/source`,
    category: pending.category, target_id: pending.targetId,
    dictionary_status: "unmatched", assigned_path: "", created_at: Date.now(),
  });
  if (!updated.ok) throw new Error(updated.error);
  const next = new TextEncoder().encode(JSON.stringify(updated.value));
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || next.byteLength > limit.value) throw new Error("素材の保留記録がサイズ上限を超えています。");
  const id = String(importId);
  const target = await directory.getDirectoryHandle(id, {create: true});
  try {
    await writeAssetBlob(target, "source", file, signal);
    const saved = await (await target.getFileHandle("source")).getFile();
    if (saved.size !== file.size || await contentHash(saved, signal) !== hash)
      throw new Error("保留素材の読戻し検証に失敗しました。");
    await writeFile(target, "assignments-next.json", next);
    const record = await (await target.getFileHandle("assignments-next.json")).getFile();
    if (record.size !== next.byteLength || await contentHash(record) !== await digest(next))
      throw new Error("素材の保留記録の読戻し検証に失敗しました。");
    await target.removeEntry("assignments-next.json");
    signal?.throwIfAborted();
    await writeFile(directory, "assignments.json", next);
  } catch (error) {
    try {
      await directory.removeEntry(id, {recursive: true});
    } catch (cleanupError) {
      throw recoveryRequired(new AggregateError([error, cleanupError], error.message));
    }
    throw error;
  }
  return {status: "unmatched_saved", importId};
}
