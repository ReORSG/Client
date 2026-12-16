import {assetHash} from "./asset-blob.js";
import {assetImportTransaction} from "./offline-store.js";

export function readAssetVerification(path) {
  return assetImportTransaction(({verification, handle, complete}) => {
    const request = verification.get(path);
    request.onsuccess = handle(() => complete(request.result));
  }, false, true);
}

export async function verifyStoredAsset(path, file, signal) {
  signal?.throwIfAborted();
  const record = await readAssetVerification(path);
  signal?.throwIfAborted();
  if (record === undefined) return null;
  if (record.schema_version !== 1 || record.path !== path || record.unavailable ||
      typeof record.sha256 !== "string" || !/^(?:[a-f0-9]{64})?$/.test(record.sha256) ||
      record.size_bytes !== file.size)
    throw Object.assign(new Error("保存済み素材が検証記録と一致しません: " + path),
      {supportCode:"ASSET_LOCAL_HASH_MISMATCH", assetPath:path});
  const actual = await assetHash(file, signal);
  if (record.sha256 && record.sha256 !== actual)
    throw Object.assign(new Error("保存済み素材が検証記録と一致しません: " + path),
      {supportCode:"ASSET_LOCAL_HASH_MISMATCH", assetPath:path});
  return actual;
}

export function forgetAssetVerification(paths) {
  return assetImportTransaction(({verification}) => {
    for (const path of paths) verification.delete(path);
  }, true, true);
}

export function restoreAssetVerification(paths, previous) {
  return assetImportTransaction(({verification}) => {
    for (const path of paths) {
      const record = previous[path]?.receipt;
      if (record) verification.put(record, path);
      else verification.delete(path);
    }
  }, true, true);
}

export function recordAssetVerification(metadata, entries) {
  return assetImportTransaction(({verification}) => {
    for (const entry of entries) {
      const path = entry.destination_path;
      verification.put({
        schema_version: 1, path, import_id: metadata.import_id,
        original_filename: metadata.original_filename,
        sha256: entry.new_sha256, size_bytes: entry.new_size_bytes,
        dictionary_generation_id: metadata.dictionary_generation_id,
        candidate_group_sha256: metadata.candidate_group_sha256, approved_at: metadata.approved_at,
      }, path);
    }
  }, true, true);
}

export function verificationMetadata(importId, filename, generationId, group) {
  return {import_id: importId, original_filename: filename, dictionary_generation_id: generationId,
    candidate_group_sha256: group ?? null, approved_at: Date.now()};
}
