import {boundary} from "../../shared/io.js";
import {readQuestContinueQuote, readQuestRecovery} from "../storage/quest-storage.js";

export function createQuestRecovery(runtime, {current, getHomeVisit, showQuestRecovery, showError,
  readRecovery = signal => readQuestRecovery({includeStory:true, signal})}) {
  let resumeCandidate = null;
  let restoreRequest = 0;
  let verifyRequest = 0;
  let restoreController;

  const restoreQuest = async () => {
    const visit = getHomeVisit();
    if (!visit) return false;
    restoreController?.abort();
    const controller = new AbortController();
    restoreController = controller;
    const request = ++restoreRequest;
    ++verifyRequest;
    resumeCandidate = null;
    const stillCurrent = () => current() && getHomeVisit() === visit && restoreRequest === request;
    const attempt = await boundary(() => readRecovery(controller.signal));
    if (restoreController === controller) restoreController = undefined;
    const recovery = attempt.ok ? attempt.value : attempt;
    if (controller.signal.aborted || !stillCurrent()) return false;
    resumeCandidate = recovery.ok && ["resume_confirmation", "defeat_confirmation"].includes(recovery.value.kind) ? recovery : null;
    if (!recovery.ok) {
      showQuestRecovery(recovery);
      if (!["QUEST_CHECKPOINT_RECOVERY_REQUIRED", "STORAGE_BUSY"].includes(recovery.code) && recovery.kind !== "checkpoint_cleanup_pending" &&
          !["corrupt", "unsupported", "reward_recovery_required", "story_viewing_recovery_unverified"].includes(recovery.kind))
        showError(recovery.error, "クエストの続きから再開できませんでした。", "QUEST_RESUME_FAILED");
      return false;
    }
    if (recovery.value.kind === "story_viewing_pending") {
      showQuestRecovery(recovery.value);
      return false;
    }
    if (recovery.value.kind !== "reward") {
      showQuestRecovery(resumeCandidate ? null : recovery);
      return true;
    }
    const {result} = recovery.value;
    const reward = recovery.saveGeneration === undefined ? result : {...result, saveGeneration:recovery.saveGeneration};
    const displayed = await boundary(() => runtime.questResults.clear(reward, stillCurrent));
    const entered = displayed.ok ? displayed.value : displayed;
    if (!stillCurrent()) return false;
    if (entered.ok) {
      showQuestRecovery(null);
    } else {
      const receiving = entered.kind === "reward_receive_pending";
      showQuestRecovery({...entered, exception:entered.exception,
        kind:receiving ? entered.kind : "reward_scene_pending"});
    }
    return false;
  };

  const verifyQuestResume = async () => {
    const candidate = resumeCandidate;
    const visit = getHomeVisit();
    if (!visit || !candidate) return;
    const request = ++verifyRequest;
    const stillCurrent = () => current() && getHomeVisit() === visit && resumeCandidate === candidate && verifyRequest === request;
    const attempt = await boundary(() => runtime.gameAssets.verifyQuestCheckpoint(candidate.value.checkpoint, {current:stillCurrent}));
    if (!stillCurrent()) return;
    if (!attempt.ok) {
      showQuestRecovery({...attempt, exception:attempt.exception, kind:"checkpoint_verification_failed"});
      return;
    }
    const verified = attempt.value;
    if (!verified.ok && verified.kind === "checkpoint_verification_failed") {
      showQuestRecovery(verified);
      return;
    }
    const defeated = candidate.value.kind === "defeat_confirmation";
    let continueQuote;
    if (defeated && verified.ok) {
      const attempt = await boundary(() => readQuestContinueQuote(candidate.saveGeneration, candidate.value.result.quest_id));
      if (!stillCurrent()) return;
      continueQuote = attempt.ok ? attempt.value : attempt;
    }
    const dependencyFailure = verified.dataType === "game_assets" || verified.kind === "missing";
    const saveIdentity = candidate.saveGeneration === undefined ? {} : {saveGeneration:candidate.saveGeneration};
    showQuestRecovery(verified.ok ? {
      kind: defeated ? "defeat_verified" : "resume_verified",
      waveIndex: verified.value.wave_index, checkpointDigest: candidate.checkpointDigest, ...saveIdentity,
      ...(defeated ? {continueQuote} : {}),
    } : {
      ...verified, kind: ["unsupported", "missing"].includes(verified.kind) ? verified.kind : "corrupt",
      ...(dependencyFailure ? {kind: verified.kind === "invalid_published_data" ? verified.kind : "missing"} : {}),
      checkpointDigest: dependencyFailure || verified.kind === "unsupported" ? undefined : candidate.checkpointDigest,
      ...saveIdentity,
    });
  };
  return {
    restoreQuest,
    verifyQuestResume,
    clearCandidate() {
      restoreController?.abort();
      restoreController = undefined;
      resumeCandidate = null;
      ++restoreRequest;
      ++verifyRequest;
    },
  };
}
