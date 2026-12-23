import {opfsDirectory, readOpfsFileIfPresent} from "../../../shared/io.js";
import {assetMatches, writeAssetBlob} from "../../../storage/asset-blob.js";
import {readAssetVerification, recordAssetVerification, restoreAssetVerification} from "../../../storage/asset-verification.js";

export async function dictionaryAssetFile(path) {
  return readOpfsFileIfPresent(path.slice(2).split("/"));
}

export function obsoleteBackupPath(id, path) {
  return `./cache/obsolete_assets/${id}/` + path.slice("./assets/".length);
}

export async function verifyRelocationTarget(target, snapshot) {
  const file = await dictionaryAssetFile(target);
  const receipt = await readAssetVerification(target) ?? null;
  if (JSON.stringify(receipt) !== JSON.stringify(snapshot?.receipt ?? null) ||
      (snapshot ? !await matchesObsoleteFile(file, snapshot) : Boolean(file)))
    throw new Error("確認後に素材の再配置先が変更されています: " + target);
  return file;
}

async function applyDictionaryRelocation(entry, id, generation, backup, action) {
  const previous = await readAssetVerification(entry.path);
  const {targets, existing, group, original_filename, approved_at} = entry.relocation;
  if (action === "archive") {
    for (const target of targets) {
      const snapshot = existing[target];
      const displaced = await verifyRelocationTarget(target, snapshot);
      if (snapshot?.sha256 === entry.sha256) continue;
      if (snapshot) await storeObsoleteFile(obsoleteBackupPath(id, target), displaced, snapshot);
      await storeObsoleteFile(target, backup, entry);
    }
    await recordAssetVerification({
      import_id:previous.import_id, original_filename, dictionary_generation_id:generation,
      candidate_group_sha256:group, approved_at,
    }, targets.map(target => ({destination_path:target,new_sha256:entry.sha256,new_size_bytes:entry.size_bytes})));
    return;
  }
  for (const target of targets)
    await applyDictionaryRelocationTarget(entry, id, target, generation, action, previous.import_id);
  if (action === "restore") await restoreAssetVerification(targets, existing);
}

async function applyDictionaryRelocationTarget(entry, id, target, generation, action, importId) {
  const {existing, group, original_filename, approved_at} = entry.relocation;
  const snapshot = existing[target];
  const file = await dictionaryAssetFile(target);
  const record = await readAssetVerification(target) ?? null;
  const matchesRecord = record?.schema_version === 1 && record.path === target &&
    record.sha256 === entry.sha256 && record.size_bytes === entry.size_bytes &&
    record.import_id === importId && record.original_filename === original_filename &&
    record.dictionary_generation_id === generation && record.candidate_group_sha256 === group &&
    record.approved_at === approved_at;
  if (action === "restore") {
    if (!matchesRecord && JSON.stringify(record) !== JSON.stringify(snapshot?.receipt ?? null))
      throw new Error("再配置先の取込記録が変更されています: " + target);
    await restoreDictionaryRelocationTarget(entry, id, target, file, snapshot);
  } else if (!matchesRecord || !await matchesObsoleteFile(file, entry)) {
    throw new Error("再配置した素材を確認できません: " + target);
  } else if (snapshot && snapshot.sha256 !== entry.sha256 &&
      !await matchesObsoleteFile(await dictionaryAssetFile(obsoleteBackupPath(id, target)), snapshot)) {
    throw new Error("上書き前の素材の退避先を確認できません: " + target);
  }
}

async function restoreDictionaryRelocationTarget(entry, id, target, file, snapshot) {
  if (!snapshot) {
    if (!file) return;
    if (file.size !== 0 && !await matchesObsoleteFile(file, entry))
      throw new Error("再配置先の素材が変更されています: " + target);
    await removeObsoleteFile(target);
    return;
  }
  if (snapshot.sha256 === entry.sha256) {
    if (!await matchesObsoleteFile(file, snapshot)) throw new Error("保持した素材を確認できません: " + target);
    return;
  }
  const backupPath = obsoleteBackupPath(id, target);
  const backup = await dictionaryAssetFile(backupPath);
  if (!await matchesObsoleteFile(file, snapshot)) {
    if (!await matchesObsoleteFile(backup, snapshot) || (file && !await matchesObsoleteFile(file, entry)))
      throw new Error("上書きした素材を復元できません: " + target);
    await storeObsoleteFile(target, backup, snapshot);
  }
  if (backup) await removeObsoleteFile(backupPath);
}

export async function matchesObsoleteFile(file, entry) {
  return file && await assetMatches(file, entry.size_bytes, entry.sha256);
}

async function storeObsoleteFile(path, file, entry) {
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  const parent = await opfsDirectory(parts, true);
  const {handle} = await writeAssetBlob(parent, name, file, undefined, entry.sha256);
  if (!await matchesObsoleteFile(await handle.getFile(), entry))
    throw new Error("素材退避の読戻しに失敗しました: " + path);
}

async function removeObsoleteFile(path) {
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  await (await opfsDirectory(parts)).removeEntry(name);
}

// The static publisher validates the journal paths and holds a writer ticket for both copies.
export async function applyDictionaryObsoleteFiles(replacement, id, action) {
  for (const entry of replacement.obsolete ?? []) {
    if (entry.relocation?.retain_source) {
      const file = await dictionaryAssetFile(entry.path);
      if (!await matchesObsoleteFile(file, entry)) throw new Error("保持する素材が変更されています: " + entry.path);
      await applyDictionaryRelocation(entry, id, replacement.next.generation_id, file, action);
      continue;
    }
    const backupPath = obsoleteBackupPath(id, entry.path);
    const current = await dictionaryAssetFile(entry.path);
    const backup = await dictionaryAssetFile(backupPath);
    if (action === "archive") {
      if (backup || !await matchesObsoleteFile(current, entry)) throw new Error("退避対象が変更されています: " + entry.path);
      await storeObsoleteFile(backupPath, current, entry);
      if (entry.relocation) {
        const copied = await dictionaryAssetFile(backupPath);
        await applyDictionaryRelocation(entry, id, replacement.next.generation_id, copied, action);
      }
      await removeObsoleteFile(entry.path);
      continue;
    }
    if (action === "verify") {
      if (current || !await matchesObsoleteFile(backup, entry))
        throw new Error("確定した退避素材を確認できません: " + entry.path);
    } else if (action === "restore") {
      if (!current) {
        if (!await matchesObsoleteFile(backup, entry)) throw new Error("退避素材を復元できません: " + entry.path);
        await storeObsoleteFile(entry.path, backup, entry);
      } else if (!await matchesObsoleteFile(current, entry)) {
        throw new Error("復元先の素材が変更されています: " + entry.path);
      }
    } else {
      throw new Error("素材退避の操作が不正です。");
    }
    if (entry.relocation) await applyDictionaryRelocation(entry, id, replacement.next.generation_id, backup, action);
    if (action === "restore" && backup) await removeObsoleteFile(backupPath);
  }
}
