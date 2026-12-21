import {assetPathKeys, assetPolicy, fail, fetchBytes, ok} from "../../shared/io.js";
import {SceneAssets} from "../../scene/scene-assets.js";
import {createCriticalSceneFileCheck} from "../../scene/startup/critical-assets.js";
import {cacheFile, indexedScenePaths, staticInventory, verifiedBytes, verifyCachedStaticFile} from "../distribution/distribution-files.js";
import {isOptionalScene} from "../distribution/distribution-plan.js";

const decoder = new TextDecoder("utf-8", {fatal:true});

function incompatible(path, diagnostic) {
  const message = diagnostic === "dictionary_managed_path_conflict"
    ? "素材辞書の参照先がClient Buildの管理ファイルと重複しています。"
    : "素材辞書とClient Buildの素材参照が一致しません。";
  return {...fail(message), kind:"deferred", path, diagnostic,
    logContext:{stage:"verify_build_dictionary_compatibility"}};
}

async function checkScene(bytes, name, path, candidate, previous, signal) {
  signal?.throwIfAborted();
  const checked = assetPolicy("sceneDictionaryCompatibility", decoder.decode(bytes), name, Boolean(previous));
  if (!checked.ok) return incompatible(path, checked.error);
  const {paths, criticalBindings} = checked.value;
  for (const [path, extension, key] of paths) {
    signal?.throwIfAborted();
    if (key === null || !await candidate.hasCanonicalAssetKey(key, extension))
      return incompatible(path, "dictionary_scene_path_unavailable");
  }
  if (criticalBindings?.length) {
    const confirmPrevious = createCriticalSceneFileCheck(previous, signal);
    const confirmCandidate = createCriticalSceneFileCheck(candidate, signal);
    for (const binding of criticalBindings) {
      if (!(await confirmPrevious([binding])).ok) continue;
      const result = await confirmCandidate([binding]);
      if (!result.ok) return incompatible(result.path, "dictionary_critical_asset_lost");
    }
  }
  return ok(null);
}

async function readSceneForCompatibility(cache, scope, build, entry, fetchMissingOptionalScenes, signal) {
  const cached = await verifyCachedStaticFile(cache, new URL("./" + entry.path, scope), entry, "scene", {signal});
  if (cached.kind !== "missing" || !fetchMissingOptionalScenes || !isOptionalScene(entry.path)) return cached;
  const bytes = await fetchBytes(`builds/${build.id}/${entry.path}`, {
    updateRevision:build.manifestHash, limit:entry.size_bytes, signal,
  });
  return bytes.ok ? verifiedBytes(bytes.value, entry, "scene") : bytes;
}

export async function verifyBuildDictionaryCompatibility(build, scope, dictionary, {
  previous = null, unavailableScenes, fetchMissingOptionalScenes = false, signal,
} = {}) {
  signal?.throwIfAborted();
  if (!build.generation?.supported_dictionary_schema_versions.includes(dictionary.dictionary_schema_version))
    return incompatible("asset_dictionary_manifest.json", "dictionary_schema_unsupported");
  const resolver = new SceneAssets();
  const candidate = await resolver.forDictionaryGeneration(dictionary);
  let old;
  try {
    signal?.throwIfAborted();
    old = previous && await resolver.forDictionaryGeneration(previous);
    const cache = await caches.open(build.cacheName);
    const inventory = await staticInventory(cache, build.manifestHash, scope);
    if (inventory.buildId !== build.id) return incompatible("static_manifest.json", "client_build_id_mismatch");
    const paths = [...inventory.files.keys()].filter(path => path.startsWith("assets/"));
    const managed = new Set(assetPathKeys(paths.map(path => path.slice("assets/".length))));
    managed.delete(null);
    for (const [key, path] of candidate.publishedDictionaryPaths()) {
      signal?.throwIfAborted();
      if (managed.has(key)) return incompatible(`./assets/${path}`, "dictionary_managed_path_conflict");
    }
    const index = decoder.decode(await cacheFile(cache, inventory.files.get("assets/scene/scene_index.json"), scope));
    for (const [name, path] of indexedScenePaths(index, inventory.files)) {
      signal?.throwIfAborted();
      const entry = inventory.files.get(path);
      if (unavailableScenes?.has(entry.path)) continue;
      const scene = await readSceneForCompatibility(cache, scope, build, entry, fetchMissingOptionalScenes, signal);
      if (!scene.ok) return scene;
      const checked = await checkScene(scene.value, name, path, candidate, old, signal);
      if (!checked.ok) return checked;
    }
    return ok(null);
  } finally {
    old?.invalidateDictionaries();
    candidate.invalidateDictionaries();
  }
}
