import {assetPolicy, digest} from "../../shared/io.js";
import {GAME_ASSETS_MANIFEST_PATH, GAME_ASSETS_SOURCE_PATH} from "../../game-data/catalog/asset-source.js";
import {openBuildFile} from "../build/runtime/client-build-storage.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", {fatal:true});

export function projectBuildMetadata(manifest, files) {
  const {source, inventory} = project(manifest);
  files.set(GAME_ASSETS_SOURCE_PATH, encoder.encode(source));
  files.set(GAME_ASSETS_MANIFEST_PATH, encoder.encode(inventory));
}

function project(manifest) {
  const result = assetPolicy("projectBuildMetadata", manifest);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readBuildGameAssetsManifest(id, manifestHash) {
  const file = await openBuildFile(id, "static_manifest.json");
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("Client manifest exceeds the JSON size limit");
  const raw = await file.arrayBuffer();
  if (await digest(raw) !== manifestHash) throw new Error("Client manifest hash mismatch");
  const parsed = assetPolicy("distributedBuildManifest", decoder.decode(raw));
  if (!parsed.ok || parsed.value.client_build_id !== id) throw new Error("Invalid Client manifest identity");
  return encoder.encode(project(parsed.value).inventory);
}
