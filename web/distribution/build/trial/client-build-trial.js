import {setRustCore} from "../../../shared/rust-core.js";
import {confirmStartupBuild, rollbackStartupBuild} from "../runtime/client-build-startup.js";
import {requestBuildWorker} from "../../distribution-worker.js";
import {cacheFile, indexedScenePaths, readVerifiedScene, staticInventory, verifiedBytes} from "../../cache/distribution-files.js";
import {offlineTransaction} from "../../../storage/offline-store.js";
import {openBuildFile} from "../runtime/client-build-storage.js";
import {CHARACTER_FALLBACK, GAME_ASSETS_MANIFEST_PATH} from "../../../game-data/catalog/asset-source.js";
import {decodeFile, parseGameAssetsManifest} from "../../../game-data/catalog/game-assets-files.js";
import {openTrialAssets} from "./trial-asset-channel.js";
import {loadTrialModules} from "./trial-module-graph.js";
import {runIsolatedTitleTrial} from "../../../data/isolated-title-trial.js";

function requireSuccess(result) {
  if (!result.ok) throw Object.assign(new Error(result.error, {cause:result.exception}),
    {diagnostic:result.diagnostic, path:result.path});
  return result.value;
}

async function verifyFallback(wasm, trial, files, cache, scope) {
  const path = CHARACTER_FALLBACK.slice(2);
  let entry = files.get(path);
  if (!entry) {
    const bytes = await cacheFile(cache, files.get(GAME_ASSETS_MANIFEST_PATH), scope);
    const inventory = requireSuccess(parseGameAssetsManifest(wasm, bytes));
    entry = inventory.files.find(file => file.path === CHARACTER_FALLBACK && file.kind === "fallback_asset");
  }
  if (!entry) throw Object.assign(new Error("試験起動に必要な代替画像が配布目録にありません。"), {
    path, diagnostic:"missing_trial_fallback",
  });
  const file = await openBuildFile(trial.active.id, path);
  const bytes = requireSuccess(await verifiedBytes(file, entry, "game_assets"));
  requireSuccess(await decodeFile(wasm, {...entry, path:CHARACTER_FALLBACK, kind:"fallback_asset"}, bytes, {}));
}

async function inspectTrial(trial, progress) {
  progress("candidate_host_wasm");
  const wasm = await import("../../../pkg/reorsg_client.js");
  await wasm.default();
  setRustCore(wasm);
  const deletion = await offlineTransaction((_state, control) => ({answer:control}), false, {existingOnly:true});
  if (deletion.pending) throw new Error("保存データの削除を完了してから更新してください。");

  const {cacheName, manifestHash} = trial.active;
  progress("candidate_title_manifest");
  if (!await caches.has(cacheName)) throw new Error("試験起動用の配布データがありません。");
  const cache = await caches.open(cacheName);
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  if (!scope) throw new Error("試験起動の配信範囲を確認できません。");
  const {files} = await staticInventory(cache, manifestHash, scope);
  await verifyFallback(wasm, trial, files, cache, scope);
  const indexPath = "assets/scene/scene_index.json";
  const indexText = new TextDecoder("utf-8", {fatal:true}).decode(await cacheFile(cache, files.get(indexPath), scope));
  const title = requireSuccess(await readVerifiedScene(cache, files, scope, indexedScenePaths(indexText, files).get("title")));
  const index = JSON.parse(indexText);
  progress("candidate_module_graph");
  const input = {manifestHash, generation:trial.active.dictionary.generation_id, index, title,
    modules:await loadTrialModules(cache, files, scope), reportProgress:true};
  progress("candidate_wasm_bytes");
  input.wasm = await cacheFile(cache, files.get("pkg/reorsg_client_bg.wasm"), scope);
  progress("candidate_dictionary");
  const channel = await openTrialAssets(trial.active.dictionary);
  try {
    const url = new URL(`__build_probe/${manifestHash}/title.html`, scope).href;
    progress("candidate_title_frame");
    const result = await runIsolatedTitleTrial(url, input, channel.port, progress);
    if (!result?.ok) throw Object.assign(new Error("候補Buildのタイトルを描画できませんでした。"), {
      diagnostic:result?.diagnostic ?? "candidate_title_render_failed",
      path:result?.path,
    });
  } finally {
    channel.close();
  }
}

export async function runClientBuildTrial(trialId) {
  try {
    const trial = await requestBuildWorker("client-build-status");
    if (!trial?.ok || !trial.pending || trial.trialId !== trialId || !trial.active?.id)
      throw new Error("試験起動の対象を確認できません。");
    const progress = stage => {
      try { navigator.serviceWorker?.controller?.postMessage({type:"client-build-trial-progress", trialId, buildId:trial.active.id, stage}); }
      catch { /* Diagnostic messages never extend the trial deadline. */ }
    };
    await inspectTrial(trial, progress);
    progress("candidate_title_confirm");
    requireSuccess(await confirmStartupBuild(trial));
    location.replace(new URL("./", location.href).href);
  } catch (exception) {
    if (!await rollbackStartupBuild({exception, diagnostic:exception.diagnostic, path:exception.path}).catch(() => false))
      location.replace(new URL("./", location.href).href);
  }
}
