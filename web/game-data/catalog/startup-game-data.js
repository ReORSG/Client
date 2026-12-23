import {assetPolicy, boundary, fail, ok} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {confirmPlistSpriteFiles} from "../../graphics/atlas/plist-sprite.js";
import {confirmAnimationFiles} from "../../graphics/animation/animation-assets.js";
import {confirmCriticalSceneBindings} from "../../scene/startup/critical-assets.js";
import {projectScene} from "../../scene/runtime/scene-schema.js";
import {isActiveBuildWritable} from "../../distribution/build/runtime/client-build-storage.js";
import {CHARACTER_FALLBACK} from "./asset-source.js";

function initialSceneReferenceFailure(failure, scene, reference) {
  const exception = failure.exception;
  return {...failure, exception, scene, reference, path:failure.path ?? exception?.assetPath ?? reference,
    logContext:{...exception?.logContext, ...failure.logContext, scene, scene_reference:reference}};
}

function trackInitialResources(assets, signal) {
  signal.throwIfAborted();
  const resources = assets.trackAdmissionAssets(signal);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    resources.close();
  };
  signal.addEventListener("abort", close, {once:true});
  return {...resources, close};
}

export async function checkInitialSceneResourceFiles(sceneIndex, files, readScene, assets, signal, onProgress,
  registerSceneCheck) {
  const names = assetPolicy("initialSceneNames", JSON.stringify(sceneIndex), files.map(entry => entry.path));
  if (!names.ok) return {...names, path:"./assets/scene/scene_index.json"};
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const verifiedFiles = new Set();
  const verifiedAtlases = new Set();
  const verifiedAnimations = new Set();
  const documents = new Map();
  let hasOverlays = false;
  let completed = 0;
  onProgress?.(completed, names.value.length);
  for (const scene of names.value) {
    signal?.throwIfAborted();
    const scenePath = sceneIndex.scenes.find(entry => entry.scene_name === scene).path;
    const check = await boundary(async () => {
      const loaded = await readScene(scene, signal);
      if (!loaded.ok) return {...loaded, exception:loaded.exception, scene, path:loaded.path ?? scenePath};
      const text = decoder.decode(loaded.value);
      const references = await projectScene(rustCore(), text, scene,
        reference => assets.resolveSceneReference(reference, signal), "resources");
      if (!references.ok) return {...references, scene, path:scenePath};
      documents.set(scene, text);
      hasOverlays ||= Boolean(references.value.overlays?.length);
      if (references.value.unresolved_se !== null)
        return {...fail("効果音の登録を解決できません。"), scene, path:scenePath, reference:references.value.unresolved_se};
      for (const reference of references.value.files) {
        signal?.throwIfAborted();
        const resolved = await boundary(async () => {
          const [requested, key, extension] = rustCore().scene_asset_reference(reference);
          const canonical = await assets.canonicalAssetPath(requested, extension, false, key);
          if (!canonical) throw new Error("素材辞書に参照先がありません。");
          if (verifiedFiles.has(canonical)) return;
          await assets.file(reference, {signal});
          verifiedFiles.add(canonical);
        });
        signal?.throwIfAborted();
        if (!resolved.ok) return initialSceneReferenceFailure(resolved, scene, reference);
      }
      for (const source of references.value.atlases) {
        signal?.throwIfAborted();
        const key = JSON.stringify(source);
        if (verifiedAtlases.has(key)) continue;
        const checked = await boundary(() => confirmPlistSpriteFiles(source, assets, signal));
        signal?.throwIfAborted();
        if (!checked.ok) return initialSceneReferenceFailure(checked, scene, source.plist);
        verifiedAtlases.add(key);
      }
      for (const source of references.value.animations) {
        signal?.throwIfAborted();
        const key = JSON.stringify([
          source.file, source.key, source.armatureName, source.fingerprint, source.structureSha256, source.embedded_textures,
        ]);
        if (verifiedAnimations.has(key)) continue;
        const checked = await boundary(() => confirmAnimationFiles(source, assets, signal));
        signal?.throwIfAborted();
        if (!checked.ok) return initialSceneReferenceFailure(checked, scene, source.file);
        verifiedAnimations.add(key);
      }
      return ok(null);
    });
    signal?.throwIfAborted();
    if (!check.ok) return {...check, exception:check.exception, scene, path:check.exception?.assetPath ?? scenePath};
    if (!check.value.ok) return check.value;
    registerSceneCheck?.(async () => {
      signal?.throwIfAborted();
      const loaded = await readScene(scene, signal);
      return loaded.ok ? ok(null) : {...loaded, exception:loaded.exception, scene, path:loaded.path ?? scenePath};
    });
    onProgress?.(++completed, names.value.length);
  }
  if (hasOverlays) {
    const graph = assetPolicy("initialSceneOverlayGraph", Object.fromEntries(documents));
    if (!graph.ok) return graph;
    if (graph.value) return {...fail(graph.value.error), code:"SCENE_DATA_INVALID", overlayPath:graph.value.path,
      scene:graph.value.path[0], path:sceneIndex.scenes.find(entry => entry.scene_name === graph.value.path[0])?.path};
  }
  return ok(null);
}

function incompleteInitialDistribution(publication, failures = []) {
  const cause = failures.find(failure => failure.reason === "writer_stop_unconfirmed") ??
    failures.find(failure => failure.kind === "storage_full") ?? failures[0];
  const message = "初回準備に必要な配布ファイルの保存が完了していません。";
  return {...(cause ?? fail(message)), exception:cause?.exception, setup:true, publication, failures,
    ...(cause?.kind === "storage_full" ? {diagnostic:"insufficient_storage"} : {}),
    startupCode:"INITIAL_GAME_DATA_INCOMPLETE", startupMessage:message};
}

export async function prepareStartupGameData({
  gameAssets, files, readScene, sceneIndex, activeBuild, wasm, recoveryAssets, hasSource, networkOnly,
  pendingDeletion, firstConnection, signal, startupDownloadCancel, onProgress,
  onVerifiedInitial, distributionPublication, distributionFailures, verifyDistributionPublication,
}) {
  let initiallyPrepared = null;
  let initialResources = null;
  if (!pendingDeletion) {
    const attempt = await boundary(() => gameAssets.prepareCharacterFallback(
      files.find(entry => entry.path === CHARACTER_FALLBACK.slice(2)),
      {redownload: networkOnly, signal, onInitial() { startupDownloadCancel.hidden = false; }},
    ));
    const fallback = attempt.ok ? attempt.value : attempt;
    signal.throwIfAborted();
    if (!fallback.ok) return Object.assign(fallback, {
      path:fallback.path ?? CHARACTER_FALLBACK,
      startupCode:"CHARACTER_FALLBACK_LOAD_FAILED",
      startupMessage:"キャラクター表示に必要な代替画像を読み込めませんでした。",
    });
    const firstGameData = hasSource && (firstConnection || networkOnly);
    if (firstGameData) startupDownloadCancel.hidden = false;
    initiallyPrepared = firstGameData
      ? await gameAssets.prepare({redownload:networkOnly, signal, onProgress})
      : null;
    signal.throwIfAborted();
    startupDownloadCancel.hidden = true;
    const publication = initiallyPrepared?.publication;
    if (firstConnection) {
      if (initiallyPrepared?.ok === false) return {...initiallyPrepared, setup:true};
      if (distributionPublication && distributionPublication.stored !== distributionPublication.total)
        return incompleteInitialDistribution(distributionPublication, distributionFailures);
      if (publication && publication.stored !== publication.total)
        return incompleteInitialDistribution(publication, initiallyPrepared.failures);
      const dictionary = await recoveryAssets.assetImportDictionaryGeneration();
      initialResources = trackInitialResources(recoveryAssets, signal);
      let startupProgress = onProgress;
      initialResources.registerAssetCheck(async () => {
        if (dictionary === null || dictionary !== await recoveryAssets.assetImportDictionaryGeneration() ||
            !await isActiveBuildWritable(activeBuild))
          return fail("初回確認中に配布データまたは素材辞書が変更されました。");
        if (verifyDistributionPublication) {
          const progress = startupProgress;
          startupProgress = undefined;
          const verified = await verifyDistributionPublication(signal, progress);
          if (!verified.ok) return verified;
        }
        // Every mode requires the same starter characters, formation and leader rank.
        const starters = await gameAssets.prepareInitialOwnership("standard", {storageLocked:true});
        return starters.ok ? ok(null) : starters;
      });
      const attempt = await boundary(() => checkInitialSceneResourceFiles(sceneIndex, files, readScene, recoveryAssets, signal,
        (complete, total) => onProgress?.("初回起動に必要な素材を確認しています…", complete, total),
        initialResources.registerAssetCheck));
      const resources = attempt.ok ? attempt.value : attempt;
      if (!resources.ok) {
        initialResources.close();
        return initialResourceFailure(resources);
      }
    }
    let checked;
    try {
      if (initiallyPrepared?.ok && (!publication || publication.stored === publication.total))
        await onVerifiedInitial?.();
      checked = await checkSavedTitle(readScene, wasm, recoveryAssets, signal);
    } catch (error) {
      initialResources?.close();
      throw error;
    }
    if (!checked.ok) {
      initialResources?.close();
      const initialTitlePending = initiallyPrepared?.ok !== false &&
        (!publication || publication.stored === publication.total);
      return {...checked, exception:checked.exception, setup:firstConnection, initialTitlePending, publication};
    }
  }
  return {...ok(initiallyPrepared), initialResources};
}

export function initialResourceFailure(failure) {
  return {...failure, exception:failure.exception, setup:true, startupCode:"INITIAL_SCENE_RESOURCE_UNAVAILABLE",
    startupMessage:"初回起動に必要な素材を確認できませんでした。"};
}

export async function checkSavedTitle(readScene, wasm, assets, signal) {
  signal?.throwIfAborted();
  const title = await readScene("title", signal);
  signal?.throwIfAborted();
  if (!title.ok) {
    const startupCode = title.kind === "invalid_published_data" ? "PUBLISHED_SCENE_INVALID"
      : title.kind === "missing" ? "SCENE_DATA_MISSING" : "SCENE_DATA_READ_FAILED";
    return {...title, exception:title.exception, startupCode, startupMessage:"タイトルの画面データを確認できませんでした。"};
  }
  const projection = await boundary(() => projectScene(wasm, new TextDecoder("utf-8", {fatal:true}).decode(title.value), "title",
    reference => assets.resolveSceneReference(reference, signal), "critical"));
  signal?.throwIfAborted();
  if (!projection.ok) return {...projection, exception:projection.exception,
    startupCode:projection.code ?? "SCENE_DATA_INVALID", path:projection.exception?.assetPath ?? title.path,
    startupMessage:"タイトルの素材参照を解決できませんでした。"};
  const schema = projection.value;
  if (!schema.ok) return {...schema, startupCode:"SCENE_DATA_INVALID", path:title.path,
    startupMessage:"タイトルの画面データに問題があります。"};
  const bindings = schema.value;
  const checked = bindings.ok ? await confirmCriticalSceneBindings(bindings.value, assets, signal) : bindings;
  return checked.ok ? checked : {...checked, exception:checked.exception, startupCode:checked.code,
    startupMessage:"タイトルに必要な素材を確認できませんでした。起動エラーの詳細を確認してください。"};
}
