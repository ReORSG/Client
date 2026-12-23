import "../../../build-state.js";
import {distributionBaseUrl} from "../../../shared/distribution-url.js";
import {requestBuildWorker} from "../../distribution-worker.js";
import {boundary, fail, ok} from "../../../shared/io.js";
import {ACTIVE_DICTIONARY_PATH, syncDictionaryPointer} from "../../../game-data/dictionary/generation/dictionary-pointer.js";
import {verifyAssetWriterStopped} from "../../../storage/asset-writer-state.js";
import {reportError, setErrorLogClientIdentity} from "../../../shared/error-log.js";
import {verifyBuildDictionary} from "../update/client-build-dictionary-journal.js";
import {matchesClientBuild} from "./client-build-storage.js";

async function readStartupBuildState() {
  const result = await boundary(() => reorsgClientBuildState());
  if (result.ok) return result;
  return {...result, exception:result.exception,
    startupCode:"CLIENT_BUILD_CONTROL_UNAVAILABLE", diagnostic:"client_build_state_read_failed",
    startupMessage:"端末に保存したClient Buildを確認できません。保存領域を確認してからページを開き直してください。",
    logContext:{stage:"read_saved_client_build", api:"indexed_db"}};
}

export async function resolveStartupBuild(pageId) {
  const controller = navigator.serviceWorker?.controller;
  if (!controller)
    return {...fail("ページがService Workerの制御下にありません。"),
      diagnostic:"service_worker_uncontrolled", startupCode:"CLIENT_BUILD_CONTROL_UNAVAILABLE",
      startupMessage:"インターネットに接続して初回準備画面を開き、案内に従ってページを開き直してください。"};
  if (typeof indexedDB === "undefined")
    return {...fail("保存済みのClient Buildを確認できません。"),
      startupCode:"CLIENT_BUILD_CONTROL_UNAVAILABLE",
      startupMessage:"保存済みのClient Buildを確認できません。ページを開き直してください。"};
  const saved = await readStartupBuildState();
  if (!saved.ok) return saved;
  const state = saved.value;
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
  const status = await boundary(() => requestBuildWorker("client-build-status", {}, controller));
  const resolved = status.value;
  if (!resolved?.ok)
    return {...(status.ok ? fail("Service Worker の起動状態を確認できませんでした。") : status),
      exception:status.exception,
      startupCode:"CLIENT_BUILD_CONTROL_UNAVAILABLE",
      startupMessage:"保存済みの Client Build を確認できませんでした。ページを開き直してください。",
      diagnostic:resolved ? "service_worker_status_rejected" : status.ok ?
        "service_worker_status_no_response" : "service_worker_status_request_failed",
      logContext:{stage:"read_client_build_status", api:"service_worker", expected_build_id:expected.id}};
  const running = resolved?.active;
  const rechecked = await readStartupBuildState();
  if (!rechecked.ok) return rechecked;
  const latest = rechecked.value;
  const sameTrial = trial ? latest.pending?.id === trial.id &&
    latest.pending.previousRevision === trial.previousRevision : !latest.pending;
  const current = trial ? latest.pending?.candidate : latest.active;
  if (controller !== navigator.serviceWorker.controller ||
      running?.id !== pageId || !matchesClientBuild(running, expected) ||
      !sameTrial || !matchesClientBuild(current, expected) ||
      Boolean(trial) !== resolved.pending ||
      (trial && (trial.id !== resolved.trialId || trial.previousRevision !== resolved.baseRevision)))
    return {...fail("起動中のページと保存済みClient Buildが一致しません。ページを再読み込みしてください。"),
      startupCode:"CLIENT_BUILD_MISMATCH"};
  return ok({...resolved, controller, interrupted:latest.interrupted});
}

export function recordActiveClientVersion(buildId, clientVersion, interrupted) {
  setErrorLogClientIdentity({buildId, clientVersion});
  if (interrupted) {
    void logInterruptedBuild(interrupted).catch(exception =>
      reportError("CLIENT_BUILD_RECOVERY_LOG_FAILED", {component:"distribution", exception}));
  }
}

// The caller holds the asset writer locks through journal recovery and pointer synchronization.
export async function syncActiveBuildDictionary(build, signal) {
  if (!build) return;
  await verifyAssetWriterStopped(ACTIVE_DICTIONARY_PATH);
  const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
  if (pending || preparing || dictionaryJournal || !matchesClientBuild(active, build))
    throw new Error("使用中の素材辞書が変更されました。");
  await syncDictionaryPointer(active.dictionary ?? null, signal);
}

async function logInterruptedBuild(interrupted) {
  const logged = reportError("CLIENT_BUILD_UPDATE_FAILED", {
    component:"distribution", operation:"rollback_interrupted_client_build",
    detail:{stage:interrupted.stage ?? "verify_candidate_startup", path:interrupted.path ?? "index.html",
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
