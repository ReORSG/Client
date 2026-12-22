import {fail, ok, readOpfsFileIfPresent} from "../../shared/io.js";
import {offlineTransaction} from "../storage/offline-store.js";
import {cacheFile, staticInventory} from "../distribution/distribution-files.js";
import {staticPrefix} from "../distribution/distribution-cache-names.js";
import {runIsolatedSaveProbe} from "./isolated-save-probe.js";

const saveProbeMessages = {
  save_probe_active_cache_missing:"使用中のBuildの検証済み復旧データがなく、保存データの互換性を確認できません。",
  save_probe_database_version_mismatch:"使用中のBuildと候補Buildで保存データベースの形式が一致しません。",
  save_probe_quest_placement_invalid:"候補Buildで保存したクエスト編成の形式を確認できませんでした。",
  save_probe_timeout:"候補Buildでの保存データ検証が制限時間内に完了しませんでした。",
};

function saveProbeFailure(diagnostic, path = "static_manifest.json") {
  const message = saveProbeMessages[diagnostic] ?? "候補Buildで既存の保存データを安全に読み込めることを確認できませんでした。";
  return {...fail(message), kind:"deferred", diagnostic:"save_compatibility_unverified",
    path, logContext:{stage:"verify_save_compatibility", candidate_diagnostic:diagnostic, validation_build_identity:"not_executed"}};
}

export async function probeSaveReader(scope, active, candidate, staged, releaseFiles, signal) {
  try {
    const result = await inspectSavedData(scope, active, candidate, staged, releaseFiles, signal);
    return result;
  } catch (exception) {
    signal?.throwIfAborted();
    if (exception?.name === "QuotaExceededError") throw exception;
    const diagnostic = exception?.diagnostic ?? exception?.reason ?? "save_probe_read_failed";
    const failure = saveProbeFailure(diagnostic, exception?.path);
    return {...failure, exception, logContext:{...exception?.logContext, ...failure.logContext,
      validation_build_identity:"not_executed"}};
  }
}

async function inspectSavedData(scope, active, candidate, staged, releaseFiles, signal) {
  const cacheName = active.cacheName ?? staticPrefix + active.manifestHash;
  if (!await caches.has(cacheName))
    return saveProbeFailure("save_probe_active_cache_missing");
  const cache = await caches.open(cacheName);
  const previous = await staticInventory(cache, active.manifestHash, scope, {recorded:true, transport:true});
  const stagedCache = await caches.open(staged.cacheName);
  const inventory = await staticInventory(stagedCache, candidate.manifestHash, scope, {transport:true});
  const storageEntry = files => files.get("data/storage/offline-store.js");
  const currentStore = await cacheFile(cache, storageEntry(previous.files), scope);
  const candidateStore = await cacheFile(stagedCache, storageEntry(inventory.files), scope);
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const existing = decoder.decode(currentStore);
  const declared = /^const OFFLINE_DATABASE_VERSION = ([1-9][0-9]*);\r?$/m;
  const currentVersion = declared.exec(existing)?.[1];
  if (!currentVersion || declared.exec(decoder.decode(candidateStore))?.[1] !== currentVersion)
    return saveProbeFailure("save_probe_database_version_mismatch", "data/storage/offline-store.js");
  const saved = await offlineTransaction((state, control) => ({answer:{state, control}}), false, {existingOnly:true});
  const names = {
    party:"quest_party.json",
    characterDisplay:"character_display_selections.json",
    enemyDisplay:"enemy_display_selections.json",
  };
  await Promise.all(Object.entries(names).map(async ([key, filename]) => {
    const file = await readOpfsFileIfPresent(["settings", filename]);
    saved[key] = file ? await file.text() : null;
  }));
  const wasmSource = await cacheFile(stagedCache, inventory.files.get("pkg/reorsg_client_bg.wasm"), scope);
  const wasm = wasmSource instanceof Blob ? await wasmSource.arrayBuffer() : wasmSource;
  const moduleBytes = await cacheFile(stagedCache, inventory.files.get("pkg/reorsg_client.js"), scope);
  const runnerEntry = inventory.files.get("data/client-build/client-build-save-probe.js");
  const runner = await cacheFile(stagedCache, runnerEntry, scope);
  const url = new URL(`__build_probe/${candidate.manifestHash}/frame.html`, scope).href;
  const input = {
    runner:decoder.decode(runner), moduleBytes, wasm, saved, manifest:staged.managed.manifest, files:staged.managed.files, buildId:candidate.id,
  };
  if (releaseFiles) delete staged.managed.files;
  const result = await runIsolatedSaveProbe(url, input, {signal});
  if (result?.ok && result.validationBuildId === candidate.id) return ok(null);
  const diagnostic = typeof result?.diagnostic === "string" && /^save_probe_[a-z_]+$/.test(result.diagnostic)
    ? result.diagnostic : "save_probe_result_unavailable";
  const paths = {
    save_probe_quest_placement_invalid:"settings/quest_party.json",
    save_probe_character_display_invalid:"settings/character_display_selections.json",
    save_probe_enemy_display_invalid:"settings/enemy_display_selections.json",
  };
  const failure = saveProbeFailure(result?.ok ? "save_probe_validator_identity_mismatch" : diagnostic, paths[diagnostic]);
  return {...failure, logContext:{...failure.logContext,
    ...(["save_probe_module_failed", "save_probe_wasm_initialize_failed", "save_probe_validator_identity_missing",
      "save_probe_validator_identity_mismatch"].includes(diagnostic) && {stage:"initialize_candidate_wasm"}),
    ...(Number.isSafeInteger(result?.validationBuildId)
      ? {validation_build_id:result.validationBuildId, validation_build_identity:"executed"}
      : {validation_build_identity:diagnostic === "save_probe_validator_identity_missing" ? "missing" : "not_executed"})}};
}
