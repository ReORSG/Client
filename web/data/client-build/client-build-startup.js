import "../../build-state.js";
import {distributionBaseUrl} from "../../shared/distribution-url.js";
import {requestBuildWorker} from "../distribution/distribution-worker.js";
import {fail, ok} from "../../shared/io.js";
import {ACTIVE_DICTIONARY_PATH, syncDictionaryPointer} from "../dictionary/dictionary-pointer.js";
import {verifyAssetWriterStopped} from "../storage/asset-writer-state.js";
import {reportError, setErrorLogClientIdentity} from "../../shared/error-log.js";
import {verifyBuildDictionary} from "./client-build-dictionary-journal.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";

export async function resolveStartupBuild(pageId) {
  if (!navigator.serviceWorker?.controller || typeof indexedDB === "undefined")
    return {...fail("保存済みのClient Buildを確認できません。"),
      startupCode:"CLIENT_BUILD_CONTROL_UNAVAILABLE",
      startupMessage:"保存済みのClient Buildを確認できません。ページを開き直してください。"};
  const state = await reorsgClientBuildState();
  const trialId = new URL(location.href).searchParams.get("client_trial");
  const trial = trialId && state.pending?.id === trialId ? state.pending : null;
  if (trialId && !trial) {
    location.replace(new URL("./", distributionBaseUrl()).href);
    return fail("Clientの試行起動を終了しました。");
  }
  const expected = trial?.candidate ?? state.active;
  if (!expected) {
    location.replace(new URL("./", distributionBaseUrl()).href);
    return {...fail("初回準備画面でClient Buildを取得してください。"),
      startupCode:"CLIENT_BUILD_ACTIVE_MISSING"};
  }
  const resolved = await requestBuildWorker("client-build-status");
  const running = resolved?.active;
  if (!resolved?.ok || !running || running.id !== pageId || running.id !== expected.id ||
      running.manifestHash !== expected.manifestHash || running.cacheName !== expected.cacheName ||
      running.active_revision !== expected.active_revision ||
      running.dictionary?.dictionary_version !== expected.dictionary?.dictionary_version ||
      running.dictionary?.generation_id !== expected.dictionary?.generation_id ||
      running.dictionary?.manifest_sha256 !== expected.dictionary?.manifest_sha256 ||
      Boolean(trial) !== resolved.pending ||
      (trial && (trial.id !== resolved.trialId || trial.previousRevision !== resolved.baseRevision)))
    return {...fail("起動中のページと保存済みClient Buildが一致しません。ページを再読み込みしてください。"),
      startupCode:"CLIENT_BUILD_MISMATCH"};
  return ok({...resolved, interrupted:state.interrupted});
}

export function recordActiveClientVersion(buildId, clientVersion, interrupted) {
  setErrorLogClientIdentity({buildId, clientVersion});
  if (interrupted) {
    void logInterruptedBuild(interrupted).catch(exception =>
      reportError("CLIENT_BUILD_RECOVERY_LOG_FAILED", {component:"distribution", exception}));
  }
}

export async function syncActiveBuildDictionary(build) {
  if (!build) return;
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped(ACTIVE_DICTIONARY_PATH);
    const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
    if (!active || pending || preparing || dictionaryJournal || active.id !== build.id ||
        active.manifestHash !== build.manifestHash || active.cacheName !== build.cacheName ||
        active.active_revision !== build.active_revision ||
        active.dictionary?.dictionary_version !== build.dictionary?.dictionary_version ||
        active.dictionary?.generation_id !== build.dictionary?.generation_id ||
        active.dictionary?.manifest_sha256 !== build.dictionary?.manifest_sha256)
      throw new Error("使用中の素材辞書が変更されました。");
    await syncDictionaryPointer(active.dictionary ?? null);
  });
}

async function logInterruptedBuild(interrupted) {
  const logged = reportError("CLIENT_BUILD_UPDATE_FAILED", {
    component:"distribution", operation:"rollback_interrupted_client_build",
    detail:{stage:"verify_candidate_startup", path:interrupted.path ?? "index.html",
      diagnostic:interrupted.diagnostic ?? "candidate_startup_interrupted",
      expected_build_id:interrupted.oldId, actual_build_id:interrupted.newId,
      expected_sha256:interrupted.oldHash, actual_sha256:interrupted.newHash,
      sw_state:navigator.serviceWorker.controller?.state},
  });
  if (!await logged) return;
  await reorsgClientBuildState(state => {
    const recorded = state.interrupted;
    if (recorded?.trialId === interrupted.trialId && recorded?.newHash === interrupted.newHash)
      return {...state, interrupted:null};
  });
}

export async function confirmStartupBuild(update) {
  if (!update?.pending) return ok(null);
  await verifyBuildDictionary();
  const result = await requestBuildWorker("client-build-confirm", {
    buildId:update.active.id, manifestHash:update.active.manifestHash, trialId:update.trialId,
    dictionaryGeneration:update.active.dictionary?.generation_id,
    dictionaryHash:update.active.dictionary?.manifest_sha256 ?? null,
    baseRevision:update.baseRevision,
  });
  return result?.ok ? ok(null) : {...fail("更新後の起動を確定できませんでした。"),
    startupCode:"CLIENT_BUILD_CONFIRMATION_FAILED"};
}

export async function rollbackStartupBuild(error) {
  if (!navigator.serviceWorker?.controller || typeof indexedDB === "undefined") return false;
  const trialId = new URL(location.href).searchParams.get("client_trial");
  if (!trialId) return false;
  const status = await requestBuildWorker("client-build-status");
  if (!status?.ok || !status.pending || status.trialId !== trialId) return false;
  const rolledBack = await requestBuildWorker("client-build-rollback", {
    buildId:status.active.id, trialId, diagnostic:error.diagnostic, path:error.path,
  });
  if (!rolledBack?.ok) return false;
  location.replace(new URL("./", distributionBaseUrl()).href);
  return true;
}
