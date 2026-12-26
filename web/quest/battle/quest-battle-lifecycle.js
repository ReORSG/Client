import {boundary} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {QuestBattleController} from "./quest-battle-controller.js";
import {readQuestRecovery} from "../storage/quest-storage.js";

export function installQuestBattleLifecycle(runtime, showError, {readRecovery = readQuestRecovery, repairResultScene} = {}) {
  let failedBattle = null;
  let battleWithUnconfirmedRelease = null;
  let failedEntry = null;
  let returningHome = false;
  const questInputAvailable = () => runtime.gameAssets.questForeground &&
    runtime.questBattle?.acceptsInput && runtime.questBattle !== failedBattle;
  runtime.attachQuestBattle = (session, display) => {
    const controller = new QuestBattleController(runtime.gameAssets, session, display, runtime.questResults);
    disposeQuestBattle();
    waveRetry.hidden = waveRecover.hidden = waveStatus.hidden = true;
    failedEntry = null;
    runtime.questBattle = controller;
    return controller;
  };
  const disposeQuestBattle = () => {
    const battle = runtime.questBattle;
    runtime.questBattle = null;
    if (failedBattle === battle) failedBattle = null;
    if (battleWithUnconfirmedRelease === battle) battleWithUnconfirmedRelease = null;
    if (battle) void battle.dispose().catch(error => console.error(error));
  };
  let updatingBattle = null;
  const waveRetry = document.querySelector("#quest-wave-retry");
  const waveRecover = document.querySelector("#quest-wave-recover");
  const waveStatus = document.querySelector("#quest-wave-status");
  const savedWaveStatus = battle => battle.savedWaveIndex === undefined ? "ホームで保存済みデータを確認してください。"
    : `最後に保存を確認したのは Wave ${battle.savedWaveIndex} の開始時点です。未保存の進行は失われる場合があります。`;
  runtime.questEntryRecoveryPending = () => failedEntry !== null && failedEntry.scene === runtime.active;
  runtime.questRecoveryReadOnly = () =>
    runtime.questBattle?.waveTimeoutDraining === true ||
    (runtime.questEntryRecoveryPending() && !failedEntry.canReturn) ||
    (battleWithUnconfirmedRelease !== null && runtime.questBattle === battleWithUnconfirmedRelease);
  runtime.offerQuestEntryRecovery = ({savedWaveIndex, questCleanupError}) => {
    failedEntry = {scene:runtime.active, canReturn:!questCleanupError};
    waveRetry.hidden = true;
    waveStatus.hidden = false;
    waveRecover.hidden = !failedEntry.canReturn;
    const saved = savedWaveIndex === undefined ? "保存の確定結果を確認できませんでした。"
      : `Wave ${savedWaveIndex} の開始データから再開できます。`;
    waveStatus.textContent = questCleanupError ? `${saved} 実行権の解放を確認できませんでした。` : saved;
  };
  let needsResultDownload = false;
  const advanceBattle = (battle, downloadResult = false) => {
    updatingBattle = battle;
    if (!waveRetry.hidden) waveRetry.disabled = true;
    void boundary(async () => {
      if (downloadResult) {
        const repaired = await repairResultScene();
        if (!repaired.ok) return {...repaired, resultDownloadFailed:true};
        if (runtime.questBattle !== battle || battle.signal.aborted) return {ok:true};
      }
      return battle.update();
    }).then(result => {
      if (runtime.questBattle !== battle || battle.signal.aborted) return;
      const updated = result.ok ? result.value : result;
      if (!updated.ok) {
        if (downloadResult && (updated.resultDownloadFailed || !result.ok)) {
          if (updated.kind === "invalid_published_data") waveRetry.hidden = true;
          showError(updated.error, "結果画面のデータを再取得できませんでした。",
            "QUEST_RESULT_SCENE_DOWNLOAD_FAILED", updated);
          return;
        }
        failedBattle = battle;
        const sceneFailure = ["reward_scene_pending", "defeat_scene_pending"].includes(updated.kind);
        const receiptFailure = updated.kind === "reward_receive_pending";
        needsResultDownload = Boolean(sceneFailure && updated.retryScene === "quest/quest_result" && repairResultScene);
        waveRetry.hidden = !(sceneFailure || receiptFailure) || !battle.canRetryWaveEnd;
        waveRetry.textContent = receiptFailure ? "報酬の受取を再試行"
          : needsResultDownload ? "結果画面を再取得して表示" : "確定済みの結果を再表示";
        waveRecover.hidden = false;
        waveStatus.hidden = false;
        waveStatus.textContent = sceneFailure || receiptFailure ? "結果は保存済みです。" : savedWaveStatus(battle);
        if (updated.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED") {
          reportError(updated.code, {
            component:"quest", operation:"switch_wave", exception:updated.exception,
            occurrence:updated.exception ?? updated,
            detail:{...updated.logContext, path:updated.path ?? "./.cache/quest.json",
              candidate_path:updated.backupPath,
              diagnostic:updated.diagnostic ?? updated.reason ?? "checkpoint_recovery_required",
              wave:battle.savedWaveIndex},
          });
          showError({error:updated.error, backupPath:updated.backupPath},
            "クエストの再開データを復元できませんでした。保存済みデータを確認してください。", updated.code);
        } else if (updated.code === "QUEST_WAVE_TRANSITION_TIMEOUT") {
          waveStatus.textContent = "保存済みデータを確認して、続きから再開できます。";
          showError(updated.error, "次の Wave の準備が時間切れになりました。", updated.code);
        } else if (sceneFailure) {
          showError({error:updated.error, scene:updated.retryScene ?? "quest/quest_result"},
            "確定済みのクエスト結果を表示できませんでした。", updated.code ?? "QUEST_RESULT_SCENE_FAILED");
        } else {
          showError(updated.error, "クエストの進行を続けられませんでした。", "QUEST_UPDATE_FAILED", updated);
        }
      } else if (failedBattle === battle) {
        runtime.gameAssets.resetQuestClock();
        failedBattle = null;
        waveRetry.hidden = true;
        waveRecover.hidden = true;
        waveStatus.hidden = true;
        document.querySelector("#error").hidden = true;
      }
    }).finally(() => {
      if (updatingBattle === battle) {
        updatingBattle = null;
        waveRetry.disabled = false;
        if (failedBattle === battle && battle.signal.aborted && !waveRecover.hidden) {
          waveStatus.textContent = savedWaveStatus(battle);
          waveRecover.disabled = false;
        }
      }
    });
  };
  waveRetry.onclick = () => {
    const battle = runtime.questBattle;
    if (!waveRetry.hidden && !returningHome && battle && battle === failedBattle && updatingBattle !== battle &&
        battle.canRetryWaveEnd && runtime.gameAssets.questForeground)
      advanceBattle(battle, needsResultDownload);
  };
  waveRecover.onclick = async () => {
    const battle = failedBattle;
    const scene = runtime.active;
    const entry = failedEntry;
    const sameRecovery = () => runtime.active === scene && (battle
      ? failedBattle === battle : failedEntry === entry && entry?.scene === scene);
    if ((!battle && !entry?.canReturn) || !sameRecovery() || updatingBattle || returningHome || waveRecover.hidden) return;
    returningHome = true;
    waveRecover.disabled = waveRetry.disabled = true;
    let releaseUnconfirmed = false;
    try {
      const recovered = await boundary(async () => {
        if (battle) {
          const released = await boundary(() => battle.dispose());
          if (!released.ok) {
            releaseUnconfirmed = true;
            return released;
          }
        }
        if (!sameRecovery()) return {ok:true};
        const saved = await readRecovery();
        if (!saved.ok) return saved;
        if (!sameRecovery()) return {ok:true};
        const recovery = saved.value;
        if (recovery.kind === "reward") waveStatus.textContent = "確定済みのクエスト結果を確認しました。";
        else if (recovery.kind === "defeat_confirmation")
          waveStatus.textContent = `Wave ${recovery.wave_index} の再挑戦データを確認しました。`;
        else if (recovery.kind === "resume_confirmation")
          waveStatus.textContent = `Wave ${recovery.wave_index} の再開データを確認しました。未保存の進行は失われる場合があります。`;
        else waveStatus.textContent = "再開待ちのクエストはありません。";
        if (battle) runtime.questBattle = null;
        return runtime.returnForQuestRecovery(recovery.kind === "reward" ? "user/home" : "title");
      });
      const result = recovered.ok ? recovered.value : recovered;
      if (battle ? failedBattle !== battle : failedEntry !== entry) return;
      if (!result.ok) {
        if (!sameRecovery()) return;
        if (releaseUnconfirmed) {
          battleWithUnconfirmedRelease = battle;
          waveRecover.hidden = waveRetry.hidden = true;
          waveStatus.textContent = `${savedWaveStatus(battle)} 実行権の解放を確認できませんでした。`;
        }
        showError(result.error, "保存済みデータを確認して復旧画面へ移れませんでした。", "QUEST_RECOVERY_RETURN_FAILED", result);
        return;
      }
      failedBattle = null;
      failedEntry = null;
      waveRecover.hidden = waveRetry.hidden = waveStatus.hidden = true;
      document.querySelector("#error").hidden = true;
    } finally {
      returningHome = false;
      waveRecover.disabled = waveRetry.disabled = false;
    }
  };
  return {
    questInputAvailable,
    disposeQuestBattle,
    stopForPresentationFailure() {
      const battle = runtime.questBattle;
      if (!battle) return false;
      failedBattle = battle;
      battle.stopPresentation();
      waveRetry.hidden = true;
      waveRecover.hidden = false;
      waveRecover.disabled = updatingBattle === battle;
      waveStatus.hidden = false;
      waveStatus.textContent = savedWaveStatus(battle);
      return true;
    },
    tickClock(now) {
      if (!failedBattle) runtime.gameAssets.tickQuestClock(now);
    },
    advance() {
      const battle = runtime.questBattle;
      if (battle && updatingBattle !== battle && failedBattle !== battle && runtime.gameAssets.questForeground)
        advanceBattle(battle);
    },
    clearEntryRecovery() {
      if (!failedEntry) return;
      failedEntry = null;
      waveRecover.hidden = waveStatus.hidden = true;
    },
    disposeRetry() {
      waveRetry.hidden = true;
      waveRecover.hidden = true;
      waveRetry.onclick = null;
      waveRecover.onclick = null;
      failedEntry = null;
      runtime.offerQuestEntryRecovery = null;
      runtime.questEntryRecoveryPending = null;
      runtime.questRecoveryReadOnly = null;
    },
  };
}
