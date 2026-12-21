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

export function installDictionaryMaintenance({
  assetSettings, recovery, readRuntime, isStarting, setStarting, settingsBusy, restart,
}) {
  let applyingDictionary = false;
  let pendingDictionaryRelease = null;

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
  document.querySelector("#settings-dictionary-update").addEventListener("click", () => {
    if (isStarting() || applyingDictionary || settingsBusy() || !assetSettings.open || readRuntime()?.loading) return;
    assetSettings.close();
    void restart(false, false, "dictionary");
  });

  return {
    get applying() { return applyingDictionary; },
    get hasPending() { return pendingDictionaryRelease !== null; },
    clearPending() { pendingDictionaryRelease = null; },
    offerRelease(release) {
      const current = selectedClientBuild()?.dictionary;
      if (current && (release.manifest.dictionary_version < current.dictionary_version ||
          release.manifest.dictionary_version === current.dictionary_version && release.hash === current.manifest_sha256)) return;
      pendingDictionaryRelease = release;
    },
    async prepareStartup({manual, signal, onProgress}) {
      const release = pendingDictionaryRelease;
      pendingDictionaryRelease = null;
      if (!manual && !release) return;
      applyingDictionary = true;
      try {
        return await applyPublishedDictionary({manual, release:manual ? undefined : release, signal, onProgress,
          canApply:() => isStarting() && !readRuntime() && !signal.aborted, stopRuntime() {}});
      } finally {
        applyingDictionary = false;
      }
    },
  };
}
