import {assetPathKeys, assetPolicy, digest, opfsDirectory, readDirectoryFile} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {selectedClientBuild} from "../../distribution/build/runtime/client-build-storage.js";
import {readBuildGameAssetsManifest} from "../../distribution/manifest/distribution-manifest-projection.js";

async function read(directory, name) {
  const file = await readDirectoryFile(directory, name);
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("GameAssets metadata exceeds the JSON size limit");
  return file.arrayBuffer();
}

export async function managedAssetMarker(directory, name) {
  try {
    return JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(await read(directory, name)));
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

export const MATERIALIZING = "materializing.json";

export async function managedAssetInventory(marker) {
  if (!assetPolicy("source", marker.source).ok || !assetPolicy("revision", marker.revision).ok)
    throw new Error("Invalid GameAssets reference");
  const directory = await opfsDirectory(["cache", "game_assets", marker.source.commit_sha, marker.revision]);
  const manifest = await read(directory, "game_assets_manifest.json");
  if (await digest(manifest) !== marker.revision) throw new Error("GameAssets manifest hash mismatch");
  const text = new TextDecoder("utf-8", {fatal:true}).decode(manifest);
  const parsed = JSON.parse(rustCore().validate_game_assets_manifest(text));
  if (!parsed.ok) throw new Error(parsed.error);
  return {directory, entries:parsed.value.files};
}

function pathKey(path) {
  const result = assetPolicy("assetPathKey", path.slice("./assets/".length));
  return result.ok ? result.value : null;
}

function addInventoryKeys(keys, entries) {
  const normalized = assetPathKeys(entries.map(entry => entry.path.slice("./assets/".length)));
  for (const key of normalized) {
    if (key !== null) keys.add(key);
  }
}

// Call while holding the asset writer locks so the active reference cannot change.
export async function managedAssetPathKeys() {
  const keys = new Set();
  const build = selectedClientBuild();
  if (build) {
    const raw = await readBuildGameAssetsManifest(build.id, build.manifestHash);
    if (await digest(raw) !== build.gameAssetsHash) throw new Error("GameAssets manifest hash mismatch");
    const parsed = JSON.parse(rustCore().validate_game_assets_manifest(new TextDecoder("utf-8", {fatal:true}).decode(raw)));
    if (!parsed.ok) throw new Error(parsed.error);
    addInventoryKeys(keys, parsed.value.files);
  }
  let control;
  try {
    control = await opfsDirectory(["cache", "game_assets"]);
  } catch (error) {
    if (error.name === "NotFoundError") return keys;
    throw error;
  }
  try {
    for (const name of ["candidate.json", MATERIALIZING]) {
      const marker = await managedAssetMarker(control, name);
      if (!marker) continue;
      const inventory = await managedAssetInventory(marker);
      addInventoryKeys(keys, inventory.entries);
    }
    return keys;
  } catch (error) {
    throw Object.assign(new Error("配布データの保護範囲を確認できませんでした。", {cause:error}),
      {supportCode:"MANAGED_ASSET_INDEX_UNAVAILABLE"});
  }
}

export function isManagedAssetPath(keys, path) {
  return keys.has(pathKey(path));
}
