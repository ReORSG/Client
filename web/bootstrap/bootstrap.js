const status = document.querySelector("#boot-status");
const progress = document.querySelector("#boot-progress");
const retry = document.querySelector("#boot-retry");
const install = document.querySelector("#boot-install");
const installCancel = document.querySelector("#boot-install-cancel");
const usePrepared = document.querySelector("#boot-use-prepared");
const repair = document.querySelector("#boot-repair");
const replacementApply = document.querySelector("#boot-replacement-apply");
const questRecovery = document.querySelector("#boot-quest-recovery");
const questRewards = document.querySelector("#boot-quest-rewards");
const questRetry = document.querySelector("#boot-quest-retry");
const questAction = document.querySelector("#boot-quest-action");
const BOOTSTRAP_PROTOCOL = 1;
const STARTUP_UPDATE_CHECK_TIMEOUT_MS = 2500;
const BOOTSTRAP_RECOVERY_TIMEOUT_MS = 15_000;
const requestedRecovery = new URL(location.href).searchParams.get("repair");
let replacement = null;
let retryRequiresReload = false;
let initialAcquisitionPending = true;
let initialDownload = null;
let initialPrepared = null;
let questInspection = null;
const errorLog = import("./shared/error-log.js").then(log => {
  log.startErrorLog();
  document.querySelector("[data-error-log-download]").hidden = false;
  return log;
}).catch(() => {
  document.querySelector("[data-error-log-status]").textContent = "エラーログを利用できませんでした。";
  return null;
});

function reportBootFailure(operation, failure, build) {
  void errorLog.then(log => log?.reportError(failure.supportCode ?? "BOOTSTRAP_FAILED", {
    component:"bootstrap", operation, exception:failure.exception ?? (failure instanceof Error ? failure : undefined),
    detail:{...failure.logContext, stage:failure.logContext?.stage ?? operation,
      path:failure.path ?? failure.assetPath ?? failure.logContext?.path,
      diagnostic:failure.diagnostic ?? failure.reason ?? failure.logContext?.diagnostic,
      http_status:failure.httpStatus ?? failure.logContext?.http_status,
      expected_build_id:build?.previousId ?? failure.logContext?.expected_build_id,
      expected_sha256:failure.logContext?.expected_sha256 ?? build?.previousHash,
      actual_build_id:build?.id ?? failure.logContext?.actual_build_id,
      actual_sha256:failure.logContext?.actual_sha256,
      manifest_sha256:failure.logContext?.manifest_sha256 ?? build?.hash,
      sw_state:navigator.serviceWorker?.controller?.state ?? "uncontrolled"},
  }));
}

function showAcquisitionFailure(failure, build) {
  const insufficient = failure.kind === "storage_full" || failure.name === "QuotaExceededError";
  const reported = insufficient ? {...failure, diagnostic:"insufficient_storage",
    exception:failure.exception ?? (failure instanceof Error ? failure : undefined)} : failure;
  if (failure.diagnostic !== "startup_manifest_response_timeout")
    reportBootFailure("acquire_build", reported, build);
  const message = insufficient
    ? "端末の空き容量が不足しています。空き容量を確保してから取得を再試行してください。"
    : failure.error ?? failure.message;
  const path = failure.path ?? failure.logContext?.path;
  status.textContent = [message, path].filter(Boolean).join("\n");
  retry.hidden = false;
}

async function waitForBootstrapWorker(registration) {
  if (registration.active) return registration;
  let timer;
  try {
    return await Promise.race([navigator.serviceWorker.ready, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), BOOTSTRAP_RECOVERY_TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function offerBootstrapReload() {
  status.textContent = "Service Worker の制御を有効にするため、接続した状態でページを再読み込みしてください。";
  retryRequiresReload = true;
  retry.textContent = "再読み込み";
  retry.hidden = false;
}

function requestBootstrap(worker, type, timeout = BOOTSTRAP_RECOVERY_TIMEOUT_MS, signal, onManifestBoundary) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const abort = () => channel.port1.postMessage({type:"abort"});
    const deadline = timeout === null ? Infinity : performance.now() + timeout;
    let received = false;
    let finished = false;
    function checkDeadline() {
      if (finished || received || performance.now() < deadline) return;
      if (signal) abort();
      finish({ok:false, reason:onManifestBoundary ? "startup_manifest_response_timeout" : "bootstrap_worker_timeout"});
    }
    let timer = timeout === null ? undefined : setTimeout(onTimer, timeout);
    function onTimer() {
      if (finished || received) return;
      const remaining = deadline - performance.now();
      if (remaining > 0) timer = setTimeout(onTimer, Math.ceil(remaining));
      else checkDeadline();
    }
    function stopTimer() {
      clearTimeout(timer);
      globalThis.window?.removeEventListener?.("pageshow", checkDeadline);
      document.removeEventListener?.("visibilitychange", checkDeadline);
    }
    globalThis.window?.addEventListener?.("pageshow", checkDeadline);
    document.addEventListener?.("visibilitychange", checkDeadline);
    function finish(result) {
      finished = true;
      stopTimer();
      signal?.removeEventListener("abort", abort);
      channel.port1.close();
      resolve(result);
    }
    channel.port1.onmessage = event => {
      checkDeadline();
      if (finished) return;
      if (event.data?.type === "bootstrap-manifest-boundary" && onManifestBoundary) {
        if (!received) {
          received = true;
          stopTimer();
          onManifestBoundary(event.data.stage);
        }
      } else finish(event.data);
    };
    try {
      worker.postMessage({type, protocol:BOOTSTRAP_PROTOCOL, ...(onManifestBoundary && {manifestHeaders:true})},
        [channel.port2]);
      signal?.addEventListener("abort", abort, {once:true});
      if (signal?.aborted) abort();
    } catch (exception) {
      channel.port2.close();
      finish({ok:false, reason:"bootstrap_worker_message_failed", exception});
    }
  });
}

async function boot(forceRecovery = ["build", "quest", "assets"].includes(requestedRecovery), firstAcquisition = false) {
  questInspection = null;
  retryRequiresReload = false;
  retry.hidden = true;
  retry.textContent = "再試行";
  install.hidden = true;
  usePrepared.hidden = true;
  repair.hidden = true;
  replacementApply.hidden = true;
  replacement = null;
  questRecovery.hidden = true;
  questRetry.hidden = true;
  questAction.hidden = true;
  renderQuestRewards();
  status.textContent = forceRecovery ? "修復する配布データを確認しています…" : "保存済みデータを確認中です。";
  try {
    if (!window.isSecureContext || !navigator.serviceWorker)
      throw new Error("HTTPS と Service Worker に対応したブラウザーが必要です。");
    const parent = new URL("./", location.href);
    const installed = await navigator.serviceWorker.getRegistration(parent.href);
    const registration = installed?.scope === parent.href ? installed
      : await navigator.serviceWorker.register("./sw.js", {scope:"./", updateViaCache:"none"});
    const activeRegistration = await waitForBootstrapWorker(registration);
    if (!activeRegistration?.active) return offerBootstrapReload();
    if (activeRegistration.scope !== parent.href)
      throw new Error("起動用の Service Worker の範囲が一致しません。");
    const worker = activeRegistration.active;
    const previousController = navigator.serviceWorker.controller;
    const state = await requestBootstrap(worker, "bootstrap-state", BOOTSTRAP_RECOVERY_TIMEOUT_MS);
    const controller = navigator.serviceWorker.controller;
    if (controller !== worker && (controller || previousController)) return offerBootstrapReload();
    if (!state?.ok) {
      if (state?.reason !== "active_build_update_in_progress")
        reportBootFailure("check_active_build", state ?? {reason:"bootstrap_worker_response_missing"});
      status.textContent = state?.reason === "insufficient_storage"
        ? "端末の空き容量が不足しています。空き容量を確保してから再試行してください。"
        : state?.reason === "storage_unavailable"
        ? "端末の保存領域を利用できません。このサイトのデータ保存を許可してから再試行してください。"
        : state?.reason === "active_build_update_in_progress"
        ? "別の画面で更新を処理しています。更新が終わってから再試行してください。"
        : "使用中の配布データを確認できませんでした。";
      retry.hidden = false;
      if (forceRecovery && requestedRecovery === "quest" && navigator.serviceWorker?.controller) {
        questRecovery.textContent = "クエストの保存データを確認";
        questRecovery.hidden = false;
      }
      return;
    }
    if (state.pending) throw new Error("別の画面で Client の更新を確認しています。");
    if (!state.ready || !state.fixedBuildId || forceRecovery) {
      if (state.hasActive) {
        const questRequested = forceRecovery && requestedRecovery === "quest";
        const verifiedCacheFile = ["opfs_manifest_unverified", "opfs_shell_file_unverified"].includes(state.reason);
        const recoveryMessage = state.reason === "legacy_build_requires_recovery" || (state.ready && !state.fixedBuildId)
          ? "旧形式の配布データが保存されています。復旧から現行の固定Buildを確認してください。"
          : questRequested ? "戦闘の表示を復旧できませんでした。保存済みのクエストを確認できます。"
          : state.reason === "download_required" ? "起動に必要な配布データが端末に揃っていません。接続した状態で使用中のBuildを修復してください。"
          : verifiedCacheFile ? "起動ファイルの検証済みコピーが端末のキャッシュにあります。使用中のBuildを修復すると、保存済みのコピーから先に復元します。"
          : state.path ? "起動に必要な配布ファイルを検証できませんでした。使用中のBuildを修復してください。"
          : "使用中の配布データを固定世代から修復できます。";
        status.textContent = [recoveryMessage, questRequested ? null : state.path].filter(Boolean).join("\n");
        questRecovery.textContent = "クエストの保存データを確認";
        if (state.ready) retry.textContent = "タイトル再試行";
        repair.hidden = false;
        questRecovery.hidden = false;
        retry.hidden = false;
        return;
      }
      if (state.initialInterrupted) {
        initialAcquisitionPending = false;
        install.textContent = "初回データの取得を再開";
        status.textContent = "初回データの取得が途中です。再開すると取得済みデータを検証します。";
      } else {
        status.textContent = "この端末で初めて起動するには、配布データが必要です。";
      }
      install.hidden = false;
      startInitialAcquisition();
      return;
    }
    if (!navigator.serviceWorker.controller) return offerBootstrapReload();
    const entry = `./builds/${state.fixedBuildId}/index.html`;
    const target = new URL(entry, parent);
    if (firstAcquisition) target.hash = "initial-preparation";
    location.replace(target.href);
  } catch (exception) {
    reportBootFailure("check_active_build", exception);
    status.textContent = exception.message;
    if (forceRecovery && requestedRecovery === "quest" && navigator.serviceWorker?.controller) {
      questRecovery.textContent = "クエストの保存データを確認";
      questRecovery.hidden = false;
    }
    retry.hidden = false;
  }
}

function startInitialAcquisition() {
  if (!initialAcquisitionPending || install.hidden || !navigator.serviceWorker?.controller) return;
  initialAcquisitionPending = false;
  void acquire(false, false, true);
}

async function acquire(repairing, allowPartial = false, startupCheck = false) {
  if (install.disabled) return;
  questInspection = null;
  initialAcquisitionPending = false;
  const download = new AbortController();
  initialDownload = download;
  const signal = download?.signal;
  if (download) {
    installCancel.hidden = false;
    installCancel.disabled = false;
  }
  usePrepared.hidden = true;
  replacement = null;
  replacementApply.hidden = true;
  install.disabled = true;
  repair.disabled = true;
  questRecovery.disabled = true;
  questAction.hidden = true;
  questRetry.hidden = true;
  renderQuestRewards();
  retry.hidden = true;
  status.textContent = repairing ? "使用中の配布目録を確認しています…" : "初回の配布目録を確認しています…";
  progress.removeAttribute("value");
  progress.hidden = false;
  let prepared;
  try {
    const controller = navigator.serviceWorker.controller;
    if (!controller) throw new Error("起動用の Service Worker が準備中です。準備ができたら再試行してください。");
    if (!repairing && initialPrepared?.controller === controller) prepared = initialPrepared.prepared;
    else if (repairing) prepared = await requestBootstrap(controller, "bootstrap-repair-prepare", undefined, signal);
    else {
      status.textContent = "ダウンロードチェック中";
      const timeout = startupCheck ? STARTUP_UPDATE_CHECK_TIMEOUT_MS : null;
      prepared = await requestBootstrap(controller, "bootstrap-prepare", timeout, signal, () => {
        if (!signal.aborted) status.textContent = "初回の配布目録を取得・検証しています…";
      });
    }
    if (!repairing && prepared?.ok) initialPrepared = {controller, prepared};
    signal?.throwIfAborted();
    let result = await acquirePrepared(prepared, repairing, signal, allowPartial);
    if (repairing && !prepared?.replacing && !result.ok && [404, 410].includes(result.httpStatus)) {
      prepared = await requestBootstrap(controller, "bootstrap-replacement-prepare", BOOTSTRAP_RECOVERY_TIMEOUT_MS, signal);
      signal.throwIfAborted();
      result = await acquirePrepared(prepared, repairing, signal);
    }
    signal.throwIfAborted();
    if (!result.ok) {
      initialPrepared = null;
      showAcquisitionFailure(result, prepared);
      return;
    }
    if (result.value?.requiresPartialConfirmation) {
      const {unavailableCount, firstUnavailable} = result.value;
      const reason = firstUnavailable.kind === "missing" ? "配布先にファイルがありません" : "通信に失敗しました";
      install.textContent = "初回データの取得を再試行";
      status.textContent = `共通の起動データを確認しました。未取得の配布ファイルは ${unavailableCount} 件です。` +
        ` 対象の例：${firstUnavailable.path}（${reason}）。該当する機能は取得するまで利用できません。`;
      usePrepared.hidden = false;
      return;
    }
    if (prepared.replacing) {
      replacement = result.value;
      replacementApply.hidden = false;
      status.textContent = `使用中の Build ${replacement.previousId} は修復できません。候補 Build ${replacement.id} の配布データを検証しました。`;
      return;
    }
    initialPrepared = null;
    await boot(false, !repairing && result.value?.complete === true);
  } catch (exception) {
    if (signal?.aborted) {
      if (!repairing) install.textContent = "初回データの取得を再開";
      status.textContent = repairing ? "修復を中止しました。取得済みデータは再開時に検証します。"
        : "初回データの取得を中止しました。取得済みデータは再開時に検証します。";
    } else {
      initialPrepared = null;
      showAcquisitionFailure(exception, prepared);
    }
  } finally {
    initialDownload = null;
    installCancel.hidden = true;
    progress.hidden = true;
    install.disabled = false;
    repair.disabled = false;
    questRecovery.disabled = false;
  }
}

function bootstrapPreparationFailure(prepared) {
  const messages = {
    fixed_build_unavailable:"使用中の Build の固定配布が終了しているため、この世代は修復できません。",
    replacement_build_unavailable:"使用中の Build は修復できません。最新候補の配布目録も確認できませんでした。",
    fixed_build_manifest_conflict:"固定世代の目録が、照合元の目録の SHA-256 と一致しません。",
    manifest_cache_write_unverified:"起動用の配布目録が正しく保存されたことを確認できませんでした。再試行してください。",
    published_build_manifest_request_failed:"公開中の配布目録を取得できませんでした。時間をおいて再試行してください。",
    fixed_build_manifest_request_failed:"固定世代の配布目録を取得できませんでした。時間をおいて再試行してください。",
    invalid_json:"配布目録をJSONとして読み込めませんでした。",
    json_size_limit_exceeded:"配布目録が読み込み上限を超えています。",
    invalid_static_manifest_identity:"配布目録の形式またはBuild IDが不正です。",
    client_build_id_mismatch:"配布目録のBuild IDが検証結果と一致しません。",
    invalid_initial_stage:"中断した初回取得の記録が不正です。",
    active_build_changed:"修復の準備中に使用中のBuildが変更されました。保存状態を確認し直してください。",
    insufficient_storage:"端末の空き容量が不足しています。空き容量を確保してから再試行してください。",
    storage_unavailable:"端末の保存領域を利用できません。このサイトのデータ保存を許可してから再試行してください。",
    startup_manifest_response_timeout:"配布先から応答がありませんでした。接続を確認して再試行してください。",
  };
  return {ok:false, path:prepared?.path ?? "static_manifest.json",
    logContext:prepared?.logContext,
    httpStatus:prepared?.httpStatus,
    diagnostic:prepared?.reason ?? "bootstrap_prepare_unavailable",
    exception:prepared?.exception,
    error:messages[prepared?.reason] ?? "固定世代の配布目録を確認できませんでした。"};
}

function showAcquisitionProgress(signal, task, done, total, bytes) {
  if (signal?.aborted) return;
  const determinate = Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(done) && done >= 0 && done <= total;
  // Percentage = floor(verified files × 100 / total files).
  status.textContent = determinate ? `${task} ${done} / ${total}（${Math.floor(done * 100 / total)}%）` : task;
  const amount = bytes?.expanded ?? bytes?.received;
  if (Number.isSafeInteger(amount) && (amount > 0 || Number.isSafeInteger(bytes.total))) {
    const label = bytes.expanded === undefined ? "今回受信" : "展開済み";
    status.textContent += ` ／ ${label} ${amount.toLocaleString("ja-JP")} バイト`;
    if (Number.isSafeInteger(bytes.total))
      status.textContent += ` ／ 対象 ${bytes.total.toLocaleString("ja-JP")} バイト`;
  }
  if (determinate) {
    progress.max = total;
    progress.value = done;
  } else {
    progress.removeAttribute("value");
  }
}

async function acquirePrepared(prepared, repairing, signal, allowPartial) {
  if (!prepared?.ok || !/^[a-f0-9]{64}$/.test(prepared.hash)) {
    return bootstrapPreparationFailure(prepared);
  }
  const installer = await import(`./__bootstrap_install/${prepared.hash}/data/bootstrap-install.js`);
  signal?.throwIfAborted();
  let action = repairing ? installer.repairInstalledBuild : installer.installFirstBuild;
  if (prepared.replacing) action = installer.prepareReplacementBuild;
  return action({...prepared, signal, allowPartial, progressCanvas:document.querySelector("#boot-progress-scene"),
    onCommitStart() {
      installCancel.disabled = true;
      status.textContent = "検証済みの配布データを確定しています…";
    }, onProgress(task, done, total, bytes) {
      showAcquisitionProgress(signal, task, done, total, bytes);
    },
  });
}

install.addEventListener("click", () => void acquire(false));
usePrepared.addEventListener("click", () => {
  if (!usePrepared.hidden) void acquire(false, true);
});
installCancel.addEventListener("click", () => {
  if (!initialDownload || installCancel.disabled) return;
  installCancel.disabled = true;
  status.textContent = "中止処理中…";
  initialDownload.abort();
});
globalThis.navigator?.serviceWorker?.addEventListener?.("controllerchange", startInitialAcquisition);
repair.addEventListener("click", () => void acquire(true));
replacementApply.addEventListener("click", async () => {
  if (!replacement || replacementApply.disabled) return;
  const candidate = replacement;
  const previousInert = document.body.inert;
  document.body.inert = true;
  replacementApply.disabled = true;
  try {
    status.textContent = "候補 Build の適用条件を確認しています…";
    const applied = await candidate.apply();
    if (!applied.ok) {
      if (applied.kind !== "deferred") reportBootFailure("apply_replacement_build", applied, candidate);
      status.textContent = applied.error;
      return;
    }
    const trial = new URL("./", location.href);
    trial.searchParams.set("client_trial", applied.value);
    location.replace(trial.href);
  } catch (error) {
    reportBootFailure("apply_replacement_build", error, candidate);
    status.textContent = error.message;
  } finally {
    replacementApply.disabled = false;
    document.body.inert = previousInert;
  }
});
async function withQuestRecoveryControls(work) {
  if (questAction.disabled || questRecovery.disabled) return;
  const controls = [questAction, questRetry, questRecovery, retry, install, repair, replacementApply];
  const disabled = controls.map(control => control.disabled);
  for (const control of controls) control.disabled = true;
  try {
    return await work();
  } finally {
    controls.forEach((control, index) => { control.disabled = disabled[index]; });
  }
}

questRecovery.addEventListener("click", () => withQuestRecoveryControls(async () => {
  questAction.hidden = true;
  questRetry.hidden = true;
  renderQuestRewards();
  try {
    const controller = navigator.serviceWorker.controller;
    const prepared = controller && await requestBootstrap(controller, "bootstrap-recovery-prepare");
    if (prepared?.reason === "saved_recovery_update_in_progress") {
      status.textContent = "更新処理中のため保存データを操作できません。更新または更新の復旧が終わってから再試行してください。";
      return;
    }
    if (!prepared?.ok || !/^[a-f0-9]{64}$/.test(prepared.hash))
      throw new Error("保存と互換性のある復旧用 Build を確認できませんでした。");
    const {openBootstrapQuestRecovery} = await import(
      `./__bootstrap_install/${prepared.hash}/data/bootstrap-quest-recovery.js`);
    await showQuestRecovery(await openBootstrapQuestRecovery(prepared));
  } catch (exception) {
    reportBootFailure("open_quest_recovery", exception);
    status.textContent = exception.message;
  }
}));

const assetFiles = document.querySelector("#boot-asset-files");
const assetPicker = document.querySelector("#boot-asset-picker");
const assetFolder = document.querySelector("#boot-asset-folder");
const assetFolderPicker = document.querySelector("#boot-asset-folder-picker");
const assetZip = document.querySelector("#boot-asset-zip");
const assetZipPicker = document.querySelector("#boot-asset-zip-picker");
const assetSave = document.querySelector("#boot-asset-save");
const assetCancel = document.querySelector("#boot-asset-cancel");
const assetStatus = document.querySelector("#boot-asset-status");
const assetResults = document.querySelector("#boot-asset-results");
const assetSummary = document.querySelector("#boot-asset-summary");
const assetDetails = document.querySelector("#boot-asset-details");
const assetFilter = document.querySelector("#boot-asset-filter");
const assetPrev = document.querySelector("#boot-asset-prev");
const assetPage = document.querySelector("#boot-asset-page");
const assetNext = document.querySelector("#boot-asset-next");
const updateSettings = document.querySelector("#boot-update-settings");
const checkUpdate = document.querySelector("#boot-check-update");
checkUpdate?.addEventListener("click", async () => {
  checkUpdate.disabled = true;
  status.textContent = "更新を確認しています…";
  try {
    const {module} = await recoveryAssetModule();
    status.textContent = await module.checkRecoveryUpdates();
  } catch (error) {
    reportBootFailure("check_recovery_updates", error);
    status.textContent = error.message;
  } finally {
    checkUpdate.disabled = false;
  }
});
let recoverySettings;
updateSettings?.addEventListener("toggle", async () => {
  if (!updateSettings.open) return;
  try {
    if (!recoverySettings) {
      const {module} = await recoveryAssetModule();
      recoverySettings = await module.openRecoveryUpdateSettings({
        autoUpdate:document.querySelector("#boot-auto-update"),
        resetAutoUpdate:document.querySelector("#boot-reset-auto-update"),
        allowDictionaryUpdate:document.querySelector("#boot-allow-dictionary-update"),
        operatorStatus:document.querySelector("#boot-operator-policy"),
        assetSettingsStatus:document.querySelector("#boot-update-status"),
      });
    }
    await recoverySettings.load();
  } catch (error) {
    document.querySelector("#boot-update-status").textContent = error.message;
  }
});

async function recoveryAssetModule() {
  const worker = navigator.serviceWorker?.controller;
  const prepared = worker && await requestBootstrap(worker, "bootstrap-recovery-prepare");
  if (!prepared?.ok || !/^[a-f0-9]{64}$/.test(prepared.hash))
    throw new Error("有効な素材辞書と復旧用 Build が必要です。初回データの取得または配布データの修復を行ってください。");
  try {
    const module = await import(`./__bootstrap_install/${prepared.hash}/data/bootstrap-asset-import.js`);
    return {module, assetImportProtocol:prepared.assetImportProtocol};
  } catch (cause) {
    throw Object.assign(new Error("取り込み機能を読み込めません。使用中の Build を修復してください。", {cause}), {
      supportCode:"ASSET_IMPORT_MODULE_UNAVAILABLE", reason:"recovery_module_load_failed",
      logContext:{actual_build_id:prepared.id, manifest_sha256:prepared.hash, path:"data/bootstrap-asset-import.js"},
    });
  }
}

function importFromRecoveryBuild({module, assetImportProtocol}, selection, options) {
  if (typeof module.importRecoveryAssetSelection === "function")
    return module.importRecoveryAssetSelection(selection, options);
  if (assetImportProtocol === 2 && typeof module.importRecoveryAssets === "function")
    return module.importRecoveryAssets(selection, options);
  if (typeof module.importRecoveryAssets === "function" && selection.kind !== "zip" && selection.files) {
    // Older workers omit the capability. Both shipped module signatures can read these inputs.
    const files = Object.assign([...selection.files], {kind:selection.kind, files:selection.files});
    return module.importRecoveryAssets(files, {
      ...options,
      async confirmPlan(entries, validate) {
        return options.confirmPlan(entries, validate ?? (async () => {}));
      },
    });
  }
  throw Object.assign(new Error("使用中の Build はこの取り込み方法に対応していません。素材ファイルを選ぶか、Build を更新してください。"),
    {supportCode:"ASSET_IMPORT_METHOD_UNAVAILABLE", reason:"recovery_import_protocol_unsupported"});
}

const directoryInput = assetFolder && "webkitdirectory" in assetFolder;
const directoryPicker = typeof globalThis.showDirectoryPicker === "function";
const folderAvailable = directoryInput || directoryPicker;
if (assetFolderPicker) {
  assetFolderPicker.disabled = !folderAvailable;
  document.querySelector("#boot-asset-folder-unavailable").hidden = Boolean(folderAvailable);
  assetFolderPicker.addEventListener("click", async () => {
    if (directoryInput) {
      assetFolder.click();
      return;
    }
    try {
      const directory = await window.showDirectoryPicker({mode:"read"});
      await importAssetSelection({kind:"folder", directory});
    } catch (error) {
      if (error.name !== "AbortError") {
        reportBootFailure("select_asset_folder", error);
        assetStatus.textContent = `フォルダーを開けませんでした。 ${error.message}`;
      }
    }
  });
}

assetPicker?.addEventListener("click", () => assetFiles.click());
assetZipPicker?.addEventListener("click", () => assetZip.click());
for (const [kind, input] of [["file", assetFiles], ["folder", assetFolder], ["zip", assetZip]]) {
  input?.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    if (files.length) void importAssetSelection({kind, files});
  });
}

let importingAssets = false;
async function importAssetSelection(selection) {
  if (importingAssets) return;
  importingAssets = true;
  const kind = {file:"ファイル", folder:"フォルダー", zip:"ZIP"}[selection.kind];
  const controller = new AbortController();
  assetCancel.onclick = () => controller.abort();
  assetCancel.hidden = false;
  assetPicker.disabled = assetFolderPicker.disabled = assetZipPicker.disabled = true;
  const retryDisabled = retry.disabled;
  retry.disabled = true;
  renderAssetImportResults([]);
  assetStatus.textContent = `${kind}を選択しました。素材辞書を確認中…`;
  let stage = "load_import_module";
  try {
    const recovery = await recoveryAssetModule();
    stage = "prepare_import";
    let lastProgress = -Infinity;
    let lastTask;
    const entries = await importFromRecoveryBuild(recovery, selection, {signal:controller.signal,
      onProgress(task, done, total) {
        stage = "process_import";
        const now = performance.now();
        if (lastTask === task && done !== total && now - lastProgress < 100) return;
        lastTask = task;
        lastProgress = now;
        assetStatus.textContent = `${kind} ${task} ${done}${total == null ? " 件" : "/" + total}`;
      },
      confirmPlan:(entries, validate) => {
        stage = "confirm_import";
        return confirmAssetSelection(entries, validate, controller.signal);
      },
    });
    stage = "render_import_results";
    renderAssetImportResults(entries);
    const saved = entries.filter(entry => ["new_saved", "overwritten"].includes(entry.status)).length;
    assetStatus.textContent = `${kind}の候補 ${entries.length} 件、保存 ${saved} 件。素材の形式は使用時に確認します。`;
    retry.textContent = "タイトル再試行";
    retry.hidden = false;
  } catch (exception) {
    if (!controller.signal.aborted || exception.name !== "AbortError") {
      reportBootFailure("import_assets", {exception, supportCode:exception.supportCode ?? "ASSET_IMPORT_FAILED",
        diagnostic:exception.reason, assetPath:exception.assetPath,
        logContext:{...exception.logContext, stage:exception.logContext?.stage ?? stage, source:selection.kind}});
      assetStatus.textContent = exception.message;
    } else {
      assetStatus.textContent = "素材の取り込みを中止しました。";
    }
  } finally {
    assetCancel.hidden = true;
    assetCancel.onclick = null;
    assetPicker.disabled = assetZipPicker.disabled = false;
    assetFolderPicker.disabled = !folderAvailable;
    retry.disabled = retryDisabled;
    importingAssets = false;
  }
}

async function confirmAssetSelection(entries, validate, signal) {
  const choices = new Set();
  renderAssetImportResults(entries, choices);
  if (!entries.some(entry => entry.status === "matched" || needsAssetChoice(entry))) return null;
  signal.throwIfAborted();
  assetStatus.textContent = "取り込み件数を確認してください。競合・差し替えはチェックした素材だけを保存します。";
  assetSave.hidden = false;
  try {
    return await new Promise(resolve => {
      signal.addEventListener("abort", () => resolve(null), {once:true});
      assetSave.onclick = async () => {
        assetSave.disabled = true;
        try {
          const selected = new Set(choices);
          await validate(selected);
          resolve(selected);
        } catch (error) {
          if (!signal.aborted) assetStatus.textContent = error.message;
        } finally {
          assetSave.disabled = false;
        }
      };
    });
  } finally {
    assetSave.hidden = true;
    assetSave.onclick = null;
  }
}

function needsAssetChoice(entry) {
  return entry.status === "conflict" || entry.status === "replacement";
}

function renderAssetImportResults(entries, choices = null) {
  const labels = {matched:"保存予定", new_saved:"保存済み", overwritten:"差し替え済み", identical:"同じ内容",
    conflict:"競合のため保全", unmatched:"辞書に未登録", hash_mismatch:"SHA-256 不一致",
    selection_required:"SHA-256 不一致",
    replacement:"既存素材の差し替え", kept:"差し替えず保持", unsupported_extension:"対象外の形式", invalid:"無効なファイル",
    failed:"検証または保存に失敗"};
  const groups = new Map();
  const all = entries.map((entry, index) => ({entry, index}));
  for (const row of all) {
    const {entry} = row;
    if (!groups.has(entry.status)) groups.set(entry.status, []);
    groups.get(entry.status).push(row);
  }
  assetSummary.hidden = assetDetails.hidden = !entries.length;
  assetSummary.textContent = [...groups].map(([status, group]) => `${labels[status] ?? status} ${group.length.toLocaleString()} 件`).join(" / ");
  const filterChoices = choices && entries.some(needsAssetChoice);
  assetDetails.open = Boolean(filterChoices);
  const options = new Map([["all", all], ...groups]);
  if (filterChoices) options.set("selection", all.filter(({entry}) => needsAssetChoice(entry)));
  assetFilter.replaceChildren(...[...options].map(([status, group]) => {
    const option = document.createElement("option");
    option.value = status;
    option.textContent = `${labels[status] ?? (status === "all" ? "すべて" : "確認が必要")} (${group.length.toLocaleString()})`;
    return option;
  }));
  assetFilter.value = filterChoices ? "selection" : "all";
  const pageSize = 50;
  let page = 0;
  function draw() {
    const rows = options.get(assetFilter.value);
    const count = Math.ceil(rows.length / pageSize);
    assetResults.replaceChildren(...rows.slice(page * pageSize, (page + 1) * pageSize)
      .map(({entry, index}) => assetResultRow(entry, index, labels, choices)));
    assetPage.textContent = count ? `${page + 1} / ${count}` : "";
    assetPrev.disabled = page === 0;
    assetNext.disabled = page + 1 >= count;
  }
  assetFilter.onchange = () => { page = 0; draw(); };
  assetPrev.onclick = () => { page--; draw(); };
  assetNext.onclick = () => { page++; draw(); };
  draw();
}

function assetResultRow(entry, index, labels, choices) {
  const item = document.createElement("li");
  const name = entry.name ?? entry.file?.name ?? entry.label?.split(/[/\\]/).at(-1) ?? "";
  let description = `${index + 1}. ${name} — ${labels[entry.status] ?? entry.status}`;
  if (entry.status === "failed") {
    const reason = entry.reasonCode === "ASSET_IMPORT_ZIP_ENTRY_INVALID" ? "ZIP 内の素材のサイズまたは CRC を検証できませんでした。"
      : entry.reasonCode === "ASSET_IMPORT_MANAGED_PATH" ? "Client が管理する領域には保存できません。"
        : "読み込みまたは保存を完了できませんでした。";
    description += ` (${reason})`;
  }
  if (choices && needsAssetChoice(entry)) {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = choices.has(entry);
    checkbox.onchange = () => checkbox.checked ? choices.add(entry) : choices.delete(entry);
    const label = document.createElement("label");
    const size = entry.size ?? entry.file?.size;
    label.append(checkbox, " " + description + (size == null ? "" : ` (${size.toLocaleString()} B)`));
    item.append(label);
  } else {
    item.textContent = description;
  }
  return item;
}

function storyRecoveryEntryMessage(issue) {
  switch (issue) {
    case "unregistered_story_asset":
      return "ストーリーの起動ページが素材辞書に登録されていません。";
    case "unavailable_story_asset":
      return "素材辞書と一致するストーリーの起動ページが保存されていません。";
    case "ambiguous_story_asset":
      return "異なる内容のストーリー起動ページが複数あり、使用するページを特定できません。";
    case "ASSET_LOCAL_HASH_MISMATCH":
      return "保存済みのストーリー起動ページが検証記録と一致しません。";
    case "invalid_story_asset_path":
      return "素材辞書に登録されたストーリーの起動ページの保存先を使用できません。";
    case "STORY_ASSET_STORAGE_PATH_INVALID":
      return "ストーリー用の保存先の構成が正しくありません。";
    case "STORY_ASSET_STORAGE_READ_FAILED":
      return "ストーリー用のファイルを読み込めません。保存領域を確認してください。";
    case "STORY_DICTIONARY_FILE_MISSING":
      return "ストーリー用の素材辞書のファイルが保存されていません。";
    case "STORY_DICTIONARY_FILE_TOO_LARGE":
      return "ストーリー用の素材辞書がサイズ上限を超えています。";
    case "STORY_ISOLATION_UNVERIFIED":
      return "ストーリー閲覧のブラウザー隔離を確認できません。";
    case "story_dictionary_manifest_mismatch":
    case "story_dictionary_file_mismatch":
    case "dictionary_identity_conflict":
    case "dictionary_generation_file_mismatch":
      return "ストーリー用の素材辞書が有効な配布版の検証情報と一致しません。";
    case "invalid_dictionary_manifest_utf8":
    case "invalid_dictionary_utf8":
    case "invalid_json":
    case "invalid_dictionary_json":
    case "invalid_dictionary_object":
    case "invalid_dictionary_entry":
    case "unexpected_dictionary_entry_fields":
    case "invalid_dictionary_hash_group":
    case "invalid_dictionary_path_choice":
    case "invalid_or_duplicate_dictionary_path":
      return "ストーリー用の素材辞書または配布目録の形式が不正です。素材辞書の配布データを修復してください。";
    default:
      return "ストーリーの起動ページを確認できません。素材の取り込み状態を確認してください。";
  }
}

async function showQuestRecovery(recovery, autoReceive = true) {
  const inspection = questInspection = Symbol();
  const stillCurrent = () => questInspection === inspection;
  questAction.hidden = true;
  questRetry.hidden = true;
  questRetry.onclick = null;
  questAction.onclick = null;
  renderQuestRewards();
  const inspected = await recovery.inspect();
  if (!stillCurrent()) return;
  const storyQuestId = inspected.ok ? inspected.value.questId : inspected.questId;
  const storyQuestLabel = Number.isInteger(storyQuestId) ? `Quest ID ${storyQuestId}` : "";
  if (!inspected.ok) {
    if (inspected.code !== "STORAGE_BUSY" && (inspected.exception || inspected.diagnostic || inspected.code))
      reportBootFailure("inspect_quest_recovery", {...inspected, exception:inspected.exception,
        diagnostic:inspected.diagnostic ?? inspected.code});
    if (inspected.kind === "reward_recovery_required") {
      status.textContent = `保存済みの報酬を確認できません。保存データは保持しています。 (${inspected.code}) ${inspected.error}`;
      offerQuestInspectionRetry(recovery, "報酬の保存状態を再確認");
      return;
    }
    const cleanupPending = inspected.kind === "checkpoint_cleanup_pending";
    let retryNotice;
    if (cleanupPending) {
      retryNotice = ["クエスト報酬の受取確認は保存済みです。再開データの後処理を再試行できます。",
        "再開データの後処理を再試行"];
    } else if (inspected.code === "STORAGE_BUSY") {
      retryNotice = ["別のタブでの操作が終わってから、保存状態を確認し直してください。",
        "保存状態の確認を再試行"];
    } else if (inspected.code === "QUEST_RECOVERY_SAVE_CHANGED") {
      retryNotice = ["クエストの保存状態が更新されました。", "保存状態の確認を再試行"];
    } else if (inspected.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED") {
      retryNotice = ["中断したクエスト保存を確認できませんでした。保存データを保持しています。",
        "クエスト保存の復旧を再試行"];
    } else if (inspected.code === "STORY_DEFEAT_DECLINE_RECOVERY_REQUIRED") {
      retryNotice = ["中断したクエスト撤退を確認できませんでした。保存データを保持しています。",
        "クエスト撤退の復旧を再試行"];
    } else if (inspected.storyQuestUnverified && inspected.code === "QUEST_PARTY_INVALID") {
      retryNotice = ["復旧対象のストーリーに使う保存済み編成が不正です。保存データを保持しています。",
        "編成の保存状態を再確認"];
    } else if (inspected.storyQuestUnverified) {
      retryNotice = ["復旧対象のクエストを確認できませんでした。保存データを保持しています。",
        "クエストの確認を再試行"];
    } else if (inspected.diagnostic === "story_viewing_recovery_unverified") {
      retryNotice = ["ストーリーの復旧記録を確認できませんでした。保存データを保持しています。",
        "保存状態の確認を再試行"];
    } else if (inspected.diagnostic === "quest_party_edit_recovery_failed") {
      retryNotice = ["中断したクエスト編成の保存を復旧できませんでした。保存データを保持しています。",
        "編成の保存状態を再確認"];
    }
    if (retryNotice) {
      const [message, label] = retryNotice;
      status.textContent = [inspected.storyQuestUnverified ? storyQuestLabel : "", message, inspected.error]
        .filter(Boolean).join("\n");
      questAction.textContent = label;
      questAction.hidden = false;
      questAction.onclick = () => withQuestRecoveryControls(() => showQuestRecovery(recovery, false));
      return;
    }
    status.textContent = inspected.error;
    if (inspected.kind === "corrupt" || inspected.diagnostic === "quest_recovery_save_unverified")
      offerQuestInspectionRetry(recovery, "保存状態の確認を再試行");
    if (inspected.kind === "corrupt" && inspected.checkpointDigest) {
      questAction.textContent = "再開データの初期化を確認";
      questAction.hidden = false;
      questAction.onclick = () => withQuestRecoveryControls(() =>
        confirmCheckpointReset(recovery, inspected.checkpointDigest, inspected.saveGeneration, stillCurrent));
    }
    return;
  }
  const {kind, result, wave_index: wave, saveGeneration} = inspected.value;
  let action;
  let confirmation;
  let receiveFailure;
  let summary = "クエストの保存状態を確認しました。";
  if (kind === "checkpoint_reset_pending") {
    questAction.textContent = "再開データの初期化を再試行";
    action = () => recovery.resumeCheckpointReset(inspected.value.operationId);
  } else if (kind === "resume_confirmation" || kind === "defeat_confirmation") {
    const retrying = kind === "defeat_confirmation";
    summary = retrying ? `Wave ${wave} の再挑戦データが保存されています。`
      : `Wave ${wave} の開始時点から再開できます。未保存の進行は失われる場合があります。`;
    questAction.textContent = retrying ? "再挑戦を辞退する" : "未完了のクエストを破棄する";
    confirmation = retrying
      ? "再挑戦待ちの保存を削除します。元に戻せません。辞退しますか？"
      : "未完了のクエストの再開データを削除します。元に戻せません。破棄しますか？";
    action = current => recovery.discard(inspected.checkpointDigest, kind, saveGeneration, current);
  } else if (kind === "reward") {
    const received = result.reward_applied === true;
    if (!received && autoReceive) {
      const completed = await recovery.reward(result.quest_run_id, false, null,
        () => stillCurrent() && questAction.hidden && questAction.onclick === null, saveGeneration);
      if (!stillCurrent()) return;
      if (completed.ok) {
        if (completed.value?.questCleanupError) return showQuestRewardCleanupPending(recovery, completed.value);
        return showQuestRecovery(recovery, false);
      }
      receiveFailure = completed;
    }
    summary = received ? "確定済みの報酬は受け取り済みです。" : "受け取り待ちの確定報酬があります。";
    if (received && result.checkpointCleanupError) {
      summary += "\n再開データの削除を完了できませんでした。\n" + result.checkpointCleanupError;
      offerQuestInspectionRetry(recovery, "再開データの後処理を再試行");
    }
    questAction.textContent = received ? "受取済みの報酬を確認する" : "報酬の受取を再試行";
    renderQuestRewards(result);
    action = current => recoverQuestReward(recovery, result.quest_run_id, received, current, saveGeneration);
  } else {
    if (kind === "story_viewing_pending") {
      status.textContent = inspected.value.completed
        ? "閲覧済みのストーリーに対応するクエストの出撃準備が残っています。"
        : "途中のストーリー閲覧が保存されています。";
      if (inspected.value.partyNeedsReview) {
        if (inspected.value.hasPartyAlternatives)
          status.textContent += " 保存された編成は使用できません。出撃時は別の編成を選択してください。";
        else if (inspected.value.completed)
          status.textContent += " 出撃できる編成がありません。クエスト編成を見直してください。";
        else
          status.textContent += " 保存された編成を確認してください。";
      }
      if (inspected.value.entryIssue !== undefined)
        status.textContent += " " + storyRecoveryEntryMessage(inspected.value.entryIssue);
      if (storyQuestLabel) status.textContent = storyQuestLabel + "\n" + status.textContent;
      questAction.textContent = "保存状態の確認を再試行";
      questAction.hidden = false;
      questAction.onclick = () => withQuestRecoveryControls(() => showQuestRecovery(recovery, false));
      return;
    }
    const cleared = "再開・再挑戦・報酬受け取りを待っているクエストはありません。";
    status.textContent = replacement ? `${cleared} 候補Buildの適用条件を再確認できます。` : cleared;
    return;
  }
  status.textContent = summary;
  if (receiveFailure) {
    showQuestActionFailure("apply_quest_recovery", receiveFailure);
    if (receiveFailure.kind === "read_only_recovery") return;
  }
  questAction.hidden = false;
  const current = () => stillCurrent() && questAction.onclick === submit && !questAction.hidden;
  const submit = () => withQuestRecoveryControls(async () => {
    if (!current()) return;
    if (confirmation && !window.confirm(confirmation)) return;
    if (!current()) return;
    const completed = await action(current);
    if (!current()) return;
    if (!completed.ok) {
      showQuestActionFailure("apply_quest_recovery", completed);
      if (completed.kind === "read_only_recovery" || completed.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED") {
        questAction.hidden = true;
        questAction.onclick = null;
      }
      if (completed.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED")
        offerQuestInspectionRetry(recovery, "クエスト保存の復旧を再試行");
    } else if (kind === "reward" && (completed.value?.questCleanupError ||
        (completed.value?.reward_receipt_acknowledged && completed.value.checkpointCleanupError))) {
      questAction.hidden = true;
      questAction.onclick = null;
      showQuestRewardCleanupPending(recovery, completed.value);
    } else await showQuestRecovery(recovery, false);
  });
  questAction.onclick = submit;
}

function showQuestRewardCleanupPending(recovery, result) {
  const saved = result.reward_receipt_acknowledged ? "報酬の受取確認は保存済みです。" : "報酬は受け取り済みです。";
  const cleanup = result.checkpointCleanupError ? "再開データの削除を完了できませんでした。"
    : "保存処理の終了を確認できませんでした。";
  status.textContent = saved + cleanup + "保存状態を再確認してください。";
  renderQuestRewards(result.reward_receipt_acknowledged ? null : result);
  offerQuestInspectionRetry(recovery, "保存状態を再確認");
}

function offerQuestInspectionRetry(recovery, label) {
  questRetry.textContent = label;
  questRetry.hidden = false;
  questRetry.onclick = () => withQuestRecoveryControls(() => showQuestRecovery(recovery, false));
}

function showQuestActionFailure(operation, failure) {
  if (failure.code !== "STORAGE_BUSY" && (failure.exception || failure.diagnostic || failure.code))
    reportBootFailure(operation, {...failure, exception:failure.exception,
      diagnostic:failure.diagnostic ?? failure.reason ?? failure.code});
  const message = failure.reason === "writer_stop_unconfirmed"
    ? "素材を書き込む処理の終了を確認できません。ほかのタブや同じアプリを閉じてから再試行してください。解消しない場合はブラウザーを開き直してください。"
    : failure.kind === "storage_full"
      ? "端末の空き容量が不足しています。空き容量を確保してから再試行してください。"
      : failure.error;
  status.textContent = failure.code ? `${message}（${failure.code}）` : message;
}

function renderQuestRewards(result) {
  questRewards.textContent = "";
  questRewards.hidden = !result;
  if (!result) return;
  const label = ({item_id, count}) => `Item ID ${item_id} × ${count}`;
  const episode = new Map(Object.entries(result.episode_summary ?? {}));
  const savedOrder = Array.isArray(result.episode_participant_order) ? result.episode_participant_order : [];
  const order = new Set([...savedOrder.map(String), ...episode.keys()]);
  const episodeLines = [];
  for (const id of order) {
    const summary = episode.get(id);
    if (summary)
      episodeLines.push(`Character ID ${id} の Episode Pt ${summary.points} ／ EpLv ${summary.level}`);
  }
  if (result.episode_display_issue === "missing_participants")
    episodeLines.push("参加者の保存情報がないため、確定したEpisode Ptのみ表示します。");
  if (result.episode_display_issue === "invalid_participants")
    episodeLines.push("参加者の保存情報に不正な値があるため、確認できたEpisode Ptのみ表示します。");
  if (result.episode_display_issue === "missing_episode_totals")
    episodeLines.push("累計の保存情報がないため、Episode PtとEpLvを表示できません。");
  if (result.episode_display_issue === "invalid_episode_totals")
    episodeLines.push("累計の保存情報に不正な値があるため、確認できたEpisode PtとEpLvのみ表示します。");
  if (result.episode_display_issue === "episode_participant_limit_exceeded")
    episodeLines.push("参加者の保存情報が上限を超えているため、Episode PtとEpLvを表示できません。");
  const lines = [
    ...(result.fixed_rewards ?? []).map(item => `固定報酬 ${label(item)}`),
    ...(result.drops ?? []).map(item => `ドロップ ${label(item)}`),
    ...(result.gold_reward ? [`Gold × ${result.gold_reward.count}`] : []),
    ...episodeLines,
    ...(result.recovery_reductions?.items ?? []).map(({item_id, reduction}) =>
      `容量調整済み Item ID ${item_id} −${reduction}`),
    ...(result.recovery_reductions?.episode ?? []).map(({character_id, reduction}) =>
      `容量調整済み Character ID ${character_id} の Episode Pt −${reduction}`),
  ];
  if (!lines.length) lines.push("報酬明細はありません。");
  if (Number.isInteger(result.quest_id)) lines.unshift(`Quest ID ${result.quest_id}`);
  for (const text of lines) {
    const item = document.createElement("li");
    item.textContent = text;
    questRewards.append(item);
  }
}

async function recoverQuestReward(recovery, runId, received, current, rewardGeneration) {
  const result = await recovery.reward(runId, received, null, current, rewardGeneration);
  if (!current() || received || result.kind !== "capacity") return result;
  const {plan} = result;
  const changes = [
    ...plan.items.map(({item_id, before, reduction}) => `Item ID ${item_id}（残高 ${before}）を ${reduction} 減らす`),
    ...plan.episode.map(({character_id, before, reduction}) =>
      `Character ID ${character_id} の Episode Pt（累計 ${before}）を ${reduction} 減らす`),
  ];
  const confirmation = ["次の数量を減らしてから報酬を受け取ります。この減少は元に戻せません。", ...changes].join("\n");
  if (!window.confirm(confirmation) || !current()) return result;
  return recovery.reward(runId, false, plan, current, rewardGeneration);
}

async function confirmCheckpointReset(recovery, digest, saveGeneration, current) {
  if (!current()) return;
  const preview = await recovery.previewCheckpointReset(digest, saveGeneration);
  if (!current()) return;
  if (!preview.ok) { showQuestActionFailure("preview_checkpoint_reset", preview); return; }
  const [checkpoint] = preview.value.files;
  if (!window.confirm([
    `対象: Quest再開データ（${checkpoint.size} バイト）`,
    "このクエストを再開・再挑戦できなくなります。削除は元に戻せません。",
    "未受取・未確認の報酬がある場合は処理を保留します。",
  ].join("\n")) || !current()) return;
  const result = await recovery.resetCheckpoint(preview.value, current);
  if (!current()) return;
  await showQuestRecovery(recovery);
  if (!result.ok) showQuestActionFailure("reset_checkpoint", result);
}

retry.addEventListener("click", () => {
  if (retryRequiresReload) location.reload();
  else void boot(false);
});
void boot();
