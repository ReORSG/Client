import {assetPolicy, opfsDirectory, readOpfsFileIfPresent, writeFile} from "../../shared/io.js";
import {assetHash as contentHash, writeAssetBlob} from "./asset-blob.js";
import {forgetAssetVerification, recordAssetVerification} from "./asset-verification.js";

export const OPERATION_ROOT = ["cache", "temp", "asset_ops"];
export const JOURNAL = "journal.json";

export async function readFile(path) {
  return readOpfsFileIfPresent(path.slice(2).split("/"));
}

export async function verifyDestinations(journal, committed) {
  for (const entry of journal.entries) {
    const file = await readFile(entry.destination_path);
    const expected = committed ? entry.new_sha256 : entry.previous_sha256;
    if ((committed && file?.size !== entry.new_size_bytes) || await contentHash(file) !== expected)
      throw new Error(`素材の読戻し検証に失敗しました: ${entry.destination_path}`);
  }
}

async function rollback(journal, directory) {
  const restorations = [];
  for (const entry of journal.entries) {
    const current = await readFile(entry.destination_path);
    const currentHash = await contentHash(current);
    if (currentHash === entry.previous_sha256) continue;
    // An interrupted first write can leave an empty destination handle.
    const interruptedCreate = !entry.previous_existed && current?.size === 0;
    if (current && !interruptedCreate && (current.size !== entry.new_size_bytes || currentHash !== entry.new_sha256))
      throw new Error(`操作外で変更された素材を保護しました: ${entry.destination_path}`);

    const backup = entry.previous_existed ? await readFile(entry.backup_path) : null;
    if (entry.previous_existed && await contentHash(backup) !== entry.previous_sha256)
      throw new Error(`復元用の素材が欠落または破損しています: ${entry.destination_path}`);
    restorations.push({path: entry.destination_path, backup});
  }
  await writeFile(directory, JOURNAL, JSON.stringify({...journal, phase: "restoring"}));
  for (const {path, backup} of restorations) {
    const parts = path.slice(2).split("/");
    const parent = await opfsDirectory(parts.slice(0, -1), backup !== null);
    if (backup) await writeAssetBlob(parent, parts.at(-1), backup);
    else await parent.removeEntry(parts.at(-1));
  }
  await verifyDestinations(journal, false);
}

export async function readOperationJournal(name, directory) {
  if (directory.kind !== "directory") throw new Error("素材操作の保存形式が不正です。");
  const id = Number(name);
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== name)
    throw new Error("素材操作のディレクトリ名が不正です: " + name);
  const file = await (await directory.getFileHandle(JOURNAL)).getFile();
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("素材操作の記録が上限を超えています。");
  const text = new TextDecoder("utf-8", {fatal: true}).decode(await file.arrayBuffer());
  const checked = assetPolicy("assetOperationJournal", text, id);
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

export async function recoverOperation(root, name, directory) {
  const journal = await readOperationJournal(name, directory);
  if (journal.phase === "committed" || journal.phase === "prepared") {
    await verifyDestinations(journal, journal.phase === "committed");
  } else {
    await rollback(journal, directory);
  }
  if (journal.phase === "committed") await applyCommittedVerification(journal);
  await root.removeEntry(name, {recursive: true});
}

export function applyCommittedVerification(journal) {
  if (journal.verification) return recordAssetVerification(journal.verification, journal.entries);
  return forgetAssetVerification(journal.entries.filter(entry => entry.new_sha256 !== entry.previous_sha256)
    .map(entry => entry.destination_path));
}

export async function operationRoot() {
  try {
    return await opfsDirectory(OPERATION_ROOT);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}
