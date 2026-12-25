import {ServerRuntime} from "./api/server-runtime.js";
import {installSettingsPanel} from "./preferences/settings-panel.js";
import {installSceneRetry} from "./scene/runtime/scene-retry.js";
import {installSceneAssetImport} from "./asset-import/asset-import-dialog.js";
import {prepareSceneRuntime} from "./scene/startup/scene-startup.js";
import {prepareStartupBuild} from "./startup/startup-build.js";
import {boundary, fail, ok} from "./shared/io.js";
import {bootstrapRecoveryUrl, fixedBuildScope} from "./shared/distribution-url.js";
import {prepareDistribution} from "./distribution/distribution.js";
import {createStartupManifestRequest} from "./distribution/build/update/client-build-discovery.js";
import {automaticUpdatesEnabled} from "./game-data/dictionary/release/dictionary-update-policy.js";
import {titlePreparation} from "./startup/title-preparation.js";
import {cleanupRetiredScenes} from "./distribution/build/update/client-build-scene-cleanup.js";
import {installStorageWaitUI} from "./storage/storage-wait-ui.js";
import {displayActiveValidationProgress, withActiveValidationProgress} from "./scene/startup/initial-progress-scene.js";
import {installClientBuildUpdate} from "./distribution/build/update/client-build-update.js";
import {recordActiveClientVersion} from "./distribution/build/runtime/client-build-startup.js";
import {reportError, setErrorLogClientIdentity} from "./shared/error-log.js";
import {GameAssets} from "./game-data/catalog/game-assets.js";
import {showMasterDiagnostics} from "./game-data/catalog/game-data-diagnostics.js";
import {checkInitialSceneResourceFiles, checkSavedTitle, initialResourceFailure, prepareStartupGameData} from "./game-data/catalog/startup-game-data.js";
import {installGameplayEntry} from "./scene/runtime/gameplay-entry.js";
import {createStartupProgress, showStartupDistributionStatus, showStartupRecovery} from "./startup/startup-recovery-ui.js";
import {checkGameDataRevision as checkPublishedGameDataRevision} from "./game-data/catalog/game-data-revision.js";
import {createGameDataStatus} from "./game-data/catalog/game-data-status.js";
import {createGameDataPreparation} from "./game-data/catalog/game-data-preparation.js";
import {describeStartupDictionaryFailure, prepareStartupDictionaries, requireStartupDictionarySnapshot} from "./game-data/dictionary/runtime/startup-dictionaries.js";
import {installDictionaryMaintenance} from "./game-data/dictionary/settings/dictionary-maintenance-ui.js";
import {installDictionarySettingsUI} from "./game-data/dictionary/settings/dictionary-settings-ui.js";
import {prepareStartupLocalAssets} from "./startup/startup-local-assets.js";
import {installLocalOperationSession} from "./startup/local-operation-session.js";
import {deletionPolicy, offlineTransaction, verifyLocalOperationSession} from "./storage/offline-store.js";
import {installOfflineEconomyUI} from "./economy/offline-economy-ui.js";
import {createCharacterListScene} from "./economy/character-list-scene.js";
import {sceneImagePool} from "./scene/assets/image-pool.js";
import {createUnitDetailView} from "./economy/unit-detail-view.js";
import {requestInitialOwnership} from "./economy/initial-ownership-view.js";
import {QuestPartyStorage} from "./quest/party/quest-party-storage.js";
import {installQuestPartySceneView} from "./quest/party/quest-party-scene-view.js";
import {installQuestSortieView} from "./quest/admission/quest-sortie-view.js";
import {createQuestRecovery} from "./quest/results/quest-recovery.js";
import {mountQuestRecoveryUI} from "./quest/results/quest-recovery-ui.js";
import {mountQuestResultViews} from "./quest/results/quest-results.js";
import {QuestSelectionView} from "./quest/admission/quest-selection-view.js";
import {QuestStartSettings} from "./quest/admission/quest-start-settings.js";
import {installOfflineQuestEntry} from "./quest/admission/offline-quest-entry.js";
import {prepareQuestAdmissionScene} from "./quest/admission/quest-admission-scene.js";
import {decodeScene} from "./scene/runtime/scene-schema.js";
import {installOfflineItemView} from "./economy/offline-item-view.js";
import {installQuestBattleScene} from "./quest/battle/quest-battle-scene.js";
import {installLocalControllers} from "./quest/local-controllers.js";
import {createOfflineSceneVisit, installHomeRewardGate, installInitialOwnershipGate,
  installOfflineSceneActions} from "./quest/navigation/offline-scene-actions.js";

const message = document.querySelector("#message");
const startupProgressCount = document.querySelector("#startup-progress-count");
const startupProgressBytes = document.querySelector("#startup-progress-bytes");
const startupProgressUI = createStartupProgress({
  message, count: startupProgressCount, byteCount: startupProgressBytes,
});
const {update: startupTask} = startupProgressUI;
const startupErrorContext = document.querySelector("#startup-error-context");
const startupDownloadCancel = document.querySelector("#startup-download-cancel");
const retry = document.querySelector("#retry");
const recovery = document.querySelector("#recovery");
const recoveryDescription = document.querySelector("#recovery-description");
const openSettings = document.querySelector("#open-settings");
const resumeAudio = document.querySelector("#resume-audio");
const assetSettings = document.querySelector("#asset-settings");
let questStartSettings;
const assetSettingsStatus = document.querySelector("#asset-settings-status");
const redownload = document.querySelector("#redownload");
let starting = false;
let reopenStartupPage = false;
let activeView = null;
let activeAudio = null;
let activeRuntime = null;
let assetImportDialog;
let initializedSceneRuntime = null;
let initialOwnershipEvidence = null;
let disposeInitialOwnership = null;
let pendingDispose = null;
let recoveryAssets = null;
const initialAcquisition = location.hash === "#initial-preparation";
const PREPARED_UPDATE_APPROVAL_KEY = "reorsg-prepared-update-approval";
if (initialAcquisition) {
  const initialPreparationUrl = new URL(location.href);
  initialPreparationUrl.hash = "";
  history.replaceState(history.state, "", initialPreparationUrl);
}
let startupDownload = null;
let startupUpdate = null;
let drainingStartup = null;

function stopBackgroundStorageWork() {
  setActiveClientBuild.pauseAutomatic?.();
}

const startupStorageWait = installStorageWaitUI({
  button:document.querySelector("#startup-storage-wait"), cancel:document.querySelector("#startup-storage-wait-cancel"),
  status:document.querySelector("#startup-storage-wait-status"), startup:true,
  beforeWait:stopBackgroundStorageWork, previousWork:() => drainingStartup,
  onWaiting:waiting => {
    retry.disabled = waiting || Boolean(drainingStartup);
    redownload.disabled = waiting || Boolean(drainingStartup) || !window.isSecureContext || !navigator.storage?.getDirectory;
    document.querySelector("#recovery-open-settings").disabled = waiting;
  },
  readyMessage:"保存領域の確認が終わりました。再試行ボタンを押してください。",
});
const sceneStorageWait = installStorageWaitUI({
  button:document.querySelector("#scene-storage-wait"), cancel:document.querySelector("#scene-storage-wait-cancel"),
  status:document.querySelector("#scene-storage-wait-status"), beforeWait:stopBackgroundStorageWork,
  readyMessage:"保存領域の確認が終わりました。元の操作をもう一度行ってください。",
});

export function currentRuntime() { return activeRuntime; }

const questPartyMessages = {
  QUEST_PARTY_NOT_CONFIGURED: "クエストの編成を保存してから開始してください。",
  QUEST_PARTY_CONFLICT: "編成が更新されました。編成を確認してから、もう一度開始してください。",
  QUEST_PARTY_SCHEMA_UNSUPPORTED: "保存したクエストの編成は、このバージョンでは使えない形式です。",
  QUEST_PARTY_MASTER_UNAVAILABLE: "保存した編成を確認するためのゲームデータがそろっていません。",
  QUEST_PARTY_INVALID: "保存したクエストの編成の内容を確認できませんでした。",
};

async function initialize(networkOnly = false, titleRetry = false, manualUpdate = null) {
  if (starting || drainingStartup || startupStorageWait.waiting || assetImportDialog?.busy) return;
  starting = true;
  startupStorageWait.reset();
  setActiveClientBuild.pauseAutomatic?.();
  reopenStartupPage = false;
  setErrorLogClientIdentity(null);
  document.querySelector("#active-client-version").textContent = "バージョン確認中";
  retry.textContent = "タイトルを再試行";
  retry.disabled = false;
  redownload.hidden = false;
  redownload.textContent = "配布データを再ダウンロード";
  document.querySelector("#startup-distribution-status").hidden = true;
  showMasterDiagnostics(document.querySelector("#startup-master-diagnostics"), null);
  const controller = new AbortController();
  startupDownload = controller;
  startupDownloadCancel.hidden = true;
  startupDownloadCancel.disabled = false;
  startupErrorContext.hidden = true;
  startupProgressUI.reset();
  recoveryAssets = null;
  document.querySelector("#startup").hidden = false;
  recovery.hidden = true;
  const normal = !initialAcquisition && !networkOnly && !titleRetry;
  let titlePreparing = false;
  const title = titlePreparation(controller, () => {
    titlePreparing = true;
    startupTask(controller.signal, "タイトル準備中", 0, null);
  });
  if (titleRetry && !initialAcquisition) title.start();
  const reportProgress = (task, completed, total, bytes) => {
    if (!titlePreparing) startupTask(controller.signal, task, completed, total, bytes);
  };
  let closeValidationPreview;
  const work = boundary(async () => {
    controller.signal.throwIfAborted();
    return start(networkOnly, controller.signal, normal, title, reportProgress, titleRetry,
      close => { closeValidationPreview = close; }, manualUpdate);
  })
    .then(result => {
      const outcome = title.check() ?? (result.ok ? result.value : result);
      if (outcome.ok) return outcome;
      return {...outcome, exception:outcome.exception, logContext:{stage:title.currentStage, ...outcome.logContext,
        storage_lock:outcome.exception?.storageLock ?? outcome.logContext?.storage_lock}};
    });
  const outcome = await Promise.race([work, title.timeout]);
  closeValidationPreview?.();
  title.stop();
  startupDownload = null;
  startupDownloadCancel.hidden = true;
  startupProgressUI.finish();
  showStartupDistributionStatus(outcome);
  if (!outcome.ok) {
    reopenStartupPage = outcome.startupCode === "CLIENT_BUILD_MISMATCH";
    retry.disabled = false;
    redownload.hidden = false;
    if (document.body?.inert) document.body.inert = false;
    stopActiveRuntime();
    showStartupRecovery(outcome, {
      signal: controller.signal, startupPhase: startupProgressUI.phase,
      retry, redownload, recoveryDescription, message, startupErrorContext,
    });
    if (outcome.code === "ASSET_LOCAL_MISSING" || outcome.startupCode === "ASSET_LOCAL_MISSING" ||
        outcome.exception?.supportCode === "ASSET_LOCAL_MISSING")
      assetImportDialog?.offerStartup(outcome.path ?? outcome.exception?.assetPath ?? null, outcome.verifyImportedAssets);
    recovery.hidden = false;
    startupStorageWait.offer(outcome);
    if (outcome.startupCode === "TITLE_PREPARE_TIMEOUT") {
      drainingStartup = work;
      retry.disabled = true;
      const redownloadWasDisabled = redownload.disabled;
      redownload.disabled = true;
      const description = recoveryDescription.textContent;
      recoveryDescription.textContent = "前の起動処理が停止するまでお待ちください。";
      void work.then(() => {
        if (drainingStartup !== work) return;
        drainingStartup = null;
        retry.disabled = startupStorageWait.waiting;
        redownload.disabled = startupStorageWait.waiting || redownloadWasDisabled;
        recoveryDescription.textContent = description;
      });
    }
  }
  starting = false;
}

const operationSession = installLocalOperationSession(document.querySelector("#local-operation-session"), () => {
  startupDownload?.abort();
  settingsPanel.discardAudioDraft();
  if (assetSettings.open) assetSettings.close();
  stopActiveRuntime();
});

function stopActiveRuntime() {
  sceneStorageWait.reset();
  assetImportDialog?.invalidate();
  disposeInitialOwnership?.();
  disposeInitialOwnership = null;
  initialOwnershipEvidence?.close();
  initialOwnershipEvidence = null;
  activeRuntime?.server?.destroy();
  const dispose = pendingDispose ?? activeRuntime?.disposeLocalControllers;
  dispose?.();
  pendingDispose = null;
  activeRuntime = null;
  initializedSceneRuntime?.release();
  initializedSceneRuntime = null;
  activeView?.destroy();
  activeView = null;
  activeAudio?.destroy();
  activeAudio = null;
  resumeAudio.hidden = true;
}

function openBuildRecovery(target) {
  starting = true;
  try {
    stopActiveRuntime();
    location.replace(target.href);
  } catch (error) {
    starting = false;
    void initialize(false, false, "resume");
    throw error;
  }
}

const setActiveClientBuild = installClientBuildUpdate(
  () => !starting && !drainingStartup && !dictionaryMaintenance.applying && !settingsBusy() && (!activeRuntime ||
    (!activeRuntime.loading && ["title", "user/home"].includes(activeRuntime.active?.scene) &&
      activeRuntime.server?.session.state.kind === "guest")),
  stopActiveRuntime,
  release => dictionaryMaintenance.offerRelease(release),
  () => starting || Boolean(drainingStartup) || startupStorageWait.waiting || sceneStorageWait.waiting,
  {check() {
    if (starting || settingsBusy()) return;
    if (assetSettings.open) assetSettings.close();
    void initialize(false, false, "build");
  }, openRecovery:openBuildRecovery, applyStored({candidate, active}) {
    const target = bootstrapRecoveryUrl();
    // Bootstrap consumes the user's explicit approval once, after the game document has unloaded.
    try {
      sessionStorage.setItem(PREPARED_UPDATE_APPROVAL_KEY, JSON.stringify({
        id:candidate.id, hash:candidate.manifestHash, previousId:active.id,
        previousHash:active.manifestHash, activeRevision:active.active_revision,
      }));
      target.searchParams.set("apply_prepared", candidate.manifestHash);
    } catch { /* The recovery screen still offers the existing explicit apply button. */ }
    openBuildRecovery(target);
  }, beginApply() {
    if (starting || settingsBusy()) return null;
    if (assetSettings.open) assetSettings.close();
    starting = true;
    stopActiveRuntime();
    document.querySelector("#startup").hidden = false;
    recovery.hidden = true;
    startupProgressUI.reset();
    const controller = new AbortController();
    startupTask(controller.signal, "Clientの更新を適用しています…", 0, null);
    return {
      progress:(task, complete, total) => startupTask(controller.signal, task, complete, total),
      canApply:() => starting && !activeRuntime && !settingsBusy(),
      finish() { starting = false; return initialize(false, false, "resume"); },
    };
  }});

async function start(networkOnly, signal, normal, title, reportProgress, titleRetry, registerPreview, manualUpdate) {
  // Returning from settings must stop the old Scene before storage or network reads yield.
  stopActiveRuntime();
  const waitForStorage = titleRetry && !initialAcquisition;
  title.setStage("prepare_startup_build");
  const preparedBuild = await prepareStartupBuild(() => {
    signal.throwIfAborted();
    if (navigator.locks && navigator.storage?.getDirectory)
      questStartSettings ??= new QuestStartSettings(document.querySelector("#quest-start-settings"));
  }, signal, waitForStorage);
  signal.throwIfAborted();
  if (!preparedBuild.ok) return preparedBuild;
  const {wasm, pageId, interrupted, validateDistributionSources} = preparedBuild.value;
  let {versioned} = preparedBuild.value;
  setActiveClientBuild(versioned, null, interrupted);
  if (interrupted) recordActiveClientVersion(versioned.id, "", interrupted);
  const acquiredOperation = await operationSession.acquire(signal, async () => {
    const local = await prepareStartupLocalAssets(signal, waitForStorage);
    if (!local.ok) return local;
    const interruptedQuest = await offlineTransaction(state => ({answer:state?.quest_entry_pending != null || state?.story_defeat_decline_pending != null}), false);
    if (interruptedQuest) {
      const {readQuestRecovery} = await import("./quest/storage/quest-storage.js");
      const result = await readQuestRecovery();
      if (!result.ok) return result;
    }
    return local;
  });
  signal.throwIfAborted();
  if (!acquiredOperation.ok) return acquiredOperation;
  const readStartupSave = () => boundary(() => offlineTransaction((state, control) => ({
    answer:{control, firstConnection:state?.progress_initialized !== true},
  }), false, {initialOwnershipRecovery:true}));
  const beforeRecovery = await readStartupSave();
  signal.throwIfAborted();
  const fullInitialPreparation = initialAcquisition && beforeRecovery.ok && beforeRecovery.value.firstConnection;
  if (!fullInitialPreparation && titleRetry) title.start();
  const checkAtStartup = normal && !manualUpdate && await automaticUpdatesEnabled();
  signal.throwIfAborted();
  const request = checkAtStartup ? createStartupManifestRequest() : null;
  if (request || manualUpdate === "build" || manualUpdate === "dictionary") {
    dictionaryMaintenance.clearPending();
    const update = new AbortController();
    startupUpdate = update;
    const abortUpdate = () => update.abort(signal.reason);
    signal.addEventListener("abort", abortUpdate, {once:true});
    update.signal.addEventListener("abort", () => request?.cancel(), {once:true});
    startupDownloadCancel.hidden = false;
    reportProgress("ダウンロードチェック中", 0, null);
    try {
      if (request || manualUpdate === "build") {
        if (request) void request.ready.then(() => {
          if (!update.signal.aborted) reportProgress("更新候補を確認中", 0, null);
        });
        await setActiveClientBuild.prepareStartup(request, manualUpdate === "build", reportProgress, update.signal);
      }
      if (!update.signal.aborted && (manualUpdate === "dictionary" ||
          manualUpdate !== "build" && dictionaryMaintenance.hasPending)) {
        const attempt = await boundary(() => withActiveValidationProgress({wasm, build:versioned,
          canvas:document.querySelector("#startup-validation-scene"), signal:update.signal, onProgress:reportProgress,
          onError:(detail, code, exception) => reportError(code ?? "UPDATE_PROGRESS_SCENE_UNAVAILABLE", {
            component:"distribution", operation:"display_dictionary_progress", detail, exception,
          }),
        }, onProgress => dictionaryMaintenance.prepareStartup({
          manual:manualUpdate === "dictionary", signal:update.signal, onProgress,
        })));
        const result = attempt.ok ? attempt.value : attempt;
        if (result && !result.ok && (!update.signal.aborted || result.exception?.name !== "AbortError") &&
            (result.kind !== "deferred" || result.logContext?.stage === "verify_build_dictionary_compatibility")) reportError("ASSET_DICTIONARY_UPDATE_FAILED", {
          component:"distribution", operation:"prepare_startup_dictionary", exception:result.exception,
          detail:{...result.logContext, path:result.path, diagnostic:result.diagnostic},
        });
        if (result) {
          const refreshed = await prepareStartupBuild(() => {}, signal, true);
          if (!refreshed.ok) return refreshed;
          versioned = refreshed.value.versioned;
          setActiveClientBuild(versioned);
        }
      }
    } finally {
      request?.cancel();
      signal.removeEventListener("abort", abortUpdate);
      startupUpdate = null;
      startupDownloadCancel.hidden = true;
      startupDownloadCancel.disabled = false;
    }
  }
  signal.throwIfAborted();
  if (!titleRetry) {
    reportProgress("旧配布データを確認中", 0, null);
    const cleanup = await boundary(() => cleanupRetiredScenes(signal));
    if (!cleanup.ok && !signal.aborted && cleanup.exception?.supportCode !== "STORAGE_BUSY")
      reportError("RETIRED_SCENE_CLEANUP_FAILED", {component:"distribution", operation:"cleanup_retired_scenes", exception:cleanup.exception});
  }
  signal.throwIfAborted();
  if (!fullInitialPreparation && !networkOnly) title.start();
  title.setStage("prepare_local_recovery");
  const localRecovery = acquiredOperation.value ? ok(acquiredOperation.value) : await prepareStartupLocalAssets(signal, waitForStorage);
  signal.throwIfAborted();
  if (!localRecovery.ok) return localRecovery;
  recoveryAssets = localRecovery.value;
  const savedDeletion = await readStartupSave();
  signal.throwIfAborted();
  if (!savedDeletion.ok) return {...savedDeletion, exception:savedDeletion.exception,
    startupCode:"STARTUP_SAVE_READ_FAILED",
    startupMessage:"保存済みの進行を確認できませんでした。起動を再試行してください。"};
  const {firstConnection, control:{pending:pendingDeletion}} = savedDeletion.value;
  let validationPreview;
  if (fullInitialPreparation || networkOnly) {
    const preview = await boundary(async () => {
      const scope = (await navigator.serviceWorker.getRegistration())?.scope;
      if (!scope) return fail("配信範囲を確認できませんでした。");
      return displayActiveValidationProgress(wasm, versioned, scope,
        document.querySelector("#startup-validation-scene"), signal,
        (detail, code, exception) => reportError(code ?? "INITIAL_PROGRESS_SCENE_UNAVAILABLE", {
          component:"game_data", operation:"display_initial_progress", detail, exception,
        }));
    });
    if (preview.ok && preview.value.ok) {
      validationPreview = preview.value.value;
      registerPreview(validationPreview);
    }
  }
  title.setStage("wait_distribution_storage");
  const distribution = await prepareDistribution({networkOnly,
    fullValidation:fullInitialPreparation,
    signal,
    activeBuild:versioned,
    clientBuildId: document.querySelector('meta[name="client-build-id"]')?.content || null,
    validateCandidate: validateDistributionSources,
    onProgress:(task, complete, total, bytes) => {
      title.setStage("prepare_distribution");
      reportProgress(task, complete, total, bytes);
      validationPreview?.updateProgress?.(complete, total);
    },
  });
  signal.throwIfAborted();
  if (!distribution.ok) return distribution;
  const {clientVersion} = distribution.value;
  recordActiveClientVersion(versioned.id, clientVersion);
  document.querySelector("#active-client-version").textContent = `バージョン ${clientVersion}`;
  const activeBuild = {
    id: pageId,
    manifestHash: distribution.value.version,
    cacheName:versioned?.cacheName,
    active_revision:versioned?.active_revision,
  };
  const {runtimeConfig: config, sceneIndex, gameAssetsSource: source} = distribution.value;
  title.setPath(sceneIndex.scenes.find(entry => entry.scene_name === "title")?.path);
  signal.throwIfAborted();
  if (!pendingDeletion) {
    title.setStage("prepare_startup_dictionaries");
    const prepared = await prepareStartupDictionaries({
      sceneAssets: recoveryAssets, source, metadata: distribution.value.gameAssetsMetadata,
      activeBuild:versioned, networkOnly, signal,
      onCancelable: () => { if (!signal.aborted) startupDownloadCancel.hidden = false; },
      onDownload: () => reportProgress("素材辞書を取得して検証しています…", 0, null),
      onProgress: reportProgress,
    });
    if (!prepared.ok) return prepared;
  }
  signal.throwIfAborted();
  if (config.entry_scene !== "title")
    return {...fail("The startup scene is not title"),
      startupCode: "STARTUP_SCENE_INVALID",
      startupMessage: "起動用の画面設定に問題があります。ゲームデータを再ダウンロードしてください。"};
  const gameAssets = new GameAssets(wasm, source, distribution.value.version,
    () => activeRuntime?.server?.session.state.player_id ?? null, distribution.value.gameAssetsMetadata, versioned, recoveryAssets);
  title.setStage("prepare_startup_game_data");
  const gameDataOptions = {
    gameAssets, files: distribution.value.files, readScene: (name, readSignal) => distribution.value.readScene(name, readSignal),
    sceneIndex, activeBuild:versioned, wasm, recoveryAssets, hasSource: source !== null, networkOnly, pendingDeletion,
    firstConnection:firstConnection && fullInitialPreparation,
    distributionPublication:distribution.value.publication, distributionFailures:distribution.value.publicationFailures,
    verifyDistributionPublication:distribution.value.verifyPublication,
    signal, startupDownloadCancel,
    onProgress:(task, complete, total, bytes) => {
      if (firstConnection) startupTask(signal, task, complete, total, bytes);
      else reportProgress(task, complete, total, bytes);
      const fileProgress = ["保存済みゲームデータを検証中", "保存済みの配布ファイルを再検証中"].includes(task);
      validationPreview?.updateProgress?.(fileProgress ? complete : null, fileProgress ? total : null);
    },
  };
  const preparedGameData = await prepareStartupGameData(gameDataOptions);
  signal.throwIfAborted();
  if (!preparedGameData.ok) {
    validationPreview?.();
    const assets = recoveryAssets;
    const readScene = (name, readSignal) => distribution.value.readScene(name, readSignal);
    const verifyImportedAssets = async (verifySignal, onProgress) => {
      if (firstConnection) return checkInitialSceneResourceFiles(sceneIndex, distribution.value.files, readScene, assets,
        verifySignal, (done, total) => onProgress("初回起動に必要な素材を再確認中", done, total));
      onProgress("タイトル素材を再確認中", 0, 1);
      const checked = await checkSavedTitle(readScene, wasm, assets, verifySignal);
      if (checked.ok) onProgress("タイトル素材を再確認中", 1, 1);
      return checked;
    };
    return {...preparedGameData, verifyImportedAssets};
  }
  const initiallyPrepared = preparedGameData.value;
  const initialResources = preparedGameData.initialResources;
  initialOwnershipEvidence = initialResources;
  if (request) await request.ready;
  if (initialResources) {
    const attempt = await boundary(() => initialResources.verify());
    const verified = attempt.ok ? attempt.value : attempt;
    if (!verified.ok) {
      validationPreview?.();
      return initialResourceFailure(verified);
    }
  }
  validationPreview?.();
  signal.throwIfAborted();
  title.start();
  signal.throwIfAborted();
  title.setStage("prepare_scene_runtime");
  const sceneSetup = await prepareSceneRuntime(wasm, distribution.value, {
    signal,
    onStorageWait:sceneStorageWait.offer,
    closeStorageWait:sceneStorageWait.reset,
    createAssets:({audioDecoder}) => {
      recoveryAssets.audioDecoder = audioDecoder;
      return recoveryAssets;
    },
    onMissingAsset:path => assetImportDialog?.offer(path),
    onAudio: audio => {
      activeAudio = audio;
      if (audio) audio.onPermissionChange = pending => {
        if (activeAudio === audio) resumeAudio.hidden = !pending;
      };
    },
    onView: view => { activeView = view; },
  });
  signal.throwIfAborted();
  if (!sceneSetup.ok) return sceneSetup;
  const {runtime, view, audio, sceneAssets, questSceneTransition, sceneErrors, showError, showSceneError} = sceneSetup.value;
  const verifySceneOperation = async activity => {
    return verifyLocalOperationSession(activity);
  };
  runtime.operationAdmission = () => verifySceneOperation(true);
  runtime.operationCheck = () => verifySceneOperation(false);
  initializedSceneRuntime = runtime;
  title.setStage("prepare_title_settings");
  await settingsPanel.loadAudio(audio);
  signal.throwIfAborted();
  if (!pendingDeletion) {
    title.setStage("prepare_title_dictionaries");
    const dictionaries = await boundary(() => requireStartupDictionarySnapshot(sceneAssets, signal, versioned, true));
    signal.throwIfAborted();
    if (!dictionaries.ok) return Object.assign(describeStartupDictionaryFailure(dictionaries), {
      logContext:{stage:"prepare_title_dictionaries"},
    });
    signal.throwIfAborted();
  }
  runtime.gameAssets = gameAssets;
  runtime.questParty = new QuestPartyStorage(text => runtime.gameAssets.validateQuestParty(text),
    () => runtime.gameAssets.questCatalogRevision,
    (...args) => runtime.gameAssets.validateSavedQuestParties(...args),
    (...args) => runtime.gameAssets.validateQuestPartyChanges(...args),
    (...args) => runtime.gameAssets.projectSavedQuestPlacement(...args),
    (...args) => runtime.gameAssets.validateQuestPlacementChanges(...args),
    (...args) => runtime.gameAssets.prepareQuestPlacementAndEquipment(...args));
  installGameplayEntry(view, sceneAssets, gameAssets, () => runtime.server?.session);
  const isCurrentRuntime = () => activeRuntime === runtime;
  const sceneVersion = distribution.value.version;
  const checkGameplay = view.checkEntry;
  let storyEpisodes = null;
  const storyList = document.querySelector("#offline-story-list");
  const sortieView = installQuestSortieView(runtime, view, {gameAssets, sceneAssets, sceneVersion, signal, isCurrentRuntime, showError});
  const unitDetails = createUnitDetailView(runtime, {gameAssets, sceneAssets, sceneVersion, isCurrentRuntime, showError});
  view.readQuestRouteProgress = () => runtime.gameAssets.questRouteProgress();
  view.checkEntry = async (name, signal) => {
    if (name !== "title") {
      const featureKinds = [];
      const questKinds = ["quest_json", "quest_routes_json", "character_quest_display_json", "skill_quest_display_json"];
      if (name.startsWith("quest/") || name.startsWith("memorial/") || name === "select_party")
        featureKinds.push(...questKinds);
      if (name.startsWith("gacha/")) featureKinds.push("gacha_json");
      if (name === "user/home") {
        const {readQuestRecovery} = await import("./quest/storage/quest-storage.js");
        const recovery = await readQuestRecovery({includeStory:true});
        if (recovery.ok && recovery.value.kind !== "home") featureKinds.push(...questKinds);
      }
      const prepared = await gameAssets.prepare({featureKinds, signal});
      signal?.throwIfAborted();
      if (!prepared.featurePrepared) return prepared;
      runtime.setGachaAction(gameAssets.gachaButtonNames(), activation => economyUI.drawFromScene(activation.name));
      if (featureKinds.includes("quest_json")) questSelection.refresh(gameAssets.questEntries,
        typeof prepareQuestBattle === "function", gameAssets.questCatalogRevision);
    }
    const ready = await checkGameplay(name, signal);
    if (!ready.ok) return ready;
    if (name === "memorial/top") {
      const episodes = await gameAssets.unlockedStoryEpisodes();
      signal?.throwIfAborted();
      if (!episodes.ok) return episodes;
      storyEpisodes = episodes.value;
      return ready;
    }
    if (name === "quest/assist_select") return sortieView.checkEntry(ready);
    if (name === "unit_detail") return unitDetails.checkEntry(signal);
    if (name !== "quest/quest_select") return ready;
    const routes = runtime.gameAssets.questRoutes();
    if (!routes.ok) return {...routes, code:"QUEST_ROUTE_DICTIONARY_UNAVAILABLE"};
    const progress = await runtime.gameAssets.questRouteProgress();
    signal?.throwIfAborted();
    if (!progress.ok) return progress;
    const saved = await (runtime.readSortieReturnPlacement?.() ?? runtime.questParty.readPlacementAvailability());
    signal?.throwIfAborted();
    if (!saved.ok) return {...saved, userMessage:questPartyMessages[saved.code],
      logContext:{...saved.logContext, stage:"verify_saved_quest_party"}};
    return saved.value?.available_ids.length ? ready :
      {...fail("使用できる保存パーティがありません。編成を確認してください。"), code:"QUEST_PARTY_NOT_CONFIGURED",
        userMessage:questPartyMessages.QUEST_PARTY_NOT_CONFIGURED, logContext:{stage:"verify_saved_quest_party"}};
  };
  const repairResultScene = () => distribution.value.repairScene("quest/quest_result", (bytes, name) =>
    decodeScene(wasm, bytes, name, {fatal:true}));
  const localControllers = installLocalControllers(runtime, view, audio, showError, {
    openSettings, assetSettings, repairResultScene,
    verifyForeground:async () => {
      await verifyLocalOperationSession();
      const control = await offlineTransaction((_state, control) => ({answer:control}), false, {initialOwnershipRecovery:true});
      if (activeRuntime !== runtime) return false;
      if (control.generation !== savedDeletion.value.control.generation || control.pending !== null) {
        location.reload();
        return false;
      }
      deletionPolicy("guard", control, savedDeletion.value.control.generation);
      return true;
    },
    beforeSettingsManagement:() => {
      if (settingsBusy()) return false;
      settingsPanel.discardAudioDraft();
    },
  });
  const {deletionUI} = localControllers;
  pendingDispose = runtime.disposeLocalControllers;
  const dataRetry = document.querySelector("#game-data-retry");
  const dataStatus = createGameDataStatus({
    dataRetry, current: isCurrentRuntime, source,
    checkGameDataRevision: () => checkGameDataRevision(), redownload: () => prepareGameData(true),
  });
  const sceneCards = view.characterList = createCharacterListScene(view, {
    showError,
    readCard: (id, awakenings, signal) => gameAssets.acquireCharacterListIcon(id, awakenings, sceneAssets, sceneImagePool(view, sceneAssets), signal),
    readFallback: signal => gameAssets.readCharacterFallbackImage({signal}),
    readInitialRecords: async signal => {
      await gameAssets.normalizeInitialInventory();
      signal?.throwIfAborted();
      return gameAssets.ownedList({include_card_marks:true}, sceneAssets);
    },
    initialOffset: () => economyUI.initialListOffset(),
    select: selection => unitDetails.select(selection),
  });
  const economyUI = installOfflineEconomyUI(runtime, {
    current: isCurrentRuntime, showError, sceneCards,
    readOwnedList: options => gameAssets.ownedList({...options, include_card_marks:true}, sceneAssets),
    prepareInventoryRead: () => gameAssets.normalizeInitialInventory(),
    repairGameData: redownload => {
      if (dataRetry.disabled) return fail("ゲームデータを確認中です。");
      return redownload ? prepareGameData(true, undefined, ["gacha_json"]) : checkGameDataRevision();
    },
  });
  const {refreshOfflineEconomy} = economyUI;
  const {getHomeVisit, installCommit} = createOfflineSceneVisit();
  let prepareQuestBattle = null;
  const questRecoveryUI = mountQuestRecoveryUI(runtime, {
    getBattleEntry: () => prepareQuestBattle,
  });
  const {showQuestRecovery} = questRecoveryUI;
  const checkGameDataRevision = () => checkPublishedGameDataRevision(activeBuild);
  const {enterQuestScene, runAdmission} = prepareQuestAdmissionScene(runtime, view, sceneAssets,
    {sceneVersion, questSceneTransition, showError});
  const returnToQuestSelect = () => runtime.transition("quest/quest_select", sceneVersion, sceneAssets.dictionaryGenerationId);
  const openQuestStartupRecovery = () => {
    if (!isCurrentRuntime()) return fail("画面が変更されました。");
    const target = bootstrapRecoveryUrl(location.href, "quest");
    stopActiveRuntime();
    location.replace(target.href);
    return ok(null);
  };
  runtime.returnForQuestRecovery = name => view.renderer.restoreFailed ? openQuestStartupRecovery()
    : runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId);
  const itemIcon = (element, id) => sceneAssets.prependItemIcon(element, runtime.gameAssets.offlineItemIconFilename(id));
  const itemView = installOfflineItemView(runtime, {current:isCurrentRuntime, itemIcon});
  installHomeRewardGate(view, runtime);
  installInitialOwnershipGate(view, runtime);
  const questSelection = new QuestSelectionView(document.querySelector("#offline-quest-selection"),
    (id, revision) => runRepairableSceneAction(() => {
      const routes = gameAssets.questRoutes();
      if (!routes.ok) return routes;
      const keys = Object.keys(routes.value).filter(key => routes.value[key] === id);
      if (revision !== gameAssets.questCatalogRevision || keys.length !== 1) return fail("クエストを選び直してください。");
      return runtime.openOfflineAssistSelection(keys[0], id);
    }),
    checkGameDataRevision,
    () => dataRetry.disabled ? fail("ゲームデータを確認中です。")
      : prepareGameData(true, undefined, ["quest_json"]));
  const partyView = installQuestPartySceneView(runtime, view, () => economyUI.canLeave());
  const canLeaveSortie = view.canTransition;
  view.canTransition = (name, authorization) => {
    if (sortieView.blocksTransition())
      return fail("出撃選択の操作を完了するか、キャンセルしてください。");
    return canLeaveSortie(name, authorization);
  };
  runtime.registerQuestBattleEntry = prepare => {
    if (typeof prepare !== "function") return fail("クエストの戦闘画面を準備できません。");
    prepareQuestBattle = prepare;
    questSelection.refresh(runtime.gameAssets.questEntries, true, runtime.gameAssets.questCatalogRevision);
    if (getHomeVisit()) showQuestRecovery(runtime.questRecovery);
    return ok(null);
  };
  installQuestBattleScene(runtime, {
    sceneIndex,
    enterScene: (name, authorization = questSceneTransition, stage) =>
      runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId, authorization, stage),
    currentScene: () => activeRuntime === runtime ? runtime.active : null,
  });
  const enterQuest = installOfflineQuestEntry(runtime, {
    partyView,
    current: isCurrentRuntime,
    getHomeVisit,
    getGeneration: () => sceneAssets.dictionaryGenerationId,
    checkReady: (name, generation, signal) => runtime.checkReady(name, sceneVersion, generation, signal),
    getBattleEntry: () => prepareQuestBattle,
    returnSortieHome: () => runtime.transition("user/home", sceneVersion, sceneAssets.dictionaryGenerationId),
    openQuestStartupRecovery,
    questPartyMessages, sceneErrors, showError, runAdmission,
  });
  installOfflineSceneActions(runtime, {
    current: isCurrentRuntime,
    questSceneTransition,
    enterQuestScene: name => enterQuestScene(name),
    checkReady: name => runtime.checkReady(name, sceneVersion, sceneAssets.dictionaryGenerationId),
    partyView,
    closeResult: continueTransition => rewardView.visible
      ? rewardView.close(continueTransition) : defeatView.close(continueTransition),
    retryQuest: continueTransition => defeatView.chooseRetry(continueTransition),
  });
  const {restoreQuest, verifyQuestResume, clearCandidate} = createQuestRecovery(runtime, {
    current: isCurrentRuntime, getHomeVisit, showQuestRecovery, showError,
  });
  const prepareGameData = createGameDataPreparation(runtime, {
    dataRetry, dataStatus, current: isCurrentRuntime, verifyQuestResume,
    refreshQuestSelection: () => questSelection.refresh(runtime.gameAssets.questEntries,
      typeof prepareQuestBattle === "function", runtime.gameAssets.questCatalogRevision),
    refreshRewardItems: () => { rewardView.refreshItems(); void itemView.refresh(); },
    refreshOfflineEconomy, questPartyMessages, showError,
  });
  const {rewardView, defeatView, isEnteringDefeatRetry} = mountQuestResultViews(runtime, {
    current:isCurrentRuntime, getHomeVisit, returnToQuestSelect, restoreQuest,
    returnHome:() => runtime.returnForQuestRecovery("user/home"),
    refreshGameData:() => prepareGameData(false), enterQuestScene, questSceneTransition, runAdmission,
    itemIcon,
  });
  const disposeLocal = runtime.disposeLocalControllers;
  runtime.disposeLocalControllers = () => {
    clearCandidate();
    void boundary(() => runtime.disposeOfflineQuestSortie()).then(result => {
      if (!result.ok) reportError("QUEST_SORTIE_LEASE_RELEASE_FAILED", {component:"quest", operation:"dispose_sortie",
        exception:result.exception});
    });
    questRecoveryUI.dispose();
    economyUI.dispose();
    itemView.dispose();
    rewardView.destroy();
    defeatView.destroy();
    partyView.close();
    questSelection.close();
    disposeLocal();
  };
  pendingDispose = runtime.disposeLocalControllers;
  let initialModePending = false;
  const commitEconomyScene = view.onCommit;
  view.onCommit = name => {
    sceneStorageWait.reset();
    commitEconomyScene(name);
    document.querySelector("#open-initial-ownership").hidden = !initialModePending || name !== "title";
    economyUI.setScene(name);
    itemView.setScene(name);
    storyList.hidden = name !== "memorial/top" || storyEpisodes === null;
    const episodes = storyList.querySelector("ol");
    episodes.replaceChildren();
    if (!storyList.hidden) {
      for (const episode of storyEpisodes) {
        const item = document.createElement("li");
        item.textContent = `Quest ID ${episode.quest_id}・${episode.read ? "既読" : "未読"}`;
        episodes.append(item);
      }
    } else storyEpisodes = null;
    sortieView.commit(name);
    unitDetails.commit(name);
  };
  installCommit(view, {
    partyView, questSelection,
    showQuestSelection: () => questSelection.close(),
    clearCandidate, showQuestRecovery, rewardView, defeatView, isEnteringDefeatRetry,
    restoreQuest, verifyQuestResume,
  });
  questRecoveryUI.installActions({
    current: isCurrentRuntime, getHomeVisit,
    restoreQuest, checkGameDataRevision, prepareGameData, showError, repairResultScene, openQuestStartupRecovery,
    enterQuest:(...args) => runRepairableSceneAction(() => enterQuest(...args)),
  });
  const runRepairableSceneAction = installSceneRetry(view, {
    runtime, distribution: distribution.value, sceneVersion, sceneAssets, wasm,
    current: isCurrentRuntime, showError, showSceneError,
    clearAssetImport:() => assetImportDialog?.offer(undefined),
  });
  if(pendingDeletion){
    // Recovery must remain reachable even when a removed title asset cannot be prepared.
    runtime.server=new ServerRuntime(wasm,config);activeRuntime=runtime;
    deletionUI.setScene("title");document.querySelector("#startup").hidden=true;
    await deletionUI.open();pendingDispose=null;return ok(runtime);
  }
  const indexed = await runtime.setIndex(sceneIndex);
  signal.throwIfAborted();
  if (!indexed.ok) return {...indexed, code: "SCENE_INDEX_INVALID"};
  runtime.setGachaAction(gameAssets.gachaButtonNames(), activation => economyUI.drawFromScene(activation.name));
  const bound = await runtime.registerOfflineSceneActions({});
  signal.throwIfAborted();
  if (!bound.ok) return {...bound, code:"SCENE_ACTION_BINDINGS_INVALID"};
  title.setStage("draw_title");
  const entered = await runtime.transition("title", sceneVersion, sceneAssets.dictionaryGenerationId ?? 0, undefined, title.stage);
  if (!entered.ok) return {...entered,
    startupCode: entered.code ?? "TITLE_DISPLAY_FAILED",
    startupMessage: "タイトル画面を表示できませんでした。画面に必要な画像や音声がそろっているか確認してください。"};
  signal.throwIfAborted();
  if (initialResources) gameAssets.permitInitialOwnershipAfterTitle(initialResources);
  runtime.server = new ServerRuntime(wasm, config);
  runtime.server.session.onChange(() => runtime.clearSceneStack());
  activeRuntime = runtime;
  localControllers.start(() => {
    partyView.discardUnconfirmed();
    settingsPanel.discardUnconfirmed();
    assetImportDialog?.discardUnconfirmed();
    sortieView.refresh();
  });
  pendingDispose=null;
  document.querySelector("#startup").hidden = true;
  if (firstConnection) {
    initialModePending = true;
    disposeInitialOwnership = requestInitialOwnership(gameAssets,
      () => activeRuntime === runtime && runtime.active?.scene === "title", () => {
        initialModePending = false;
        void refreshOfflineEconomy();
      }, initialResources ? undefined : async modeSignal => {
        const prepared = await prepareStartupGameData({...gameDataOptions, firstConnection:true, signal:modeSignal});
        if (!prepared.ok) return prepared;
        const evidence = prepared.initialResources;
        if (!evidence) return fail("初回配布の確認結果を取得できませんでした。");
        initialOwnershipEvidence?.close();
        initialOwnershipEvidence = evidence;
        gameAssets.permitInitialOwnershipAfterTitle(evidence);
        return ok(null);
      });
  }
  // Quest-only acquisition must not hold the home Scene behind an unavailable distribution.
  void (async () => {
    if (!gameAssets.hasPublishedCandidate) return;
    const economy = await boundary(refreshOfflineEconomy);
    if (activeRuntime !== runtime) return;
    if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
    if (activeRuntime === runtime && initiallyPrepared) await prepareGameData(false, initiallyPrepared);
  })();
  return ok(runtime);

}

retry.addEventListener("click", () => {
  if (!reopenStartupPage) return initialize(false, true);
  const bootstrap = fixedBuildScope(location.href);
  if (bootstrap) location.replace(bootstrap.href);
  else location.reload();
});
startupDownloadCancel.addEventListener("click", () => {
  if (!startupDownload || startupDownloadCancel.disabled) return;
  startupDownloadCancel.disabled = true;
  (startupUpdate ?? startupDownload).abort();
  message.textContent = "中止処理中…";
});
const settingsPanel = installSettingsPanel({
  assetSettings, openSettings, recovery, redownload,
  beforeOpen:async () => {
    sceneStorageWait.reset();
  },
  readState:() => ({runtime:activeRuntime, view:activeView, audio:activeAudio, starting, questStartSettings}),
  loadDictionarySettings:() => assetSettingsUI.load(),
});
assetImportDialog = installSceneAssetImport({
  readState:() => ({runtime:activeRuntime, view:activeView, recoveryAssets, recoveryOpen:!starting && !recovery.hidden}),
  canOpen:() => !starting && !settingsBusy(),
  beforeSettings:() => settingsPanel.discardAudioDraft(),
  retryTitle:blocked => { if (blocked) location.reload(); else void initialize(false, true); },
});
resumeAudio.addEventListener("click", async () => {
  const audio = activeAudio;
  if (!audio) return;
  try { await audio.unlock(); }
  catch (error) { if (activeAudio === audio) audio.onError(error.message, "AUDIO_PLAYBACK_FAILED"); }
});
function settingsBusy() {
  return startupStorageWait.waiting || sceneStorageWait.waiting || settingsPanel.busy || assetImportDialog?.open || assetImportDialog?.busy ||
    activeRuntime?.localSettingsBusy?.() || assetSettingsUI.busy || document.querySelector("#initial-ownership").open;
}
document.querySelector("#return-title").addEventListener("click", () => {
  if (starting || settingsBusy()) return;
  settingsPanel.discardAudioDraft();
  assetSettings.close();
  void initialize();
});
document.querySelector("#settings-distribution-repair").addEventListener("click", () => {
  if (starting || settingsBusy()) return;
  settingsPanel.discardAudioDraft();
  assetSettings.close();
  void initialize(true);
});
const dictionaryMaintenance = installDictionaryMaintenance({
  assetSettings, recovery, readRuntime:() => activeRuntime,
  isStarting:() => starting, setStarting:value => { starting = value; },
  settingsBusy, restart:initialize,
});
const assetSettingsUI = installDictionarySettingsUI({
  autoUpdate: document.querySelector("#allow-auto-update"),
  resetAutoUpdate: document.querySelector("#reset-auto-update"),
  assetSettingsStatus,
  allowDictionaryUpdate: document.querySelector("#allow-dictionary-update"),
  operatorStatus: document.querySelector("#operator-dictionary-policy"),
});
redownload.addEventListener("click", () => initialize(true));
document.querySelector("#reload").addEventListener("click", () => location.reload());
initialize();
