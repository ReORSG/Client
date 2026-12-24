import {boundary, fail, ok} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {partyEditJournal, QUEST_RUN_LOCK, QUEST_PARTY_LOCK, ASSET_STORAGE_WRITE_LOCKS, deletionPolicy, offlineTransaction, withLocks} from "../../storage/offline-store.js";
import {readSavedQuestPlacementText, requireSettledQuestPartyEdit, verifySavedPlacementNames, classifySavedPlacementFailure} from "../party/quest-party-storage.js";
import {hasActiveQuestCheckpoint} from "./checkpoint-files.js";

// The selection request already owns both leases. Keep them active until IDB commits.
export function saveStoryViewing(runLease, economyLease, target, completed, isCurrentStory) {
  if (typeof completed !== "boolean")
    return Promise.resolve(fail("ストーリー閲覧の完了状態を確認できません。"));
  return writeStoryViewing(runLease, economyLease, target, isCurrentStory, async () => {
    if (await hasActiveQuestCheckpoint()) throw new Error("クエストの保存を先に復旧してください。");
    return (state, request) => rustCore().update_offline_story_viewing(state, request, completed);
  });
}

// The caller has stopped the outstanding preparation before attempting cancellation.
export function cancelStoryViewing(runLease, economyLease, target, isCurrentStory) {
  return writeStoryViewing(runLease, economyLease, target, isCurrentStory, async () => {
    const hasCheckpoint = await hasActiveQuestCheckpoint();
    return (state, request) => rustCore().cancel_offline_story_viewing(state, request, hasCheckpoint);
  });
}

function writeStoryViewing(runLease, economyLease, target, isCurrentStory, prepare) {
  const request = JSON.stringify(target);
  const expectedGeneration = target.generation;
  const requireCurrent = () => {
    if (!isCurrentStory(target) || JSON.stringify(target) !== request)
      throw new Error("ストーリーの閲覧操作が更新されました。");
  };
  return runLease.perform(() => economyLease.perform(() => boundary(() =>
    withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      requireCurrent();
      const reduce = await prepare();
      return offlineTransaction((state, control) => {
        deletionPolicy("guard", control, expectedGeneration);
        requireCurrent();
        const result = JSON.parse(reduce(JSON.stringify(state ?? null), request));
        if (!result.ok) throw new Error(result.error);
        return {state:result.value, answer:true};
      }, true);
    }))));
}

export function renewStoryViewing(runLease, economyLease, previous, target, isCurrentStory, expectedCompleted) {
  const request = JSON.stringify(target);
  const expectedGeneration = target.generation;
  const requireCurrent = () => {
    if (!isCurrentStory(target) || JSON.stringify(target) !== request)
      throw new Error("ストーリーの再開操作が更新されました。");
  };
  return runLease.perform(() => economyLease.perform(() => boundary(() =>
    withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      requireCurrent();
      if (await hasActiveQuestCheckpoint()) throw new Error("クエストの保存を先に復旧してください。");
      return offlineTransaction((state, control) => {
        deletionPolicy("guard", control, expectedGeneration);
        requireCurrent();
        const result = JSON.parse(rustCore().renew_offline_story_viewing(
          JSON.stringify(state ?? null), previous, request, expectedCompleted));
        if (!result.ok) throw new Error(result.error);
        return {state:result.value.state, answer:result.value.completed};
      }, true);
    }))));
}

export async function readStoryViewingRecovery(questRecovery, expectedGeneration, verifyTarget) {
  if (!questRecovery.ok) return questRecovery;
  if (questRecovery.value.kind !== "home") return ok({kind:"quest"});
  const result = await boundary(() => withLocks([QUEST_RUN_LOCK, "offline-economy-write",
    QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (await hasActiveQuestCheckpoint()) return ok({kind:"quest"});
    const {story, economy} = await offlineTransaction((state, control) => {
      const epoch = deletionPolicy("guard", control, expectedGeneration);
      const economy = JSON.stringify(state ?? null);
      if (state !== undefined) {
        const quest = JSON.parse(rustCore().quest_storage(economy, "questRecoveryPrecedesStory", "[]"));
        if (!quest.ok) return {answer:{story:quest, economy}};
        if (quest.value.answer) return {answer:{story:ok({kind:"quest"}), economy}};
      }
      requireSettledQuestPartyEdit(state);
      const story = JSON.parse(rustCore().read_offline_story_recovery(economy, JSON.stringify(epoch)));
      return {answer:{story, economy}};
    }, false, {existingOnly:true});
    if (!story.ok || story.value.kind !== "story") return story;
    const target = story.value;
    const attempt = await boundary(() => checkStoryViewingInputs(target, economy, verifyTarget));
    const verified = attempt.ok ? attempt.value : attempt;
    // Verification adds readiness details; the saved journal owns the recovery identity and phase.
    if (verified.ok) return ok({...verified.value, ...target});
    return {...verified, exception:verified.exception, questId:target.quest_id, storyQuestUnverified:true,
      logContext:{...verified.logContext, quest_id:target.quest_id},
      diagnostic:verified.diagnostic ?? verified.code ?? "story_recovery_quest_unverified"};
  }));
  return result.ok ? result.value : result;
}

async function checkStoryViewingInputs(target, economy, verifyTarget) {
  const parties = await readSavedQuestPlacementText();
  if (!parties.ok) return parties;
  const inputs = parties.value === null ? ok(false) : JSON.parse(rustCore().check_story_recovery_party_inputs(
    parties.value, target.party_id, economy));
  if (!inputs.ok) return classifySavedPlacementFailure(parties.value, inputs);
  if (parties.value !== null) {
    const names = verifySavedPlacementNames(JSON.parse(parties.value));
    if (!names.ok) return names;
  }
  const partyText = inputs.value || target.completed ? parties.value : null;
  return verifyTarget(target, partyText, economy);
}

export function finishStoryQuestReturn(generation, runId, questId) {
  return boundary(() => withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    await offlineTransaction((_state, control) => {
      deletionPolicy("guard", control, generation);
      return {};
    }, false, {existingOnly:true});
    if (await hasActiveQuestCheckpoint()) return false;
    return offlineTransaction((state, control) => {
      deletionPolicy("guard", control, generation);
      const result = JSON.parse(rustCore().finish_offline_story_quest_return(
        JSON.stringify(state ?? null), JSON.stringify(generation), JSON.stringify(runId), questId));
      if (!result.ok) throw new Error(result.error);
      return result.value === null ? {answer:false} : {state:result.value, answer:true};
    }, true);
  }));
}

export async function clearAcknowledgedStoryRecovery({storageLocked = false} = {}) {
  const cleanup = (state, control) => {
    if (state === undefined || control.pending || state.quest_entry_pending != null ||
        state.story_defeat_decline_pending != null || partyEditJournal("pending", state)) return {};
    const generation = deletionPolicy("guard", control, null);
    const cleaned = JSON.parse(rustCore().clear_acknowledged_story_recovery(
      JSON.stringify(state), JSON.stringify(generation)));
    if (!cleaned.ok) throw new Error(cleaned.error);
    return cleaned.value === null ? {} : {state:cleaned.value};
  };
  const result = await boundary(async () => {
    const needed = () => offlineTransaction((state, control) => ({answer:cleanup(state, control).state !== undefined}));
    const clear = async () => {
      // The checkpoint or its write journal can still be needed for Quest recovery.
      if (!await needed() || await hasActiveQuestCheckpoint()) return;
      await offlineTransaction(cleanup, true, {operationActivity:false});
    };
    if (storageLocked) await clear();
    else if (await needed()) await withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], clear);
  });
  // An active owner may still need its return context.
  return ["STORAGE_BUSY", "STORAGE_LOCK_UNAVAILABLE"].includes(result.code) ? ok(null) : result;
}
