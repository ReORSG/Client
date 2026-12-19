import {userError} from "../../shared/user-error.js";
import {discardUnavailableCheckpoint} from "../storage/quest-storage.js";

export const canDiscardQuestData = result =>
  ["corrupt", "unsupported", "resume_verified", "defeat_verified"].includes(result?.kind) && typeof result.checkpointDigest === "string";

const cannotPayContinue = result => {
  if (result?.kind !== "defeat_verified") return false;
  const quote = result.continueQuote;
  return !quote?.ok || Boolean(quote.value.unavailable_reason) || quote.value.balance < quote.value.cost;
};

export function mountQuestRecoveryUI(runtime, {getBattleEntry}) {
  const questRecoveryPanel = document.querySelector("#offline-quest-recovery");
  const questRecoveryStatus = document.querySelector("#offline-quest-recovery-status");
  const questRecoveryRetry = document.querySelector("#offline-quest-recovery-retry");
  const questRecoveryDelete = document.querySelector("#offline-quest-recovery-delete");
  const questResume = document.querySelector("#offline-quest-resume");
  questRecoveryPanel.hidden = true;
  questRecoveryRetry.disabled = questRecoveryDelete.disabled = false;
  const controls = {questRecoveryStatus, questRecoveryRetry, questRecoveryDelete, questResume};
  let isBusy = () => false;
  const showQuestRecovery = createQuestRecoveryUI(runtime, {
    ...controls, questRecoveryPanel, getBattleEntry, isBusy: () => isBusy(),
  });
  return {
    showQuestRecovery,
    installActions(actions) {
      isBusy = installQuestRecoveryActions(runtime, {
        ...controls, ...actions, getBattleEntry, showQuestRecovery,
      });
    },
    dispose() {
      questRecoveryPanel.hidden = true;
      questRecoveryRetry.onclick = questRecoveryDelete.onclick = questResume.onclick = null;
    },
  };
}

export function createQuestRecoveryUI(runtime, {
  questRecoveryPanel, questRecoveryStatus, questRecoveryRetry, questRecoveryDelete, questResume, getBattleEntry, isBusy,
}) {
  const questRecoveryTitle = document.querySelector("#offline-quest-recovery-title");
  return result => {
    runtime.questRecovery = result;
    const interruptedWrite = result?.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED";
    const storageBusy = result?.code === "STORAGE_BUSY";
    const pendingCleanup = result?.kind === "checkpoint_cleanup_pending";
    const verificationFailed = result?.kind === "checkpoint_verification_failed";
    const pendingRewardScene = result?.kind === "reward_scene_pending";
    const pendingRewardReceipt = result?.kind === "reward_receive_pending";
    const invalidReward = result?.kind === "reward_recovery_required";
    const storyRecovery = ["story_viewing_pending", "story_viewing_recovery_unverified"].includes(result?.kind);
    const defeated = result?.kind === "defeat_verified";
    const canEnter = defeated || result?.kind === "resume_verified";
    questRecoveryPanel.hidden = !storageBusy && !interruptedWrite && !pendingCleanup && !pendingRewardScene && !pendingRewardReceipt && !invalidReward &&
      !verificationFailed && !storyRecovery && !canEnter && !["corrupt", "unsupported", "missing", "invalid_published_data"].includes(result?.kind);
    questRecoveryTitle.textContent = pendingRewardScene || pendingRewardReceipt || invalidReward ? "クエスト報酬" : pendingCleanup ? "受取済み報酬の後処理"
      : interruptedWrite ? "Quest の保存を復旧"
      : storyRecovery ? "ストーリーの保存データ"
      : defeated ? "クエスト失敗"
      : canEnter ? "Quest の保存データ" : "Quest の再開データを利用できません";
    const cannotPay = cannotPayContinue(result);
    questRecoveryRetry.hidden = (canEnter && !cannotPay) || result?.resultDownloadInvalid === true;
    questRecoveryRetry.textContent = storyRecovery ? "保存状態の復旧画面を開く"
      : interruptedWrite ? "復旧を再試行"
      : pendingRewardScene && result.retryScene === "quest/quest_result" ? "結果画面を再取得して表示"
        : result?.kind === "invalid_published_data" ? "修正版を確認"
        : result?.kind === "missing" ? "ゲームデータを再ダウンロード" : "再試行";
    questResume.hidden = !canEnter;
    questResume.textContent = defeated ? "コンティニュー" : "再開";
    questResume.disabled = getBattleEntry() === null || isBusy() || cannotPay;
    questRecoveryDelete.textContent = defeated ? "撤退" : canEnter ? "再開しない" : "保存データを削除";
    questRecoveryStatus.textContent = "";
    if (!questRecoveryPanel.hidden) {
      if (storyRecovery) {
        questRecoveryStatus.textContent = result.kind === "story_viewing_pending"
          ? (result.completed ? "閲覧完了後の出撃準備が残っています。" : "途中のストーリー閲覧が保存されています。")
          : "ストーリーの保存状態を確認できませんでした。";
      } else if (storageBusy) {
        questRecoveryStatus.textContent = "ほかのタブでクエストを実行しています。その操作が終わってから再試行してください。";
      } else if (invalidReward) {
        questRecoveryStatus.textContent = userError(result.code,
          "保存済みの報酬を確認できません。保存データは保持しています。", result.error);
      } else if (pendingCleanup) {
        questRecoveryStatus.textContent = userError(result.code,
          "報酬は受取・確認済みです。残っている再開データの整理を再試行してください。", result.error);
      } else if (verificationFailed) {
        questRecoveryStatus.textContent = userError(result.code ?? "QUEST_CHECKPOINT_VERIFICATION_FAILED",
          "再開データを確認できませんでした。保存データは保持されています。", result.error,
          {exception:result.exception, occurrence:result.exception ?? result});
      } else if (pendingRewardReceipt) {
        questRecoveryStatus.textContent = userError(result.code ?? "QUEST_REWARD_RECEIVE_FAILED",
          "クエスト報酬を自動で受け取れませんでした。", result.error, {exception:result.exception});
      } else if (pendingRewardScene) {
        const download = result.resultDownloadFailure;
        const message = download?.kind === "invalid_published_data"
          ? "クエスト結果は保存済みです。配布された結果画面のデータに問題があります。"
          : "クエスト結果は保存済みです。結果画面を表示できませんでした。";
        questRecoveryStatus.textContent = userError(download?.code ?? result.code ?? "QUEST_REWARD_SCENE_FAILED", message,
          download ?? {error:result.error, path:result.path, diagnostic:result.diagnostic},
          {exception:download?.exception ?? result.exception});
      } else if (interruptedWrite) {
        questRecoveryStatus.textContent = userError(result.code,
          result.paidContinuePending
            ? "コンティニューは支払い済みです。復旧を再試行すると、追加の支払いなしで保存データを復旧します。"
            : "クエストの保存処理が中断されました。保存済みデータを保持しています。", result.error,
          {record:result.exception != null, exception:result.exception});
      } else if (canEnter) {
        questRecoveryStatus.textContent = "Wave " + result.waveIndex + " の保存データを確認しました。";
        if (defeated) {
          const quote = result.continueQuote;
          if (quote?.ok && quote.value.unavailable_reason) {
            questRecoveryStatus.textContent += ` ${quote.value.unavailable_reason}`;
          } else if (quote?.ok) {
            const {balance, cost} = quote.value;
            questRecoveryStatus.textContent += ` 聖王石（所持 ${balance} 個、必要 ${cost} 個）${cannotPay ? "が不足しています。" : "。"}`;
          } else {
            questRecoveryStatus.textContent += " 聖王石の残高を確認できません。";
          }
        }
        if (!getBattleEntry()) questRecoveryStatus.textContent += " この配布にはクエスト戦闘画面の設定がありません。";
      } else if (result.kind === "missing") {
        questRecoveryStatus.textContent = userError("QUEST_RESUME_DATA_MISSING",
          "クエストの再開に必要なゲームデータが不足しているか、確認できませんでした。", result);
      } else if (result.kind === "invalid_published_data") {
        questRecoveryStatus.textContent = [result.error, result.diagnostic].filter(Boolean).join("\n");
      } else if (result.kind === "unsupported") {
        questRecoveryStatus.textContent = userError("QUEST_RESUME_UNSUPPORTED",
          "この形式のクエスト再開データには対応していません。", result.error);
      } else {
        questRecoveryStatus.textContent = userError("QUEST_RESUME_UNAVAILABLE",
          "再開データを利用できません。", result.error);
      }
    }
    questRecoveryDelete.hidden = !canDiscardQuestData(result);
  };
}

export function installQuestRecoveryActions(runtime, {
  current, getHomeVisit, getBattleEntry, questRecoveryStatus, questRecoveryRetry, questRecoveryDelete, questResume,
  restoreQuest, checkGameDataRevision, showQuestRecovery, prepareGameData, enterQuest, showError, repairResultScene, openQuestStartupRecovery,
}) {
  let questRecoveryBusy = false;
  const runQuestRecovery = async work => {
    if (questRecoveryBusy || !getHomeVisit() || !current()) return;
    const visit = getHomeVisit();
    questRecoveryBusy = true;
    questRecoveryRetry.disabled = questRecoveryDelete.disabled = questResume.disabled = true;
    try {
      await work();
    } catch (error) {
      if (current() && getHomeVisit() === visit) questRecoveryStatus.textContent = userError("QUEST_RECOVERY_FAILED",
        "クエストの再開データを確認できませんでした。", error);
    } finally {
      questRecoveryBusy = false;
      if (current()) {
        questRecoveryRetry.disabled = questRecoveryDelete.disabled = false;
        questResume.disabled = getBattleEntry() === null || cannotPayContinue(runtime.questRecovery);
      }
    }
  };
  questRecoveryRetry.onclick = () => runQuestRecovery(async () => {
    const recovery = runtime.questRecovery;
    if (["story_viewing_pending", "story_viewing_recovery_unverified"].includes(recovery?.kind)) {
      if (openQuestStartupRecovery) await openQuestStartupRecovery();
      else await restoreQuest();
      return;
    }
    if (["reward_recovery_required", "reward_receive_pending"].includes(recovery?.kind)) {
      await restoreQuest();
      return;
    }
    if (recovery?.kind === "reward_scene_pending") {
      if (recovery.resultDownloadInvalid) return;
      if (recovery.retryScene === "quest/quest_result" && repairResultScene) {
        const visit = getHomeVisit();
        const repaired = await repairResultScene();
        if (!current() || getHomeVisit() !== visit || runtime.questRecovery !== recovery) return;
        if (!repaired.ok) {
          showQuestRecovery({...recovery, resultDownloadFailure:repaired,
            resultDownloadInvalid:repaired.kind === "invalid_published_data"});
          return;
        }
      }
      await restoreQuest();
      return;
    }
    if (recovery?.kind === "invalid_published_data") {
      const revision = await checkGameDataRevision();
      if (!current() || runtime.questRecovery !== recovery) return;
      showQuestRecovery(recovery);
      if (revision.userMessage) questRecoveryStatus.textContent += "\n" + revision.userMessage;
      return;
    }
    const visit = getHomeVisit();
    if (!await restoreQuest() || !current() || getHomeVisit() !== visit) return;
    const redownload = recovery?.kind === "missing";
    const featurePath = /^(?:\.\/)?assets\/quest\/[0-9]+\.json$/;
    const repairKinds = redownload && featurePath.test(recovery.path ?? "")
      ? ["quest_json"] : undefined;
    await prepareGameData(redownload, undefined, repairKinds);
  });
  questResume.onclick = () => runQuestRecovery(async () => {
    const visit = getHomeVisit();
    const candidate = runtime.questRecovery;
    if (!["resume_verified", "defeat_verified"].includes(candidate?.kind) || !getBattleEntry() ||
        cannotPayContinue(candidate)) return;
    const retry = candidate.kind === "defeat_verified";
    const resumed = await enterQuest((canEnter, _admission, beforeAllocation) => retry
      ? runtime.gameAssets.retrySavedQuest(candidate.checkpointDigest, canEnter, beforeAllocation, candidate.saveGeneration)
      : runtime.gameAssets.resumeQuestWave(candidate.checkpointDigest, canEnter, candidate.saveGeneration),
    visit, runtime.active, undefined, retry);
    if (resumed.ok || !current()) return;
    if (resumed.paidContinuePending && getHomeVisit() === visit && runtime.questRecovery === candidate) {
      showQuestRecovery({...resumed, exception:resumed.exception, code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED"});
      return;
    }
    const code = resumed.code ?? "QUEST_RESUME_FAILED";
    const message = resumed.userMessage ?? "クエストの続きを開始できませんでした。";
    if (resumed.sceneRestored || resumed.sceneRecoveryError || resumed.questCleanupError) {
      showError(resumed.sceneRecoveryError || resumed.questCleanupError
        ? {start:resumed.error, restore:resumed.sceneRecoveryError, cleanup:resumed.questCleanupError,
          timeout:resumed.timeoutDetail} : resumed.timeoutDetail ?? resumed.error, message, code);
    } else if (getHomeVisit() === visit) {
      questRecoveryStatus.textContent = userError(code, message, resumed.error);
    }
  });
  questRecoveryDelete.onclick = () => runQuestRecovery(async () => {
    const visit = getHomeVisit();
    const failed = runtime.questRecovery;
    const defeated = ["defeat_confirmation", "defeat_verified"].includes(failed?.kind);
    const confirmation = defeated ? "撤退すると、このクエストの未受取報酬と再開データを失います。撤退しますか？"
      : "クエストの再開データを削除しますか？";
    if (!canDiscardQuestData(failed) || !window.confirm(confirmation)) return;
    const expectedKind = defeated ? "defeat_confirmation" :
      failed.kind === "resume_verified" ? "resume_confirmation" : undefined;
    const stillCurrent = () => current() && getHomeVisit() === visit && runtime.questRecovery === failed;
    const removed = await discardUnavailableCheckpoint(failed.checkpointDigest, expectedKind, stillCurrent, failed.saveGeneration);
    if (!stillCurrent()) return;
    if (!removed.ok) {
      if (["QUEST_CHECKPOINT_RECOVERY_REQUIRED", "STORAGE_BUSY"].includes(removed.code)) {
        showQuestRecovery(removed);
        return;
      }
      questRecoveryStatus.textContent = userError("QUEST_RESUME_DELETE_FAILED",
        "クエストの保存データを削除できませんでした。", removed.error, {exception:removed.exception});
      return;
    }
    if (await restoreQuest()) await prepareGameData(false);
  });

  return () => questRecoveryBusy;
}
