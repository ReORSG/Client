import {assetPolicy, boundary, digest, ok, opfsDirectory, readDirectoryFile, readOpfsFile} from "../../shared/io.js";
import {corruptData, invalidPublishedData, missingData} from "../distribution/distribution-errors.js";
import {CHARACTER_FALLBACK, GAME_ASSETS_MANIFEST_PATH as MANIFEST} from "./asset-source.js";
import {openBuildFile} from "../client-build/client-build-storage.js";
import {readBuildGameAssetsManifest} from "../distribution/distribution-manifest-projection.js";

export const DECODER = new TextDecoder("utf-8", {fatal: true});
// Preserve BOM bytes so each CSV parser decides its own header contract.
const CSV_DECODER = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
export {MANIFEST};
let featureKinds;

export function catalogFeatureKinds() {
  if (!featureKinds) {
    const kinds = assetPolicy("catalogFeatureKinds");
    if (!kinds.ok) throw new Error(kinds.error);
    featureKinds = Object.freeze(kinds.value);
  }
  return featureKinds;
}

export function isCatalogFeatureKind(kind) {
  return catalogFeatureKinds().includes(kind);
}

export function isRequiredEntryFailure(entry, failure) {
  return !isCatalogFeatureKind(entry.kind) || failure.kind === "invalid_published_data";
}

const SCENE_INDEX = "./assets/scene/scene_index.json";

export function stagePath(source, revision) {
  return ["cache", "game_assets", String(source.commit_sha), revision];
}

export async function readFile(directory, name) {
  return fileBytes(await readDirectoryFile(directory, name));
}

export function parseGameAssetsManifest(wasm, bytes, clientFiles = null) {
  const text = DECODER.decode(bytes);
  const parsed = JSON.parse(clientFiles === null ? wasm.validate_game_assets_manifest(text)
    : wasm.plan_managed_assets(text, JSON.stringify(clientFiles)));
  if (!parsed.ok) return corruptData("game_assets", MANIFEST, parsed.error);
  const {files, plan} = parsed.value;
  return ok(plan === undefined ? {text, files} : {text, files, plan});
}

async function fileBytes(file) {
  return new Uint8Array(await file.arrayBuffer());
}

function openInstalledEntry(entry) {
  return readOpfsFile(entry.path.slice(2).split("/"));
}

async function checkedInstalledBytes(entry) {
  return checkedFileBytes(entry, await openInstalledEntry(entry));
}

export async function readVerifiedCatalogManifest(marker, missingReason, stage) {
  let manifest;
  try {
    if (marker.clientBuildId) manifest = await readBuildGameAssetsManifest(marker.clientBuildId, marker.build);
    else {
      const directory = stage ?? await opfsDirectory(stagePath(marker.source, marker.revision));
      const file = await readDirectoryFile(directory, MANIFEST);
      const limit = assetPolicy("jsonByteLimit");
      if (!limit.ok) return limit;
      if (file.size > limit.value) return corruptData("game_assets", MANIFEST, "json_size_limit_exceeded");
      manifest = await fileBytes(file);
    }
  } catch (error) {
    if (error.name === "NotFoundError") return missingData("game_assets", MANIFEST, missingReason);
    throw error;
  }
  if (await digest(manifest) !== marker.revision)
    return corruptData("game_assets", MANIFEST, "hash_mismatch");
  return ok(manifest);
}

export async function readCatalogEntryBytes(entry, clientBuildId) {
  return clientBuildId
    ? checkedFileBytes(entry, await openBuildFile(clientBuildId, entry.path.slice(2)))
    : checkedInstalledBytes(entry);
}

export async function commonFile(entry) {
  let parts = entry.path.slice(2).split("/");
  if (entry.kind === "asset_dictionary") {
    const dictionary = await opfsDirectory(["assets", "dict"]);
    const active = assetPolicy("dictionaryGeneration", DECODER.decode(await readFile(dictionary, "active.json")));
    if (!active.ok) return null;
    parts = ["assets", "dict", "generations", String(active.value.generation_id), ...parts.slice(2)];
  } else if (entry.kind !== "scene_json" && entry.path !== CHARACTER_FALLBACK && entry.path !== SCENE_INDEX) {
    return null;
  }
  return fileBytes(await readOpfsFile(parts));
}

export async function checkedBytes(entry, bytes) {
  if (bytes.byteLength !== entry.size_bytes) return corruptData("game_assets", entry.path, "size_mismatch");
  if (await digest(bytes) !== entry.sha256) return corruptData("game_assets", entry.path, "hash_mismatch");
  return ok(bytes);
}

async function checkedFileBytes(entry, file) {
  if (file.size !== entry.size_bytes) return corruptData("game_assets", entry.path, "size_mismatch");
  return checkedBytes(entry, await fileBytes(file));
}

export function decodeImageBitmap(wasm, extension, bytes) {
  const imageBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const mime = wasm.image_mime(extension, imageBytes);
  return createImageBitmap(new Blob([imageBytes], {type:mime}));
}

export async function decodeFile(wasm,entry,bytes,files,checkLocalScene = true) {
  if (entry.kind === "repository_data" || entry.kind === "asset_dictionary") return ok(null);
  if(entry.kind==="scene_json" && checkLocalScene) {
    // Scene bytes also belong to the validated Client build; both expectations must agree.
    const current = await checkedInstalledBytes(entry);
    if(!current.ok)throw new Error("SceneのRelease期待値とClient配布物が一致しません: "+entry.path);
  }
  if(entry.kind==="fallback_asset") {
    const decoded = await boundary(async () => {
      const bitmap = await decodeImageBitmap(wasm, entry.path.split(".").at(-1), bytes);
      bitmap.close();
    });
    return decoded.ok ? ok(null) : {
      ...invalidPublishedData("game_assets", entry.path, "fallback_decode_failed"),
      exception:decoded.exception, logContext:{stage:"decode_character_fallback"},
    };
  }
  const decoder = ["formation_csv","offline_item_csv"].includes(entry.kind) ? CSV_DECODER : DECODER;
  try {
    files[entry.path] = decoder.decode(bytes);
  } catch {
    return invalidPublishedData("game_assets", entry.path, "invalid_utf8");
  }
  return ok(null);
}

export function readInstalledEntry(wasm, entry, files) {
  return readVerifiedEntry(wasm, entry, files, () => openInstalledEntry(entry));
}

export function readStagedEntry(wasm, stage, entry, files, checkLocalScene) {
  return readVerifiedEntry(wasm, entry, files, () => readDirectoryFile(stage, entry.sha256), checkLocalScene);
}

export async function collectSavedEntries(wasm, stage, entries, {unavailable, materialized, clientBuildId}, onProgress, signal) {
  signal?.throwIfAborted();
  if (!Array.isArray(unavailable) || (unavailable.length > 0 && !assetPolicy("validCatalogUnavailableEntries",
    entries.map(entry => [entry.path, entry.kind]), unavailable).value))
    return corruptData("game_assets", MANIFEST, "invalid_local_marker");
  const skipped = new Set(unavailable);
  const failures = [];
  const files = {};
  const total = entries.length;
  onProgress("保存済みゲームデータを検証中", 0, total);
  let completed = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (skipped.has(entry.path)) {
      failures.push(missingData("game_assets", entry.path, "missing_saved_file"));
      continue;
    }
    const checked = clientBuildId
      ? await readVerifiedEntry(wasm, entry, files, () => openBuildFile(clientBuildId, entry.path.slice(2)), false)
      : materialized
      ? await readInstalledEntry(wasm, entry, files)
      : await readStagedEntry(wasm, stage, entry, files);
    signal?.throwIfAborted();
    if (!checked.ok) {
      if (isRequiredEntryFailure(entry, checked)) return checked;
      failures.push(checked);
      continue;
    }
    onProgress("保存済みゲームデータを検証中", ++completed, total);
  }
  return ok({files, failures});
}

export async function readVerifiedEntry(wasm, entry, files, openFile, checkLocalScene) {
  const saved = await boundary(async () => {
    let file;
    try {
      file = await openFile();
    } catch (error) {
      if (error.name === "NotFoundError") return missingData("game_assets", entry.path, "missing_saved_file");
      throw error;
    }
    const checked = await checkedFileBytes(entry, file);
    if (!checked.ok) return checked;
    const decoded = await decodeFile(wasm, entry, checked.value, files, checkLocalScene);
    if (decoded.diagnostic === "invalid_utf8" && isCatalogFeatureKind(entry.kind)) {
      files[entry.path] = null;
      return ok(null);
    }
    return decoded;
  });
  return saved.ok ? saved.value : corruptData("game_assets", entry.path, saved.error);
}
