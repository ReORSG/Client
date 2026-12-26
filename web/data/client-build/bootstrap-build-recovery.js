import init, * as wasm from "../../pkg/reorsg_client.js";
import {setRustCore} from "../../shared/rust-core.js";
import {fail, ok} from "../../shared/io.js";
import {readFixedClientBuild, readPreparedClientBuild, readRepairClientBuild} from "../../distribution/build/runtime/client-build-manifests.js";
import {stageClientBuild} from "../../distribution/build/update/client-build-candidate.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../../storage/offline-store.js";
import {requireSettledAssetOperations} from "../../storage/asset-operation-guard.js";
import {applyClientBuild} from "../../distribution/build/update/client-build-apply.js";
import {withActiveValidationProgress} from "../../scene/startup/initial-progress-scene.js";
import {reportError} from "../../shared/error-log.js";

function withBuildProgress(build, scope, canvas, signal, onProgress, run) {
  return withActiveValidationProgress({wasm, build, scope, canvas, signal, onProgress,
    onError:(detail, code, exception) => reportError(code ?? "UPDATE_PROGRESS_SCENE_UNAVAILABLE", {
      component:"bootstrap", operation:"display_update_progress", detail, exception,
    }),
  }, run);
}

export async function applyStoredUpdate({id, hash, previousId, previousHash, activeRevision, onProgress, progressCanvas}) {
  await init();
  setRustCore(wasm);
  const {active} = await reorsgClientBuildState();
  if (active?.id !== previousId || active.manifestHash !== previousHash ||
      active.active_revision !== activeRevision)
    return fail("使用中のBuildが変更されました。");
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  if (!scope) return fail("取得済み更新の配信範囲を確認できません。");
  const prepared = await readPreparedClientBuild(active, scope);
  if (!prepared.ok) return prepared;
  if (prepared.value?.id !== id || prepared.value.manifestHash !== hash)
    return fail("取得済み更新が変更されました。もう一度確認してください。");
  return withBuildProgress(active, scope, progressCanvas, undefined, onProgress, progress =>
    applyClientBuild({candidate:prepared.value, active, scope, localOnly:true, canApply:() => true, onProgress:progress}));
}

export async function repairInstalledBuild({id, hash, activeRevision, onProgress, signal, progressCanvas}) {
  signal?.throwIfAborted();
  await init();
  signal?.throwIfAborted();
  setRustCore(wasm);
  return withLocks(["reorsg-bootstrap-install", "reorsg-client-build-check", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    signal?.throwIfAborted();
    const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
    if (active?.id !== id || active.manifestHash !== hash ||
        (activeRevision !== undefined && active.active_revision !== activeRevision) ||
        pending || preparing || dictionaryJournal)
      return fail("修復対象のBuildが変更されたか、ほかの更新処理が実行中です。");
    await requireSettledAssetOperations();
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope) return fail("修復するBuildの配信範囲を確認できません。");
    const fixed = await readRepairClientBuild(active, scope, signal);
    if (!fixed.ok) return fixed;
    return withBuildProgress(active, scope, progressCanvas, signal, onProgress, progress =>
      stageClientBuild(fixed.value, scope, progress, {repairActive:true, expectedActive:active, signal}));
  });
}

export async function prepareReplacementBuild({id, hash, previousId, previousHash, activeRevision, onProgress, signal, progressCanvas}) {
  signal?.throwIfAborted();
  await init();
  signal?.throwIfAborted();
  setRustCore(wasm);
  const expected = active => active?.id === previousId && active.manifestHash === previousHash &&
    (activeRevision === undefined || active.active_revision === activeRevision);
  const checked = await withLocks(
    ["reorsg-bootstrap-install", "reorsg-client-build-check", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
      signal?.throwIfAborted();
      const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
      if (!expected(active) || active.id === id || pending || preparing || dictionaryJournal)
        return fail("使用中のBuildが変更されたか、ほかの更新処理が実行中です。");
      await requireSettledAssetOperations();
      const published = await readFixedClientBuild({id, manifestHash:hash}, signal);
      if (!published.ok) return published;
      const scope = (await navigator.serviceWorker.getRegistration())?.scope;
      if (!scope) return fail("更新候補の配信範囲を確認できません。");
      const staged = await withBuildProgress(active, scope, progressCanvas, signal, onProgress, progress =>
        stageClientBuild(published.value, scope, progress, {signal}));
      return staged.ok ? ok({candidate:published.value, staged:staged.value, active, scope}) : staged;
    },
  );
  signal?.throwIfAborted();
  if (!checked.ok) return checked;
  return ok({
    id, hash, previousId, previousHash,
    async apply() {
      if (signal?.aborted) return fail("更新候補の準備が中止されました。");
      const state = await reorsgClientBuildState();
      if (!expected(state.active) || state.active.active_revision !== checked.value.active.active_revision ||
          state.pending || state.preparing || state.dictionaryJournal)
        return fail("使用中の配布データが変更されました。候補Buildを再確認してください。");
      return withBuildProgress(checked.value.active, checked.value.scope, progressCanvas, signal, onProgress, progress =>
        applyClientBuild({...checked.value, localOnly:true, onProgress:progress, canApply:() => !signal?.aborted}));
    },
  });
}
