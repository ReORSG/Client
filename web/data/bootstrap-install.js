import init, * as wasm from "../pkg/reorsg_client.js";
import {setRustCore} from "../shared/rust-core.js";
import {assetPolicy, boundary, fail, ok} from "../shared/io.js";
import {readFixedClientBuild} from "../distribution/build/runtime/client-build-manifests.js";
import {stageClientBuild} from "../distribution/build/update/client-build-candidate.js";
import {clearInitialDictionaryCache} from "../game-data/dictionary/release/dictionary-release.js";
import {stageInitialBuildDictionary} from "../game-data/dictionary/release/initial-build-dictionary.js";
import {checkedDictionaryReplacement} from "../game-data/dictionary/generation/dictionary-activation.js";
import {syncDictionaryPointer} from "../game-data/dictionary/generation/dictionary-pointer.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";
import {requestBuildWorker} from "../distribution/distribution-worker.js";
import {verifyBuildDictionaryCompatibility} from "../game-data/dictionary/runtime/build-dictionary-compatibility.js";
import {reportError} from "../shared/error-log.js";
import {displayInitialProgressScene} from "../scene/startup/initial-progress-scene.js";
import {fetchDictionaryPolicy, saveOperatorPolicy} from "../game-data/dictionary/release/dictionary-update-policy.js";

export {repairInstalledBuild, prepareReplacementBuild} from "./client-build/bootstrap-build-recovery.js";

async function rememberInitialValidationFailure(id, hash, dictionaryHash, result) {
  const incompatible = ["dictionary_managed_path_conflict", "dictionary_scene_path_unavailable", "invalid_scene"];
  if (result.kind !== "invalid_published_data" && !incompatible.includes(result.diagnostic)) return result;
  const failure = {ok:false, error:result.error, kind:result.kind, code:result.code,
    path:result.path, dataType:result.dataType, diagnostic:result.diagnostic, logContext:result.logContext};
  await reorsgClientBuildState(current => {
    const stage = current.initialStage;
    if (!current.active && stage?.phase === "staged" && stage.id === id && stage.manifestHash === hash &&
        stage.dictionary?.hash === dictionaryHash)
      return {...current, initialStage:{...stage, validationFailure:{dictionaryHash, failure}}};
  });
  return result;
}

export async function installFirstBuild({id, hash, onProgress, progressCanvas, signal, onCommitStart, allowPartial = false,
  refreshDictionary = false}) {
  await init();
  setRustCore(wasm);
  return withLocks(["reorsg-bootstrap-install"], async () => {
    signal?.throwIfAborted();
    const state = await reorsgClientBuildState();
    if (state.active || state.pending || state.preparing || state.dictionaryJournal)
      return fail("別の画面で配布データが変更されました。起動用データを再確認してください。");
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope) return fail("初回取得の配信範囲を確認できません。");
    const published = await readFixedClientBuild({id, manifestHash:hash}, signal, scope);
    signal?.throwIfAborted();
    if (!published.ok) return published;
    const operator = await boundary(async () => {
      const result = await fetchDictionaryPolicy(signal);
      if (result.ok) await saveOperatorPolicy(result.value.text);
      return result;
    });
    signal?.throwIfAborted();
    if (!operator.ok || !operator.value.ok) reportError("UPDATE_OPERATOR_POLICY_UNAVAILABLE", {
      component:"bootstrap", operation:"read_operator_policy", exception:operator.exception ?? operator.value?.exception,
      detail:{path:"config.cfg", diagnostic:operator.value?.diagnostic},
    });
    const staged = await stageInitialBuildDictionary({
      id, hash, scope, initialStage:state.initialStage, onProgress, signal,
      supportedSchemas:published.value.generation.supported_dictionary_schema_versions,
      refreshDictionary,
    });
    if (!staged.ok) return staged;
    signal?.throwIfAborted();
    return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      await requireSettledAssetOperations();
      signal?.throwIfAborted();
      const dictionary = staged.value;
      const {record} = await checkedDictionaryReplacement(dictionary.generation, {
        commitSha:dictionary.sourceCommit, releaseTag:null, release:dictionary,
      }, null);
      let closePreview;
      let progressScenePath = "./assets/scene/scene_index.json";
      const onError = (detail, code, exception) => reportError(code ?? "INITIAL_PROGRESS_SCENE_UNAVAILABLE", {
        component:"bootstrap", operation:"display_initial_progress", exception,
        detail:{stage:"display_initial_progress", path:progressScenePath,
          ...(typeof detail === "object" ? detail : {})},
      });
      try {
        const built = await stageClientBuild(published.value, scope, (task, complete, total, bytes) => {
          onProgress?.(task, complete, total, bytes);
          closePreview?.updateProgress?.(complete, total, task);
        }, {
          allowUnavailableFeatures:true, initial:true, signal,
          async onInitialScene(definition) {
            if (!progressCanvas) return;
            closePreview?.();
            closePreview = undefined;
            progressScenePath = "./" + definition.path;
            const attempt = await boundary(() => displayInitialProgressScene(wasm, {
              ...definition, canvas:progressCanvas, version:hash, dictionary:record, onError, signal,
            }));
            signal?.throwIfAborted();
            const preview = attempt.ok ? attempt.value : attempt;
            if (preview.ok) closePreview = preview.value;
            else onError({path:preview.path ?? preview.exception?.assetPath ?? progressScenePath,
              diagnostic:preview.diagnostic ?? "initial_progress_scene_unavailable"}, preview.code, preview.exception);
          },
        });
        signal?.throwIfAborted();
        if (!built.ok) return rememberInitialValidationFailure(id, hash, dictionary.hash, built);
        const compatible = await verifyBuildDictionaryCompatibility({
          ...published.value, cacheName:built.value.cacheName,
        }, scope, record, {unavailableScenes:new Set(built.value.unavailable.keys())});
        signal?.throwIfAborted();
        if (!compatible.ok) return rememberInitialValidationFailure(id, hash, dictionary.hash, compatible);
        const complete = built.value.unavailable.size === 0;
        if (!complete && !allowPartial) {
          const [path, failure] = built.value.unavailable.entries().next().value;
          return ok({requiresPartialConfirmation:true, unavailableCount:built.value.unavailable.size,
            firstUnavailable:{path, kind:failure.kind}});
        }
        // Service Worker adoption and the dictionary pointer must finish together.
        onCommitStart?.();
        const candidate = {
          id, manifestHash:hash, cacheName:built.value.cacheName, dictionary:record,
          gameAssetsHash:built.value.managed.revision, active_revision:1,
        };
        const request = await requestBuildWorker("client-build-adopt-fixed", {candidate});
        if (!request?.ok) {
          const {active} = await reorsgClientBuildState();
          if (assetPolicy("adoptedInitialBuildMatches", active, candidate).value !== true)
            return {...fail("初回取得した配布データを確定できませんでした。"),
              path:request?.path, logContext:request?.logContext,
              diagnostic:request?.logContext?.diagnostic ?? request?.reason ?? "worker_no_response"};
        }
        await syncDictionaryPointer(record);
        const cleared = await boundary(() => clearInitialDictionaryCache(dictionary.hash));
        if (!cleared.ok) reportError("INITIAL_DICTIONARY_CACHE_CLEANUP_FAILED", {
          component:"bootstrap", operation:"clear_initial_dictionary_cache", exception:cleared.exception,
        });
        return ok({complete});
      } finally {
        const closed = await boundary(() => closePreview?.());
        if (!closed.ok) onError(null, "INITIAL_PROGRESS_SCENE_CLOSE_FAILED", closed.exception);
      }
    });
  });
}
