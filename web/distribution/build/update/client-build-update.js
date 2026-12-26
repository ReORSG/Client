import {checkPublishedClientBuild, readPreparedClientBuild} from "../runtime/client-build-manifests.js";
import {reportError} from "../../../shared/error-log.js";
import {boundary} from "../../../shared/io.js";
import {stageClientBuild} from "./client-build-candidate.js";
import {applyClientBuild} from "./client-build-apply.js";
import {requestBuildWorker} from "../../distribution-worker.js";
import {discardUncommittedBuild} from "../runtime/client-build-storage.js";
import {automaticUpdatesEnabled, saveOperatorPolicy} from "../../../game-data/dictionary/release/dictionary-update-policy.js";
import {discoverStartupUpdates, updateManifestChecks} from "./client-build-discovery.js";
import {rustCore} from "../../../shared/rust-core.js";
import {withActiveValidationProgress} from "../../../scene/startup/initial-progress-scene.js";
import {bootstrapRecoveryUrl} from "../../../shared/distribution-url.js";

function suspendUpdateInput() {
  // A modal dialog in the top layer can escape inertness inherited from the document body.
  const elements = [document.body, ...document.querySelectorAll("dialog[open]")];
  const previous = elements.map(element => element.inert);
  for (const element of elements) element.inert = true;
  return () => elements.forEach((element, index) => { element.inert = previous[index]; });
}

export function installClientBuildUpdate(canApply, stopRuntime, onDictionaryRelease, startupBusy = () => false, startupActions = {}) {
  if (!window.isSecureContext || !navigator.serviceWorker || !navigator.locks) return () => {};
  const buttons = [...document.querySelectorAll("[data-client-build-check]")];
  const settingsApply = [...document.querySelectorAll("[data-client-build-settings-apply]")];
  const recoveryLinks = [...document.querySelectorAll("[data-client-build-recovery]")];
  const status = [...document.querySelectorAll("[data-client-build-status]")];
  const apply = [...document.querySelectorAll("[data-client-build-apply]")];
  const defer = [...document.querySelectorAll("[data-client-build-defer]")];
  const discard = [...document.querySelectorAll("[data-client-build-discard]")];
  const dictionaryStatus = document.querySelector("#dictionary-release-status");
  let activeBuild = null;
  let checking = false;
  let settingsApplying = false;
  let checkCompletion;
  let foregroundCheckPending = false;
  let deferredStartupCheck = null;
  let applying = false;
  let prepared = null;
  let preparedRestore;
  let postponed = null;
  let attempted = null;
  let peerStopped = false;
  let peerStopFailed = false;

  function show(message) {
    for (const element of status) element.textContent = message;
  }

  function withBuildProgress(build, scope, signal, onProgress, run) {
    const canvas = document.querySelector("#startup:not([hidden]) #startup-validation-scene") ?? status.find(element => element.getClientRects?.().length)?.parentElement
      ?.querySelector("[data-build-progress-scene]") ?? document.querySelector("#background-build-progress-scene");
    if (!canvas) return run(onProgress);
    return withActiveValidationProgress({wasm:rustCore(), build, scope, canvas, signal, onProgress,
      onError:(detail, code, exception) => reportError(code ?? "UPDATE_PROGRESS_SCENE_UNAVAILABLE", {
        component:"distribution", operation:"display_update_progress", detail, exception,
      }),
    }, run);
  }

  function showActions() {
    for (const element of [...apply, ...defer]) element.hidden = !prepared;
    for (const element of discard) element.hidden = !attempted;
  }

  async function restorePrepared(expected, manual = false) {
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope || activeBuild !== expected || prepared || applying) return;
    const read = await boundary(() => readPreparedClientBuild(expected, scope));
    if (activeBuild !== expected || prepared || applying) return;
    const result = read.ok ? read.value : read;
    if (!result.ok) {
      show("取得済み更新の配布目録を検証できませんでした。更新確認から修復してください。");
      logFailure(result, "read_prepared_build", expected);
      return;
    }
    const candidate = result.value;
    if (!candidate || (!manual && candidate.manifestHash === postponed)) return;
    attempted = candidate;
    prepared = {candidate, active:expected, scope, localOnly:true};
    showActions();
    show(`取得済み更新があります。現在のBuild ${expected.id}、候補Build ${candidate.id}。`);
  }

  function logFailure(failure, stage, expected, candidate) {
    reportError("CLIENT_BUILD_UPDATE_FAILED", {
      component:"distribution", operation:"check_client_build", exception:failure.exception,
      detail:{...failure.logContext, stage:failure.logContext?.stage ?? stage,
        path:failure.path ?? "static_manifest.json", diagnostic:failure.logContext?.candidate_diagnostic ?? failure.diagnostic,
        data_type:failure.dataType ?? failure.logContext?.data_type,
        manifest_sha256:candidate?.manifestHash,
        active_manifest_sha256:expected?.manifestHash,
        expected_build_id:expected?.id, actual_build_id:candidate?.id ?? failure.actual_build_id,
        expected_sha256:failure.logContext?.expected_sha256 ?? failure.expected_sha256,
        actual_sha256:failure.logContext?.actual_sha256 ?? failure.actual_sha256,
        http_status:failure.httpStatus, sw_state:navigator.serviceWorker?.controller?.state ?? "uncontrolled"},
    });
  }

  async function prepareCandidate(candidate, expected, manual, signal, progress) {
    if (!manual && candidate.manifestHash === postponed) return;
    const worker = await requestBuildWorker("distribution-build");
    if (activeBuild !== expected) return;
    if (worker?.protocol !== 1) {
      show("更新準備を有効にするには、Clientのウィンドウとタブをすべて閉じてから開き直してください。");
      return;
    }
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope || activeBuild !== expected) return;
    while (true) {
      if (!manual && (!await automaticUpdatesEnabled() || signal.aborted)) return;
      attempted = candidate;
      showActions();
      show(`更新あり。現在のBuild ${expected.id}、公開Build ${candidate.id}。`);
      const result = await boundary(() => withBuildProgress(expected, scope, signal, (task, complete, total, bytes) => {
        if (activeBuild === expected) show(`${task} ${complete}/${total}（Build ${candidate.id}）`);
        progress?.(task, complete, total, bytes);
      }, progress => stageClientBuild(candidate, scope, progress, {signal})));
      const stage = result.ok ? result.value : result;
      if (activeBuild !== expected) return;
      if (stage.ok) {
        prepared = {candidate, staged:stage.value, active:expected, scope, localOnly:Boolean(candidate.generation)};
        show(`取得と検証が完了しました。現在のBuild ${expected.id}、候補Build ${candidate.id}。`);
        showActions();
        return prepared;
      }
      if ((!manual && !await automaticUpdatesEnabled()) || signal.aborted) return;
      if (stage.nextCandidate) {
        candidate = stage.nextCandidate;
        continue;
      }
      const published = await boundary(() => checkPublishedClientBuild(candidate, signal));
      if (activeBuild !== expected) return;
      if (published.ok && published.value.ok && published.value.value.changed) {
        candidate = published.value.value;
        continue;
      }
      show(`更新候補を準備できませんでした。現在のBuild ${expected.id} を保持しました。`);
      logFailure(stage, "stage_candidate", expected, candidate);
      return;
    }
  }

  async function inspect(manual, expected, startupChecks, acceptDictionary, signal, prepare, progress, confirmApply) {
    if (!manual && !await automaticUpdatesEnabled() || activeBuild !== expected || signal.aborted) return;
    const checked = startupChecks ?? await Promise.all(updateManifestChecks(expected, manual, signal));
    if (!manual && !await automaticUpdatesEnabled() || activeBuild !== expected || signal.aborted) return;
    const [revision, policy, dictionary] = checked;
    if (dictionary?.ok && dictionary.value.release) acceptDictionary(dictionary.value.release);
    if (prepare && policy?.ok && policy.value.ok) {
      const save = boundary(() => saveOperatorPolicy(policy.value.value.text));
      await save.then(result => {
        if (!result.ok) reportError("ASSET_DICTIONARY_UPDATE_CHECK_FAILED", {
          component:"distribution", operation:"save_operator_policy", exception:result.exception,
          detail:{path:"settings/operator_config.yaml", diagnostic:result.code},
        });
      });
    }
    if (dictionaryStatus && dictionary) {
      dictionaryStatus.textContent = dictionary.ok
        ? dictionary.value.reason ?? `配布中の辞書世代 ${dictionary.value.version}`
        : "端末の辞書設定を確認できません。";
    }
    const dictionaryFailure = dictionary?.ok ? dictionary.value.failure : dictionary;
    if (dictionaryFailure && (dictionaryFailure.httpStatus || navigator.onLine))
      reportError("ASSET_DICTIONARY_UPDATE_CHECK_FAILED", {
        component:"distribution",
        operation:dictionaryFailure.path === "config.cfg" ? "read_operator_policy" : "check_dictionary_manifest",
        exception:dictionaryFailure.exception,
        detail:{...dictionaryFailure.logContext, path:dictionaryFailure.path ?? "asset_dictionary_manifest.json",
          diagnostic:dictionaryFailure.diagnostic, http_status:dictionaryFailure.httpStatus},
      });
    if (!revision) return;
    const result = revision.ok ? revision.value : revision;
    if (!result.ok) {
      if (result.diagnostic === "legacy_service_worker_response") {
        show("更新確認を有効にするには、Clientのウィンドウとタブをすべて閉じてから開き直してください。");
        return;
      }
      show(!confirmApply && prepared ? "公開情報を確認できませんでした。取得済み更新を適用できます。" : "Clientの更新を確認できませんでした。");
      if (result.httpStatus || result.dataType || (result.kind !== "network" && navigator.onLine))
        logFailure(result, "check_manifest", expected);
      return;
    }
    const candidate = result.value;
    if (expected && candidate.changed) {
      if (prepare) {
        const worker = await boundary(async () => {
          const registration = await navigator.serviceWorker?.getRegistration();
          if (registration && (manual || await automaticUpdatesEnabled()) &&
              activeBuild === expected && !signal.aborted) await registration.update();
        });
        if (!worker.ok && activeBuild === expected && !signal.aborted)
          logFailure(worker, "check_service_worker", expected, candidate);
      }
      if (prepare && !prepared) {
        await preparedRestore;
        if (!prepared && activeBuild === expected && !signal.aborted) await restorePrepared(expected, manual);
        if (activeBuild !== expected || signal.aborted) return;
      }
      if (prepared?.candidate.manifestHash === candidate.manifestHash) {
        show(`取得済み。現在のBuild ${expected.id}、候補Build ${candidate.id}。`);
        return prepared;
      }
      if (prepare) return prepareCandidate(candidate, expected, manual, signal, progress);
      else show(`更新があります。次回起動時に取得します（Build ${candidate.id}）。`);
    }
    else {
      if (!confirmApply && prepared?.localOnly) {
        show(`取得済み更新があります。候補Build ${prepared.candidate.id}。`);
        return;
      }
      prepared = null;
      showActions();
      if (!expected) show(`公開Build ${candidate.id}。保存済みBuildの確認が必要です。`);
      else if (manual) show(`更新はありません。現在のBuild ${expected.id}。`);
      else show("");
    }
  }

  let automaticRequest;
  let startupRequest;
  const settingsChanges = typeof window.BroadcastChannel === "function" ? new window.BroadcastChannel("reorsg-update-settings") : null;
  settingsChanges?.addEventListener("message", async () => {
    if (!await automaticUpdatesEnabled()) {
      startupRequest?.cancel();
      automaticRequest?.abort();
      if (activeBuild) void restorePrepared(activeBuild).catch(exception => logFailure({exception}, "read_prepared_build", activeBuild));
    }
  });

  async function check(manual = false, startup = null, progress, parentSignal, confirmApply = false) {
    if (applying || peerStopped || peerStopFailed ||
        (!manual && !startup && (startupBusy() || settingsApplying)) ||
        (!manual && (!activeBuild || !await automaticUpdatesEnabled()))) {
      abandonStartupCheck(startup);
      return;
    }
    if (startup?.signal.aborted) {
      abandonStartupCheck(startup);
      return;
    }
    if (checking) {
      if (startup) deferredStartupCheck = {build:activeBuild, request:startup};
      else if (!manual) foregroundCheckPending = true;
      return;
    }
    checking = true;
    let finishCheck;
    checkCompletion = new Promise(resolve => { finishCheck = resolve; });
    const controller = new AbortController();
    const abortStartupCheck = () => controller.abort(startup.signal.reason);
    const abortParent = () => controller.abort(parentSignal.reason);
    parentSignal?.addEventListener("abort", abortParent, {once:true});
    if (parentSignal?.aborted) abortParent();
    startup?.signal.addEventListener("abort", abortStartupCheck, {once:true});
    if (!manual) automaticRequest = controller;
    const expected = activeBuild;
    let release;
    for (const button of buttons) button.disabled = true;
    if (manual) show("Clientの更新を確認中…");
    try {
      if (manual && expected) {
        await preparedRestore;
        await restorePrepared(expected, true);
        if (!confirmApply && prepared?.localOnly && navigator.onLine === false) return;
      }
      return await navigator.locks.request("reorsg-client-build-check", manual ? {signal:controller.signal} : {ifAvailable:true}, async lock => {
        if (!lock || activeBuild !== expected || startup?.signal.aborted) return;
        if (startup) {
          if (!await automaticUpdatesEnabled() || activeBuild !== expected || startup.signal.aborted)
            return;
          startup.start();
        }
        const startupChecks = startup ? await discoverStartupUpdates(expected, startup) : null;
        if (controller.signal.aborted || activeBuild !== expected || startupChecks?.every(result => result === null)) return;
        return inspect(manual, expected, startupChecks, candidate => { release = candidate; },
          controller.signal, Boolean(startup) || manual, progress, confirmApply);
      });
    } catch (exception) {
      if (activeBuild === expected && !controller.signal.aborted) {
        show("Clientの更新を確認できませんでした。");
        logFailure({exception}, "check_lock", expected);
      }
    } finally {
      startup?.signal.removeEventListener("abort", abortStartupCheck);
      parentSignal?.removeEventListener("abort", abortParent);
      abandonStartupCheck(startup);
      try {
        if ((startup || manual) && release && (manual || await automaticUpdatesEnabled()) && activeBuild === expected && !controller.signal.aborted)
          onDictionaryRelease?.(release);
      } finally {
        checking = false;
        if (automaticRequest === controller) automaticRequest = undefined;
        for (const button of buttons) button.disabled = false;
        const deferred = deferredStartupCheck;
        deferredStartupCheck = null;
        finishCheck();
        if (deferred?.build === activeBuild) {
          void check(false, deferred.request);
        } else if (foregroundCheckPending) {
          foregroundCheckPending = false;
          void check();
        }
      }
    }
  }

  function abandonStartupCheck(request) {
    if (!request) return;
    request.cancel();
    if (startupRequest === request) startupRequest = undefined;
  }

  async function applyPrepared(fromSettings = false) {
    if (!prepared || applying || peerStopped || peerStopFailed) return;
    if (checking) { show("更新候補の確認が完了してから適用してください。"); return; }
    const selection = prepared;
    if (!canApply()) {
      show("進行中の操作を終えてから、更新を適用してください。");
      return;
    }
    applying = true;
    if (selection.localOnly && startupActions.applyStored) {
      try { startupActions.applyStored(selection, fromSettings); }
      catch (exception) {
        applying = false;
        show("更新用の起動画面に移行できませんでした。");
        logFailure({exception}, "open_prepared_update", selection.active, selection.candidate);
      }
      return;
    }
    const startupWork = startupActions.beginApply?.();
    if (startupActions.beginApply && !startupWork) { applying = false; return; }
    const restoreInput = suspendUpdateInput();
    let reloading = false;
    try {
      show("Clientの更新を適用しています…");
      const result = await withBuildProgress(selection.active, selection.scope, undefined,
        (task, complete, total) => {
          show(`${task} ${complete}/${total}`);
          startupWork?.progress(task, complete, total);
        }, onProgress => applyClientBuild({...selection,
          onProgress, canApply:() => prepared === selection && activeBuild === selection.active &&
            (startupWork ? startupWork.canApply() : canApply())}));
      if (!result.ok) {
        if (prepared === selection && ["active_build_changed", "published_build_changed", "prepared_build_changed"].includes(result.diagnostic)) {
          prepared = null;
          showActions();
        }
        show([result.error, result.path].filter(Boolean).join("\n"));
        if (result.kind !== "deferred" || result.diagnostic === "save_compatibility_unverified" ||
            result.logContext?.stage === "verify_build_dictionary_compatibility")
          logFailure(result, "apply_candidate", selection.active, selection.candidate);
        return;
      }
      reloading = true;
      const trial = new URL("./", selection.scope);
      trial.searchParams.set("client_trial", result.value);
      try { stopRuntime(); } finally { location.replace(trial.href); }
    } finally {
      if (!reloading) restoreInput();
      applying = false;
      if (!reloading) await startupWork?.finish();
    }
  }

  for (const button of apply) button.addEventListener("click", () => void applyPrepared());
  for (const button of settingsApply) {
    button.disabled = false;
    button.addEventListener("click", async () => {
      if (settingsApplying || applying) return;
      settingsApplying = true;
      button.disabled = true;
      try {
        if (checking) await checkCompletion;
        const selection = await check(true, null, undefined, undefined, true);
        if (selection && prepared === selection) await applyPrepared(true);
      } finally {
        settingsApplying = false;
        button.disabled = false;
      }
    });
  }
  for (const link of recoveryLinks) {
    link.href = bootstrapRecoveryUrl().href;
    link.addEventListener("click", event => {
      event.preventDefault();
      if (checking || applying || peerStopped || peerStopFailed || !canApply()) {
        show("更新確認やゲームの処理を終えてから、更新・修復画面を開いてください。");
        return;
      }
      applying = true;
      try {
        if (startupActions.openRecovery) startupActions.openRecovery(bootstrapRecoveryUrl());
        else {
          stopRuntime();
          location.replace(link.href);
        }
      } catch (exception) {
        applying = false;
        show("更新・修復画面に移行できませんでした。");
        logFailure({exception}, "open_build_recovery", activeBuild);
      }
    });
  }
  for (const button of defer) button.addEventListener("click", () => {
    if (!prepared || checking || applying || peerStopped || peerStopFailed) return;
    postponed = prepared.candidate.manifestHash;
    prepared = null;
    showActions();
    show("Clientの更新を延期しました。");
  });
  for (const button of discard) button.addEventListener("click", async () => {
    if (!attempted || checking || applying || peerStopped || peerStopFailed ||
        !window.confirm("取得した更新候補を削除しますか？")) return;
    const candidate = prepared?.candidate ?? attempted;
    applying = true;
    try {
      await navigator.locks.request("reorsg-client-build-check", () => discardUncommittedBuild(candidate));
      if (prepared?.candidate === candidate) prepared = null;
      if (attempted === candidate) attempted = null;
      postponed = candidate.manifestHash;
      showActions();
      show("更新候補を削除しました。");
    } catch (exception) {
      logFailure({exception}, "discard_candidate", activeBuild, candidate);
      show("更新候補を削除できませんでした。");
    } finally {
      applying = false;
    }
  });
  navigator.serviceWorker.addEventListener("message", event => {
    if (event.data?.type === "client-build-close-window")
      show("別の画面でClientを更新しようとしています。このタブまたはウィンドウを閉じてください。");
    if (event.data?.type === "client-build-freeze") {
      if (!peerStopped && !peerStopFailed && !checking && !applying && canApply()) {
        suspendUpdateInput();
        try {
          stopRuntime();
          peerStopped = true;
        } catch (exception) {
          peerStopFailed = true;
          logFailure({exception}, "stop_peer_runtime", activeBuild);
        }
      }
      event.ports[0]?.postMessage({stopped:peerStopped});
    }
    if (event.data?.type === "client-build-reload" && (peerStopped || peerStopFailed)) location.reload();
  });
  for (const button of buttons) {
    button.disabled = false;
    button.addEventListener("click", () => startupActions.check ? startupActions.check() : void check(true));
  }
  window.addEventListener("online", () => void check());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void check();
  });
  const setBuild = (build, request, interrupted) => {
    if (!activeBuild || activeBuild.manifestHash !== build.manifestHash || activeBuild.active_revision !== build.active_revision) {
      startupRequest?.cancel();
      startupRequest = undefined;
      automaticRequest?.abort();
      activeBuild = build;
      prepared = null;
      showActions();
      preparedRestore = restorePrepared(build).catch(exception => logFailure({exception}, "read_prepared_build", build));
    }
    if (interrupted) {
      show(`候補Build ${interrupted.newId} の更新を確定できませんでした。現在のBuild ${build.id}。\n原因：${interrupted.diagnostic ?? "candidate_startup_interrupted"}`);
    }
    if (request) {
      if (startupRequest !== request) startupRequest?.cancel();
      startupRequest = request;
      const expected = activeBuild;
      void request.ready.then(({status}) => {
        if (status === "response" && activeBuild === expected && !request.signal.aborted)
          show("更新確認データ取得中…");
      });
      void check(false, request);
    }
  };
  setBuild.prepareStartup = async (request, manual, progress, signal) => {
    if (request) startupRequest = request;
    try {
      if (checking) {
        await (request ? Promise.race([checkCompletion, request.ready]) : checkCompletion);
        if (checking || signal?.aborted || request?.signal.aborted) return;
      }
      await check(manual, request, progress, signal);
    } finally {
      abandonStartupCheck(request);
    }
  };
  setBuild.pauseAutomatic = () => {
    startupRequest?.cancel();
    startupRequest = undefined;
    automaticRequest?.abort();
    if (deferredStartupCheck) deferredStartupCheck.request.cancel();
    deferredStartupCheck = null;
    foregroundCheckPending = false;
  };
  return setBuild;
}
