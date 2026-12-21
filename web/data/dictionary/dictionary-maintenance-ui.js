import {boundary} from "../../shared/io.js";
import {selectedClientBuild} from "../client-build/client-build-storage.js";
import {reportError} from "../../shared/error-log.js";
import {applyPublishedDictionary} from "./dictionary-release-apply.js";
import {repairSavedDictionaryRelease} from "./dictionary-release-repair.js";
import {rustCore} from "../../shared/rust-core.js";
import {withActiveValidationProgress} from "../../scene/startup/initial-progress-scene.js";

function withDictionaryProgress(status, run) {
  const onProgress = (task, done, total) => { status.textContent = `${task} ${done}/${total}`; };
  const canvas = status.getClientRects?.().length ? status.parentElement?.querySelector("[data-dictionary-progress-scene]")
    : globalThis.document?.querySelector?.("#background-build-progress-scene");
  const build = selectedClientBuild();
  if (!canvas || !build) return run(onProgress);
  return withActiveValidationProgress({wasm:rustCore(), build, canvas, onProgress,
    onError:(detail, code) => reportError(code ?? "UPDATE_PROGRESS_SCENE_UNAVAILABLE", {
      component:"distribution", operation:"display_dictionary_progress", detail,
    }),
  }, run);
}

export async function showDictionaryRepair(status) {
  status.textContent = "使用中の辞書を確認しています…";
  const attempt = await boundary(() => withDictionaryProgress(status, onProgress => repairSavedDictionaryRelease({onProgress})));
  const result = attempt.ok ? attempt.value : attempt;
  if (result?.ok) status.textContent = "使用中の辞書を確認し、再取得しました。";
  else if (!result) status.textContent = "固定世代が記録されていないため、使用中の辞書を再取得できません。";
  else {
    const explanation = result.kind === "storage_full"
      ? "端末の空き容量を確保してから辞書の再取得をお試しください。"
      : result.error ?? "使用中の辞書を再取得できませんでした。";
    status.textContent = result.candidateDiagnostic === "candidate_files_verified"
      ? explanation + "「素材辞書を更新」から適用条件を確認できます。"
      : explanation;
    reportError("ASSET_DICTIONARY_REPAIR_FAILED", {
      component:"distribution", operation:"repair_dictionary_generation", exception:result.exception,
      detail:{...result.logContext, path:result.path, diagnostic:result.diagnostic ?? result.reason
        ?? (result.kind === "storage_full" ? "insufficient_storage" : undefined), http_status:result.httpStatus,
        expected_dictionary_version:result.dictionaryVersion, actual_dictionary_version:result.candidateVersion,
        candidate_diagnostic:result.candidateDiagnostic, candidate_path:result.candidatePath},
    });
  }
}

export async function showDictionaryUpdate(status, options) {
  status.textContent = "素材辞書の更新を確認しています…";
  const attempt = await boundary(() => withDictionaryProgress(status, onProgress => applyPublishedDictionary({...options, onProgress})));
  const result = attempt.ok ? attempt.value : attempt;
  if (options.signal?.aborted) {
    status.textContent = "画面操作を優先して素材辞書の更新を中断しました。";
    return;
  }
  status.textContent = result.ok
    ? result.value.changed ? "素材辞書を更新しました。" : "適用できる新しい素材辞書はありません。"
    : [result.error, result.path].filter(Boolean).join("\n");
  if (!result.ok && (result.kind !== "deferred" || result.logContext?.stage === "verify_build_dictionary_compatibility"))
    reportError("ASSET_DICTIONARY_UPDATE_FAILED", {
      component:"distribution", operation:"apply_dictionary_generation", exception:result.exception,
      detail:{...result.logContext, path:result.path, diagnostic:result.diagnostic, http_status:result.httpStatus},
    });
}

export function installDictionaryMaintenance({
  assetSettings, recovery, readRuntime, isStarting, setStarting, settingsBusy, stopClientRuntime, restart,
}) {
  let applyingDictionary = false;
  let pendingDictionaryRelease = null;
  let automaticUpdate;
  let automaticPaused = false;

  async function repairCurrentDictionary() {
    const runtime = readRuntime();
    if (isStarting() || settingsBusy() || !assetSettings.open ||
        (runtime?.active?.scene !== "title" && (recovery.hidden || !selectedClientBuild()))) return;
    const status = document.querySelector("#dictionary-repair-status");
    setStarting(true);
    assetSettings.inert = true;
    try {
      await showDictionaryRepair(status);
    } finally {
      assetSettings.inert = false;
      setStarting(false);
    }
  }
  document.querySelector("#settings-dictionary-repair").addEventListener("click", repairCurrentDictionary);
  async function applyDictionaryUpdate(release = null) {
    const manual = release === null;
    const runtime = readRuntime();
    if ((!manual && automaticPaused) || isStarting() || applyingDictionary || settingsBusy() || assetSettings.open !== manual ||
        runtime?.active?.scene !== "title" || runtime.loading) return;
    if (!manual) pendingDictionaryRelease = null;
    const status = document.querySelector("#dictionary-apply-status");
    let stopped = false;
    const controller = manual ? null : new AbortController();
    let resolveStopped;
    if (controller) automaticUpdate = {controller, stopped: new Promise(resolve => { resolveStopped = resolve; })};
    applyingDictionary = true;
    if (manual) assetSettings.inert = true;
    try {
      await showDictionaryUpdate(status, {
        manual, release, signal:controller?.signal,
        canApply:() => runtime === readRuntime() && runtime.active?.scene === "title" &&
          !controller?.signal.aborted && !runtime.loading && !isStarting() && !settingsBusy() && assetSettings.open === manual,
        stopRuntime() {
          stopped = true;
          if (controller) automaticUpdate = undefined;
          setStarting(true);
          document.body.inert = true;
          stopClientRuntime();
        },
      });
    } finally {
      if (manual) assetSettings.inert = false;
      applyingDictionary = false;
      if (controller?.signal.aborted && !stopped) pendingDictionaryRelease ??= release;
      if (controller) {
        if (automaticUpdate?.controller === controller) automaticUpdate = undefined;
        resolveStopped();
      }
      if (stopped) {
        document.body.inert = false;
        setStarting(false);
        await restart();
      }
    }
  }
  document.querySelector("#settings-dictionary-update").addEventListener("click", () => void applyDictionaryUpdate());

  return {
    get applying() { return applyingDictionary; },
    offerRelease(release) {
      pendingDictionaryRelease = release;
      void applyDictionaryUpdate(release);
    },
    applyPending() {
      automaticPaused = false;
      if (pendingDictionaryRelease) void applyDictionaryUpdate(pendingDictionaryRelease);
    },
    pauseAutomatic() {
      automaticPaused = true;
      const request = automaticUpdate;
      request?.controller.abort();
      return request?.stopped;
    },
  };
}
