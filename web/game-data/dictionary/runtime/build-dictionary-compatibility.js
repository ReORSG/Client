import {assetPathKeys, fail, fetchBytes, ok, readOpfsFileIfPresent} from "../../../shared/io.js";
import {rustCore} from "../../../shared/rust-core.js";
import {projectScene} from "../../../scene/runtime/scene-schema.js";
import {SceneAssets} from "../../../scene/assets/scene-assets.js";
import {createCriticalSceneFileCheck} from "../../../scene/startup/critical-assets.js";
import {cacheFile, indexedScenePaths, staticInventory, verifiedBytes, verifyCachedStaticFile} from "../../../distribution/cache/distribution-files.js";
import {isOptionalScene} from "../../../distribution/manifest/distribution-plan.js";
import {dictionaryText, GENERATIONS_PATH} from "../generation/dictionary-generation-files.js";
import {assetMatches} from "../../../storage/asset-blob.js";
import {validateIsolatedCandidate} from "../../../distribution/build/staging/isolated-candidate-validation.js";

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
  const text = decoder.decode(bytes);
  let checked;
  try {
    checked = await projectScene(rustCore(), text, name, async reference => previous
      ? candidate.resolveSceneReference(reference, signal) : (await candidate.sceneReferencePaths(reference))[0],
      previous ? "critical" : "resources");
  } catch (error) {
    signal?.throwIfAborted();
    return incompatible(error.assetPath ?? path, "dictionary_scene_path_unavailable");
  }
  if (!checked.ok) return incompatible(path, checked.error);
  if (previous && !checked.value.ok) return incompatible(path, checked.value.error);
  if (previous && checked.value.ok && checked.value.value?.length) {
    let old;
    const unresolved = new Set();
    try { old = await projectScene(rustCore(), text, name, async reference => {
      try { return await previous.resolveSceneReference(reference, signal); }
      catch (error) {
        signal?.throwIfAborted();
        if (!["dictionary_scene_name_unavailable", "dictionary_scene_hash_unavailable"].includes(error.message)) throw error;
        const path = await candidate.resolveSceneReference(reference, signal);
        unresolved.add(path);
        return path;
      }
    }, "critical"); }
    catch (error) { signal?.throwIfAborted(); return ok(null); }
    if (!old.ok || !old.value.ok) return ok(null);
    const confirmPrevious = createCriticalSceneFileCheck(previous, signal);
    const confirmCandidate = createCriticalSceneFileCheck(candidate, signal);
    for (const [index, binding] of checked.value.value.entries()) {
      const oldBinding = old.value.value[index];
      if (!oldBinding) continue;
      const sources = JSON.stringify(oldBinding.sources);
      if ([...unresolved].some(path => sources.includes(JSON.stringify(path))) || !(await confirmPrevious([oldBinding])).ok) continue;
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

async function verifyCandidateDictionary(build, scope, dictionary, {previous, unavailableScenes, fetchMissingOptionalScenes, signal}) {
  const cache = await caches.open(build.cacheName);
  const inventory = await staticInventory(cache, build.manifestHash, scope, {transport:true});
  if (inventory.buildId !== build.id) return incompatible("static_manifest.json", "client_build_id_mismatch");
  const contents = new Map();
  for (const path of ["data/client-build/candidate-validation-probe.js", "pkg/reorsg_client.js", "pkg/reorsg_client_bg.wasm"])
    contents.set(path, await cacheFile(cache, inventory.files.get(path), scope));
  const root = [...GENERATIONS_PATH, String(dictionary.generation_id)];
  const manifestFile = await readOpfsFileIfPresent([...root, "asset_dictionary_manifest.json"]);
  if (!manifestFile) return incompatible("asset_dictionary_manifest.json", "dictionary_manifest_missing");
  const dictionaryManifest = await dictionaryText(manifestFile, {sha256:dictionary.manifest_sha256});
  const dictionaryFiles = new Map();
  const entries = JSON.parse(dictionaryManifest).files;
  if (!Array.isArray(entries)) return incompatible("asset_dictionary_manifest.json", "invalid_dictionary_manifest_entry");
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (!entry || !/^(css|exportjson|hca|html|jpg|js|json|otf|plist|png|ttc|ttf|usm)\/assets_dict\.json$/.test(entry.path))
      return incompatible("asset_dictionary_manifest.json", "invalid_dictionary_manifest_entry");
    const file = await readOpfsFileIfPresent([...root, ...entry.path.split("/")]);
    if (!file || !await assetMatches(file, entry.size_bytes, entry.sha256, signal))
      return incompatible(entry.path, "dictionary_file_integrity_failed");
    dictionaryFiles.set(entry.path, file);
  }
  const scenes = [];
  for (const [path, entry] of inventory.files) {
    if (!path.startsWith("assets/scene/") || !path.endsWith(".json") || path === "assets/scene/scene_index.json" || unavailableScenes?.has(path)) continue;
    const scene = await readSceneForCompatibility(cache, scope, build, entry, fetchMissingOptionalScenes, signal);
    if (!scene.ok) return scene;
    scenes.push([path.slice("assets/scene/".length, -".json".length), path, new Blob([scene.value])]);
  }
  const managedPaths = [...inventory.files.keys()].filter(path => path.startsWith("assets/")).map(path => path.slice("assets/".length));
  const result = await validateIsolatedCandidate({...build, bytes:inventory.bytes}, scope, contents, {
    signal, dictionaryInput:{dictionary, dictionaryManifest, dictionaryFiles, scenes, managedPaths, checkCritical:Boolean(previous)},
  });
  if (!result.ok) {
    if (["dictionary_managed_path_conflict", "dictionary_scene_path_unavailable"].includes(result.diagnostic))
      return {...incompatible(result.path, result.diagnostic), logContext:result.logContext};
    return result;
  }
  if (!previous || !result.value.length) return ok(null);
  const resolver = new SceneAssets();
  const old = await resolver.forDictionaryGeneration(previous);
  let next;
  try {
    next = await resolver.forDictionaryGeneration(dictionary);
    const criticalScenes = new Set(result.value);
    for (const [name, path, source] of scenes) {
      if (!criticalScenes.has(name)) continue;
      const checked = await checkScene(await source.arrayBuffer(), name, path, next, old, signal);
      if (!checked.ok) return checked;
    }
    return ok(null);
  } finally {
    old.invalidateDictionaries();
    next?.invalidateDictionaries();
  }
}

export async function verifyBuildDictionaryCompatibility(build, scope, dictionary, {
  previous = null, unavailableScenes, fetchMissingOptionalScenes = false, signal, candidateValidation = false,
} = {}) {
  signal?.throwIfAborted();
  if (!build.generation?.supported_dictionary_schema_versions.includes(dictionary.dictionary_schema_version))
    return incompatible("asset_dictionary_manifest.json", "dictionary_schema_unsupported");
  if (candidateValidation) return verifyCandidateDictionary(build, scope, dictionary, {
    previous:build.generation.supported_dictionary_schema_versions.includes(previous?.dictionary_schema_version) ? previous : null,
    unavailableScenes, fetchMissingOptionalScenes, signal,
  });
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
