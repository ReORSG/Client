import {boundary} from "../../shared/io.js";
import {userError} from "../../shared/user-error.js";
import {readQuestContinueQuote, readQuestRecovery} from "../storage/quest-storage.js";

export function createQuestRecovery(runtime, {current, getHomeVisit, showQuestRecovery, showError, setStatus,
  readRecovery = readQuestRecovery}) {
  let resumeCandidate = null;
  let restoreRequest = 0;
  let verifyRequest = 0;

  const restoreQuest = async () => {
    const visit = getHomeVisit();
    if (!visit) return false;
    const request = ++restoreRequest;
    ++verifyRequest;
    resumeCandidate = null;
    const stillCurrent = () => current() && getHomeVisit() === visit && restoreRequest === request;
    const attempt = await boundary(readRecovery);
    const recovery = attempt.ok ? attempt.value : attempt;
    if (!stillCurrent()) return false;
    resumeCandidate = recovery.ok && ["resume_confirmation", "defeat_confirmation"].includes(recovery.value.kind) ? recovery : null;
    if (!recovery.ok) {
      showQuestRecovery(recovery);
      if (!["QUEST_CHECKPOINT_RECOVERY_REQUIRED", "STORAGE_BUSY"].includes(recovery.code) && recovery.kind !== "checkpoint_cleanup_pending" &&
          !["corrupt", "unsupported", "reward_recovery_required"].includes(recovery.kind))
        showError(recovery.error, "クエストの続きから再開できませんでした。", "QUEST_RESUME_FAILED");
      return false;
    }
    if (recovery.value.kind !== "reward") {
      showQuestRecovery(resumeCandidate ? null : recovery);
      return true;
    }
    const entered = await runtime.questResults.clear(recovery.value.result, stillCurrent);
    if (!stillCurrent()) return false;
    if (entered.ok) {
      showQuestRecovery(null);
    } else {
      const receiving = entered.kind === "reward_receive_pending";
      showQuestRecovery({...entered, kind:receiving ? entered.kind : "reward_scene_pending"});
      setStatus(userError(receiving ? "QUEST_REWARD_RECEIVE_FAILED" : "QUEST_REWARD_SCENE_FAILED",
        receiving ? "クエスト報酬を自動で受け取れませんでした。" : "クエスト報酬の画面を開けませんでした。", entered.error));
    }
    return false;
  };

  const verifyQuestResume = async () => {
    const candidate = resumeCandidate;
    const visit = getHomeVisit();
    if (!visit || !candidate) return;
    const request = ++verifyRequest;
    const verified = await runtime.gameAssets.verifyQuestCheckpoint(candidate.value.checkpoint);
    const stillCurrent = () => current() && getHomeVisit() === visit && resumeCandidate === candidate && verifyRequest === request;
    if (!stillCurrent()) return;
    const defeated = candidate.value.kind === "defeat_confirmation";
    let continueQuote;
    if (defeated && verified.ok) {
      const attempt = await boundary(readQuestContinueQuote);
      if (!stillCurrent()) return;
      continueQuote = attempt.ok ? attempt.value : attempt;
    }
    const dependencyFailure = verified.dataType === "game_assets" || verified.kind === "missing";
    showQuestRecovery(verified.ok ? {
      kind: defeated ? "defeat_verified" : "resume_verified",
      waveIndex: verified.value.wave_index, checkpointDigest: candidate.checkpointDigest,
      ...(defeated ? {continueQuote} : {}),
    } : {
      ...verified, kind: ["unsupported", "missing"].includes(verified.kind) ? verified.kind : "corrupt",
      ...(dependencyFailure ? {kind: verified.kind === "invalid_published_data" ? verified.kind : "missing"} : {}),
      checkpointDigest: dependencyFailure || verified.kind === "unsupported" ? undefined : candidate.checkpointDigest,
    });
  };
  return {
    restoreQuest,
    verifyQuestResume,
    clearCandidate() {
      resumeCandidate = null;
      ++restoreRequest;
      ++verifyRequest;
    },
  };
}
