import {assetPolicy, boundary, digest, ok, opfsDirectory, readBoundedBody} from "../../shared/io.js";
import {assetHash, CHUNK_BYTES, writeAssetBlob, writeAssetBuffer} from "../../storage/asset-blob.js";
import {rustCore} from "../../shared/rust-core.js";
import {corruptData, missingData} from "../manifest/distribution-errors.js";
import {staticManifestPath} from "./distribution-cache-names.js";

export const manifestHashHeader = "X-ReORSG-Manifest-SHA256";

export async function readActiveCacheName(control, url) {
  const active = await control.match(url);
  return active ? active.text() : null;
}

export function writeStaticJournalStage(control, url, journal, stage) {
  return control.put(url, Response.json({...journal, stage}));
}

export function cacheDistributionManifest(cache, url, bytes, sha256) {
  return cache.put(url, new Response(bytes, {
    headers:{"Content-Type":"application/json", [manifestHashHeader]:sha256},
  }));
}

export function cacheStaticFile(cache, url, bytes, contentType) {
  return cache.put(url, new Response(bytes, {headers:{"Content-Type":contentType}}));
}

export function manifestPlacementInput(version, files) {
  return {version, files:files.map(entry => ({...entry, path:entry.path.slice(2)}))};
}

export async function verifiedBytes(body, entry, kind) {
  const isBlob = body instanceof Blob;
  const actualSize = isBlob ? body.size : body.byteLength;
  const logContext = {stage:"verify_file", expected_size:entry.size_bytes, actual_size:actualSize,
    expected_sha256:entry.sha256};
  if (actualSize !== entry.size_bytes) return {...corruptData(kind, entry.path, "size_mismatch"), logContext};
  const bytes = isBlob ? await body.arrayBuffer() : body;
  if (bytes.byteLength !== entry.size_bytes)
    return {...corruptData(kind, entry.path, "size_mismatch"),
      logContext:{...logContext, actual_size:bytes.byteLength}};
  const actual = await digest(bytes);
  if (actual !== entry.sha256) return {...corruptData(kind, entry.path, "hash_mismatch"),
    logContext:{...logContext, actual_sha256:actual}};
  return ok(bytes);
}

export async function staticInventory(cache, version, baseUrl, {recorded = false, transport = false} = {}) {
  const response = await cache.match(new URL("./" + staticManifestPath, baseUrl));
  if (!response) throw new Error("対象の起動用配布目録が見つかりません。");
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw Object.assign(new Error("起動用配布目録のキャッシュ応答が不正です。"),
      {reason:"cached_http_error", path:staticManifestPath, httpStatus:response.status});
  }
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) throw new Error(limit.error);
  const read = await readBoundedBody(response, limit.value);
  if (!read.ok) throw Object.assign(new Error(read.error), {reason:read.diagnostic});
  const bytes = read.value;
  if (await digest(bytes) !== version) throw new Error("起動用配布目録の照合に失敗しました。");
  const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
  const inventory = assetPolicy("staticDistributionInventory", text, version, recorded, transport);
  if (!inventory.ok) {
    // Preserve the browser's SyntaxError for malformed JSON and the manifest diagnostic for schema errors.
    if (inventory.error === "invalid_json") JSON.parse(text);
    if (inventory.error === "invalid_static_inventory_placement")
      throw new Error("安全に配置できない起動ファイルがあります。");
    throw Object.assign(new Error(inventory.error), {diagnostic:inventory.error, path:staticManifestPath});
  }
  const {files, buildId, clientVersion} = inventory.value;
  return {files:new Map(files.map(entry => [entry.path, entry])), bytes, buildId, clientVersion};
}

export async function cacheFile(cache, entry, baseUrl) {
  if (!entry) throw new Error("必須の起動ファイルが配布目録にありません。");
  const attempt = await boundary(() => verifyCachedStaticFile(cache, new URL("./" + entry.path, baseUrl), entry, "static",
    {asBlob:entry.kind === "wasm"}));
  const result = attempt.ok ? attempt.value : attempt;
  if (!result.ok) {
    const message = result.kind === "missing" ? "起動ファイルがありません: " : "起動ファイルの照合に失敗しました: ";
    throw Object.assign(new Error(message + entry.path, {cause:result.exception}), {
      diagnostic:result.diagnostic ?? result.reason ?? "cached_file_read_failed", path:entry.path,
      logContext:result.logContext,
    });
  }
  return result.value;
}

export async function storeStaticFile(parts, bytes, entry, kind, signal, {returnFile = false} = {}) {
  signal?.throwIfAborted();
  const parent = await opfsDirectory(parts.slice(0, -1), true);
  signal?.throwIfAborted();
  const {handle} = bytes instanceof ArrayBuffer || ArrayBuffer.isView(bytes)
    ? await writeAssetBuffer(parent, parts.at(-1), bytes, signal, entry.sha256)
    : await writeAssetBlob(parent, parts.at(-1), bytes instanceof Blob ? bytes : new Blob([bytes]), signal, entry.sha256);
  const file = await handle.getFile();
  const logContext = {stage:"verify_opfs_file", source:"opfs", expected_size:entry.size_bytes,
    actual_size:file.size, expected_sha256:entry.sha256};
  if (file.size !== entry.size_bytes)
    return {...corruptData(kind, entry.path, "size_mismatch"), logContext};
  const actual = await assetHash(file, signal);
  if (actual !== entry.sha256)
    return {...corruptData(kind, entry.path, "hash_mismatch"), logContext:{...logContext, actual_sha256:actual}};
  return ok(returnFile ? file : bytes instanceof ArrayBuffer ? bytes : await file.arrayBuffer());
}

export async function storeCachedStaticFile(cache, entry, baseUrl) {
  const bytes = await cacheFile(cache, entry, baseUrl);
  const saved = await storeStaticFile(entry.parts, bytes, entry, "static");
  if (!saved.ok) throw new Error(saved.error);
}

export function indexedScenePaths(index, files) {
  const entries = files instanceof Map ? [...files.values()] : files;
  const text = typeof index === "string" ? index : JSON.stringify(index);
  const checked = assetPolicy("initialSceneNames", text, entries.map(entry => entry.path));
  if (!checked.ok) throw new Error(checked.error);
  return new Map(JSON.parse(text).scenes.map(entry => [entry.scene_name, entry.path.slice(2)]));
}

export async function verifyCachedStaticFile(cache, url, entry, kind, {missing = "missing_cached_file", signal, verifyOnly = false, asBlob = false} = {}) {
  signal?.throwIfAborted();
  const response = await cache.match(url);
  signal?.throwIfAborted();
  if (!response) return missingData(kind, entry.path, missing);
  return verifyCachedStaticResponse(response, entry, kind, signal, verifyOnly, asBlob);
}

export async function verifyCachedStaticResponse(response, entry, kind, signal, verifyOnly = false, asBlob = false) {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return {...corruptData(kind, entry.path, "cached_http_error"),
      logContext:{stage:"read_cached_file", source:"cache", http_status:response.status}};
  }
  if (verifyOnly) return verifyCachedStream(response, entry, kind, signal);
  // Candidate WASM must not first be accumulated in the host WASM's linear memory.
  if (asBlob) {
    const checked = await verifiedBytes(await response.blob(), entry, kind);
    signal?.throwIfAborted();
    return checked;
  }
  const read = await readBoundedBody(response, entry.size_bytes, undefined, signal);
  if (!read.ok) return {...corruptData(kind, entry.path, read.diagnostic),
    logContext:{stage:"read_cached_file", source:"cache", expected_size:entry.size_bytes, actual_size:read.actualSize}};
  const verified = await verifiedBytes(read.value.buffer, entry, kind);
  signal?.throwIfAborted();
  return verified;
}

async function verifyCachedStream(response, entry, kind, signal) {
  const hash = new (rustCore().AssetSha256)();
  const reader = response.body?.getReader();
  const cancel = () => { void reader?.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener("abort", cancel, {once:true});
  let size = 0;
  let complete = !reader;
  try {
    while (reader) {
      signal?.throwIfAborted();
      const {done, value} = await reader.read();
      signal?.throwIfAborted();
      if (done) { complete = true; break; }
      size += value.byteLength;
      if (size > entry.size_bytes) break;
      for (let offset = 0; offset < value.byteLength; offset += CHUNK_BYTES) {
        signal?.throwIfAborted();
        hash.push(value.subarray(offset, offset + CHUNK_BYTES));
      }
    }
    const logContext = {stage:"verify_cached_file", source:"cache", expected_size:entry.size_bytes,
      actual_size:size, expected_sha256:entry.sha256};
    if (size !== entry.size_bytes) return {...corruptData(kind, entry.path, "size_mismatch"), logContext};
    const actual = hash.hex();
    return actual === entry.sha256 ? ok(null)
      : {...corruptData(kind, entry.path, "hash_mismatch"), logContext:{...logContext, actual_sha256:actual}};
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader?.releaseLock();
    hash.free();
  }
}

export async function readVerifiedScene(cache, files, baseUrl, path, signal) {
  signal?.throwIfAborted();
  if (!path) return corruptData("scene", "assets/scene/scene_index.json", "unlisted_scene");
  const entry = files instanceof Map ? files.get(path) : files.find(file => file.path === path);
  if (!entry) return corruptData("scene", path, "unlisted_scene");
  const result = await verifyCachedStaticFile(cache, new URL("./" + path, baseUrl), entry, "scene",
    {missing:"missing_file", signal});
  signal?.throwIfAborted();
  return {...result, path};
}
