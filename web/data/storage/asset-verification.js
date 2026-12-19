import {assetHash} from "./asset-blob.js";
import {assetImportTransaction} from "./offline-store.js";
import {digest} from "../../shared/io.js";

export function readAssetVerification(path) {
  return assetImportTransaction(({verification, handle, complete}) => {
    const request = verification.get(path);
    request.onsuccess = handle(() => complete(request.result));
  }, false, true);
}

export async function verifyStoredAsset(path, file, signal) {
  const record = await checkedVerification(path, file, signal);
  if (record === undefined) return null;
  const actual = await assetHash(file, signal);
  checkHash(record, actual, path);
  return actual;
}

// Callers that already need all bytes can parse the exact bytes that were verified.
export async function readVerifiedAssetBytes(path, file, signal) {
  const record = await checkedVerification(path, file, signal);
  const bytes = await file.arrayBuffer();
  signal?.throwIfAborted();
  if (bytes.byteLength !== file.size) throw new Error("Asset source changed while reading");
  if (record !== undefined) {
    const actual = await digest(bytes);
    signal?.throwIfAborted();
    checkHash(record, actual, path);
  }
  return bytes;
}

async function checkedVerification(path, file, signal) {
  signal?.throwIfAborted();
  const record = await readAssetVerification(path);
  signal?.throwIfAborted();
  if (record === undefined) return undefined;
  if (record.schema_version !== 1 || record.path !== path || record.unavailable ||
      typeof record.sha256 !== "string" || !/^(?:[a-f0-9]{64})?$/.test(record.sha256) ||
      record.size_bytes !== file.size)
    throw hashMismatch(path);
  return record;
}

function checkHash(record, actual, path) {
  if (record.sha256 && record.sha256 !== actual)
    throw hashMismatch(path);
}

function hashMismatch(path) {
  return Object.assign(new Error("保存済み素材が検証記録と一致しません: " + path),
    {supportCode:"ASSET_LOCAL_HASH_MISMATCH", assetPath:path});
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
