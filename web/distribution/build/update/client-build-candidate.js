import {assetPolicy, boundary, digest, fail, ok, readOpfsFileIfPresent} from "../../../shared/io.js";
import {rustCore} from "../../../shared/rust-core.js";
import {projectBuildMetadata} from "../../manifest/distribution-manifest-projection.js";
import {GAME_ASSETS_MANIFEST_PATH} from "../../../game-data/catalog/asset-source.js";
import {isCatalogFeatureKind} from "../../../game-data/catalog/game-assets-files.js";
import {validateStaticSources} from "../../static-source-validation.js";
import {cacheDistributionManifest, indexedScenePaths, manifestHashHeader, manifestPlacementInput, storeStaticFile,
  verifyCachedStaticFile, verifyCachedStaticResponse} from "../../cache/distribution-files.js";
import {restoreActiveManifestFile} from "../../distribution-downloads.js";
import {checkPublishedClientBuild} from "../runtime/client-build-manifests.js";
import {buildCandidatePrefix, staticManifestPath} from "../../cache/distribution-cache-names.js";
import {buildStorageParts, matchesClientBuild, rememberPreparedBuild, selectedClientBuild} from "../runtime/client-build-storage.js";
import {SCENE_INDEX, isOptionalScene} from "../../manifest/distribution-plan.js";
import {prepareFile} from "../staging/build-file.js";
import {prepareManagedAssets} from "../staging/managed-assets.js";
import {buildPackageStaging} from "../staging/build-packages.js";
import {assetMatches} from "../../../storage/asset-blob.js";
import {pruneUnlistedScenes} from "./client-build-scene-cleanup.js";
import {invalidPublishedData, missingData} from "../../manifest/distribution-errors.js";
import {validateIsolatedCandidate} from "../staging/isolated-candidate-validation.js";
import {probeSaveReader} from "../trial/client-build-save-compatibility.js";

async function retainOrCacheManifest(cache, url, candidate, entry, repairActive, signal) {
  if (repairActive) {
    const existing = await boundary(async () => {
      const response = await cache.match(url);
      if (!response?.ok || response.headers.get(manifestHashHeader) !== entry.sha256 ||
          response.headers.get("Content-Type") !== "application/json")
        return null;
      return verifyCachedStaticResponse(response, entry, "manifest", signal);
    });
    signal?.throwIfAborted();
    if (existing.kind === "storage_full") throw existing.exception;
    if (existing.ok && existing.value?.ok) return existing.value;
  }
  await cacheDistributionManifest(cache, url, candidate.bytes, entry.sha256);
  return verifyCachedStaticFile(cache, url, entry, "manifest", {signal});
}

async function validateBuildMarkers(candidate, contents) {
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const page = decoder.decode(await contents.get("index.html").arrayBuffer());
  const html = new DOMParser().parseFromString(page, "text/html");
  const worker = decoder.decode(await contents.get("sw.js").arrayBuffer());
  if (html.querySelector('meta[name="client-build-id"]')?.content !== String(candidate.id) ||
      !worker.split(/\r?\n/).includes(`const CLIENT_BUILD_ID = ${candidate.id};`))
    return {...fail("起動ページまたはService WorkerのBuild IDが配布目録と一致しません。"),
      diagnostic:"client_build_id_mismatch"};
  return ok(null);
}

function initialSceneAssetSource(acquire) {
  const assets = new Map();
  let queue = Promise.resolve();
  return {
    read(path) {
      if (assets.has(path)) return assets.get(path);
      if (!acquire) throw new Error("初回準備画面の検証済み依存範囲にありません: " + path);
      const load = acquire;
      const asset = queue.then(() => load(path));
      assets.set(path, asset);
      queue = asset.then(() => undefined, () => undefined);
      return asset;
    },
    freeze() {
      acquire = null;
      return queue;
    },
    close() {
      acquire = null;
      assets.clear();
    },
  };
}

export async function stageClientBuild(candidate, scope, onProgress, {
  readSource = null, repairActive = false, allowUnavailableFeatures = false, initial = false, localOnly = false,
  onInitialScene, signal, expectedActive, includeSaveProbeFiles = false,
} = {}) {
  signal?.throwIfAborted();
  let cacheName = buildCandidatePrefix + candidate.manifestHash;
  let prior;
  let repairMetadata;
  if (repairActive) {
    const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
    if (pending || preparing || dictionaryJournal)
      return {...fail("Clientの更新または辞書の切り替えが終わってから修復してください。"),
        kind:"deferred", diagnostic:"build_or_dictionary_update_pending"};
    if (active?.id !== candidate.id || active.manifestHash !== candidate.manifestHash ||
        (expectedActive && !matchesClientBuild(active, expectedActive)))
      return fail("修復するClient Buildが変更されました。");
    repairMetadata = new Map();
    if (candidate.generation) projectBuildMetadata(candidate.generation, repairMetadata);
    const gameAssets = repairMetadata.get(GAME_ASSETS_MANIFEST_PATH);
    const gameAssetsHash = gameAssets && await digest(gameAssets);
    signal?.throwIfAborted();
    if (!gameAssets || gameAssetsHash !== active.gameAssetsHash)
      return {...fail("修復するGameAssets目録が使用中のBuildと一致しません。"),
        path:GAME_ASSETS_MANIFEST_PATH, diagnostic:"game_assets_manifest_mismatch"};
    cacheName = active.cacheName;
    prior = active;
  } else if (!initial && candidate.generation) {
    prior = selectedClientBuild() ?? (await reorsgClientBuildState()).active;
  }
  const isolated = Boolean(!initial && !repairActive && candidate.generation && prior && prior.id !== candidate.id);
  const cache = await caches.open(cacheName);
  const manifest = manifestPlacementInput(candidate.manifestHash, candidate.files);
  const plan = assetPolicy("clientBuildStagingPlan", manifest, Boolean(candidate.generation), initial);
  if (!plan.ok || plan.value.invalid_path)
    return fail("更新候補の配布パスが不正です。");
  const manifestUrl = new URL(staticManifestPath, scope);
  const manifestParts = buildStorageParts(candidate.id, staticManifestPath);
  const manifestEntry = {path:staticManifestPath, size_bytes:candidate.bytes.byteLength, sha256:candidate.manifestHash};
  const existing = !repairActive && await readOpfsFileIfPresent(manifestParts);
  const manifestMatches = existing && await assetMatches(existing, manifestEntry.size_bytes, manifestEntry.sha256, signal);
  if (existing && !manifestMatches && !localOnly)
    return {...fail("同じBuild IDに異なる配布目録が保存されています。"), diagnostic:"client_build_manifest_conflict"};
  signal?.throwIfAborted();
  const cachedManifest = await retainOrCacheManifest(cache, manifestUrl, candidate, manifestEntry, repairActive, signal);
  if (!cachedManifest.ok) return cachedManifest;
  signal?.throwIfAborted();
  if (!manifestMatches) {
    const savedManifest = repairActive
      ? await restoreActiveManifestFile(candidate, staticManifestPath, candidate.bytes, signal)
      : await storeStaticFile(manifestParts, candidate.bytes, manifestEntry, "manifest", signal);
    if (!savedManifest.ok) return savedManifest;
  }
  const contents = new Map();
  const unavailable = new Map();
  const sourceOptions = {readSource:localOnly ? entry => missingData("static", entry.path, "prepared_file_missing") : readSource,
    reuseStored:localOnly || repairActive || Boolean(manifestMatches), localOnly, signal,
    priorId:prior?.id ?? selectedClientBuild()?.id};
  const {order} = plan.value;
  let received = 0;
  const receivedByFile = new Map();
  const packages = buildPackageStaging(candidate, scope, cache, plan.value, {signal, onProgress, onBytes:recordBytes, prior, repairActive, localOnly});
  const totalBytes = localOnly ? 0 : packages.totalBytes;
  const progress = () => onProgress(localOnly ? "取得済みClientを検証中" : "Clientを取得・検証中", contents.size, manifest.files.length,
    {received, total:Number.isSafeInteger(totalBytes) ? totalBytes : null});
  function recordBytes(key, bytes) {
    const previous = receivedByFile.get(key) ?? 0;
    if (bytes <= previous) return;
    received += bytes - previous;
    receivedByFile.set(key, bytes);
    progress();
  }
  progress();
  const entryIndexes = new Map(manifest.files.map((entry, index) => [entry.path, index]));
  async function collect(index) {
    const entry = manifest.files[index];
    if (contents.has(entry.path)) return ok(contents.get(entry.path));
    const unpacked = await packages.prepare(entry.path);
    if (!unpacked.ok) return unpacked;
    const saved = await prepareFile(cache, candidate, entry, scope, plan.value.files[index].content_type, {
      ...sourceOptions,
      onBytes:bytes => recordBytes(entry.path, bytes),
    });
    signal?.throwIfAborted();
    if (saved.ok) {
      contents.set(entry.path, saved.value);
      progress();
    }
    return saved;
  }
  async function collectBuildAsset(path) {
    const index = entryIndexes.get(path);
    if (index === undefined) throw new Error("初回準備用の素材が配布目録にありません: " + path);
    const saved = await collect(index);
    if (!saved.ok) throw new Error(saved.error);
    return {blob:saved.value, hash:manifest.files[index].sha256};
  }
  let indexed;
  if (!isolated) {
    const sceneIndex = entryIndexes.get(SCENE_INDEX);
    if (sceneIndex === undefined) return invalidPublishedData("scene", SCENE_INDEX, "missing_scene_index");
    const savedIndex = await collect(sceneIndex);
    if (!savedIndex.ok) return savedIndex;
    indexed = await boundary(async () => indexedScenePaths(
      new TextDecoder("utf-8", {fatal:true}).decode(await savedIndex.value.arrayBuffer()), manifest.files));
    if (!indexed.ok) return invalidPublishedData("scene", SCENE_INDEX, indexed.error);
  }
  async function showProgressScene(path, name) {
    const index = entryIndexes.get(path);
    if (index === undefined || !onInitialScene) return;
    const saved = await collect(index);
    if (!saved.ok) return;
    const preview = initialSceneAssetSource(collectBuildAsset);
    try {
      await onInitialScene({path, sceneName:name, indexBytes:await contents.get(SCENE_INDEX).arrayBuffer(), sceneBytes:await saved.value.arrayBuffer(),
        progress:{complete:contents.size, total:manifest.files.length},
        readBuildAsset:preview.read, closeBuildAssets:preview.close});
    } finally {
      await preview.freeze();
    }
  }
  await pruneUnlistedScenes({id:candidate.id, cacheName}, manifest.files, scope, signal);
  if (initial && onInitialScene) {
    await showProgressScene(indexed.value.get("scene_downloading"), "scene_downloading");
    await showProgressScene(indexed.value.get("loading_assets"), "loading_assets");
  }
  for (const index of order ?? manifest.files.keys()) {
    const entry = manifest.files[index];
    const saved = await collect(index);
    if (!saved.ok) {
      const scene = entry.kind === "scene_json" && isOptionalScene(entry.path);
      if (!allowUnavailableFeatures || (!scene && !isCatalogFeatureKind(entry.kind)) ||
          !["missing", "network"].includes(saved.kind)) return saved;
      await cache.delete(new URL(entry.path, scope));
      unavailable.set(entry.path, saved);
      continue;
    }
  }
  if (!contents.has("index.html") || !contents.has("sw.js"))
    return fail("起動ページまたはService Workerが配布目録にありません。");
  const marks = await validateBuildMarkers(candidate, contents);
  if (!marks.ok) return marks;
  const checkSavedData = candidate.generation && prior && prior.id !== candidate.id &&
    !localOnly && !readSource && !repairActive && !initial && !includeSaveProbeFiles && !unavailable.size;
  let managed;
  if (isolated) {
    onProgress("候補Buildで配布データを検証中", 0, 1);
    managed = await validateIsolatedCandidate(candidate, scope, contents, {
      signal, includeSaveProbeFiles:includeSaveProbeFiles || checkSavedData,
    });
    if (managed.ok) onProgress("候補Buildで配布データを検証中", 1, 1);
  } else {
    if (repairMetadata) {
      for (const [path, bytes] of repairMetadata) contents.set(path, bytes);
    } else if (candidate.generation) projectBuildMetadata(candidate.generation, contents);
    const validated = await validateStaticSources(rustCore(), contents, unavailable, new Set(unavailable.keys()), signal);
    signal?.throwIfAborted();
    if (!validated.ok) return {...validated, logContext:{...validated.logContext,
      stage:"validate_candidate_sources", validation_build_id:candidate.id, manifest_sha256:candidate.manifestHash}};
    managed = await prepareManagedAssets(cache, candidate, scope, contents, onProgress, sourceOptions, unavailable, {
      includeSaveProbeFiles:includeSaveProbeFiles || checkSavedData || !candidate.generation,
      validateInSaveProbe:includeSaveProbeFiles && Boolean(candidate.generation),
    });
  }
  contents.clear();
  signal?.throwIfAborted();
  if (!managed.ok) return {...managed, logContext:{stage:"validate_candidate_sources",
    ...(!isolated && {validation_build_id:candidate.id}), manifest_sha256:candidate.manifestHash, ...managed.logContext}};
  if (checkSavedData) {
    onProgress("保存データとの互換性を確認中", 0, 1);
    const compatible = await probeSaveReader(scope, prior, candidate, {cacheName, managed:managed.value}, true, signal);
    signal?.throwIfAborted();
    if (!compatible.ok) return compatible;
    onProgress("保存データとの互換性を確認中", 1, 1);
  }
  if (readSource || repairActive) return ok({cacheName, managed:managed.value});
  if (initial) return ok({cacheName, managed:managed.value, unavailable});
  if (localOnly) return ok({cacheName, managed:managed.value, unavailable});
  if (candidate.generation && prior && !unavailable.size) {
    await rememberPreparedBuild(candidate, prior);
    return ok({cacheName, managed:managed.value, unavailable});
  }
  const published = await checkPublishedClientBuild(candidate, signal);
  signal?.throwIfAborted();
  if (!published.ok) return published;
  if (published.value.changed)
    return {...fail("取得中に公開Buildが変わりました。"), nextCandidate:published.value};
  return ok({cacheName, managed:managed.value, unavailable});
}
