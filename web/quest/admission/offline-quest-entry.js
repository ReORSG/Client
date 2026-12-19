import {boundary, fail, ok} from "../../shared/io.js";
import {enterQuestSession} from "./quest-entry.js";
import {readQuestStartSettings} from "./quest-start-settings.js";
import {acquireQuestSelectionLease} from "../storage/quest-storage.js";
import {createStoryCompletionController} from "./story-completion.js";

export function installOfflineQuestEntry(runtime, {
  partyView, current, getHomeVisit, getGeneration, checkReady, getBattleEntry,
  questPartyMessages, sceneErrors, showError, runAdmission, acquireSelection = acquireQuestSelectionLease,
  readStartSettings = readQuestStartSettings, returnSortieHome, openQuestStartupRecovery,
}) {
  const enterQuest = async (acquire, visit, from = runtime.active, continueTransition, deferAcquisition = false,
    selectionCurrent = () => true) => {
    if (runtime.questEntryRecoveryPending?.()) {
      const message = "先に保存済みデータの復旧案内を確認してください。";
      return {...fail(message), userMessage:message};
    }
    const generation = getGeneration();
    const valid = () => current() && getGeneration() === generation && selectionCurrent();
    const atOrigin = () => valid() && runtime.active === from && getHomeVisit() === visit;
    const prepare = admission => enterQuestSession({
      acquire,
      continueTransition: admission ? undefined : continueTransition,
      deferAcquisition: Boolean(admission) || deferAcquisition,
      admission,
      // Staged admission validates the actual Scene and its critical resources before acquisition.
      preflight: admission ? undefined : async () => {
        const ready = await checkReady("quest/quest_battle", generation);
        return ready.ok ? ready : {...ready, error:"quest_battle — " + ready.error};
      },
      prepare: getBattleEntry(),
      attach: runtime.attachQuestBattle,
      current:valid,
      canEnter: admission ? () => valid() && admission.valid() : atOrigin,
      activateClock: wave => {
        const layout = runtime.questPresentation.ensureWave(wave);
        return layout.ok ? runtime.gameAssets.activateQuestClock(wave) : layout;
      },
      detachClock: wave => runtime.gameAssets.detachQuestClock(wave),
    });
    if (!atOrigin()) return fail("クエストの開始操作が更新されました。");
    const result = runAdmission
      ? await runAdmission({origin:from, continueTransition, current, requestCurrent:valid, prepare})
      : await prepare();
    const recoveryScene = runtime.active === from || ["quest/quest_battle", "loading"].includes(runtime.active?.scene) ||
      (result.sceneRestored && runtime.active?.scene === from?.scene);
    if (!result.ok && current() && recoveryScene && (result.savedWaveIndex !== undefined ||
        result.questCleanupError || result.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED"))
      runtime.offerQuestEntryRecovery?.(result);
    return result;
  };
  const startQuest = async (questId, revision, continueTransition, selection) => {
    if (partyView.editing) return {...fail("編成の編集中です。"), userMessage:"先に編成を保存するか、編成画面を閉じてください。"};
    if (selection?.helper) return {...fail("助っ人を含む戦闘Snapshotの保存仕様を確認できません。"), code:"QUEST_HELPER_BLOCKED_SPEC"};
    const scene = runtime.active;
    const visit = getHomeVisit();
    const selected = () => runtime.gameAssets.questCatalogRevision === revision && !partyView.editing &&
      (selection?.current() ?? true);
    const projectParty = async assetStorageLocked => {
      if (!selected()) return invalidSortie();
      const projected = await runtime.questParty.readPlacementForSortie(selection.generation, selection.partyId,
        selection.revisions, {assetStorageLocked, questId});
      if (!projected.ok) return projected;
      if (projected.value?.revision !== selection.revisions.party_revision || !selected()) return invalidSortie();
      if (assetStorageLocked) {
        const route = selection.checkRoute();
        if (!route.ok) return route;
      }
      return projected;
    };
    const checked = await boundary(async () => {
      if (!selection) return runtime.questParty.snapshot();
      const projected = await projectParty(false);
      if (!projected.ok) return projected;
      const {formation_id, members, revision:party_revision} = projected.value;
      return ok({party_snapshot:{formation_id, members}, party_revision, partyId:selection.partyId,
        ...(selection.questName ? {questName:selection.questName} : {})});
    });
    const entrance = checked.ok ? checked.value : checked;
    const started = !entrance.ok ? entrance : await enterQuest((canEnter, admission, beforeAllocation) => {
      const resources = admission?.resources;
      const verifyParty = revision => selection ? projectParty(true) : runtime.questParty.checkStartRevision(revision);
      resources?.registerAssetCheck(() => verifyParty(entrance.value.party_revision));
      return runtime.gameAssets.startQuestWave(questId, async () => {
        const settings = await readStartSettings();
        if (!canEnter()) return fail("クエストの開始操作が更新されました。");
        return ok({...entrance.value, settings});
      }, {current:canEnter, beforeAllocation, setStage:admission?.setStage,
        verifyParty:resources ? undefined : verifyParty, verifyResources:resources?.verifyLocked,
        selectionStorage:selection?.storage, returnSelection:selection?.returnSelection});
    },
    visit, scene, continueTransition, true, selected);
    const sameScreen = runtime.active === scene && getHomeVisit() === visit;
    const returned = started.sceneRestored && runtime.active?.scene === scene?.scene;
    if (!started.ok && current() &&
        (sameScreen || returned || started.sceneRecoveryError || started.questCleanupError ||
          started.savedWaveIndex !== undefined)) {
      const message = started.userMessage ?? (started.questCleanupError
        ? "クエストの安全な停止を確認できませんでした。復旧案内を確認してください。"
        : started.savedWaveIndex !== undefined
        ? `Wave ${started.savedWaveIndex} の開始データは保存済みです。復旧案内に従ってクエストを再開してください。`
        : started.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED" ? "保存の確定結果を確認してください。"
        : Object.hasOwn(questPartyMessages, started.code) ? questPartyMessages[started.code]
        : started.dataType === "game_assets" || Object.hasOwn(sceneErrors, started.code) ||
          ["QUEST_START_REWARD_CAPACITY", "QUEST_DATA_MISSING", "QUEST_DATA_UNAVAILABLE",
            "QUEST_PUBLISHED_DATA_INVALID", "QUEST_BATTLE_SCENE_NOT_CONFIGURED", "QUEST_SKILL_BLOCKED_SPEC",
            "QUEST_SORTIE_CHANGED", "QUEST_ROUTE_DICTIONARY_UNAVAILABLE",
            "QUEST_DAILY_UNAVAILABLE", "QUEST_GRAND_FLOOR_LOCKED", "QUEST_GRAND_KEY_UNAVAILABLE",
            "QUEST_CHALLENGE_STAGE_LOCKED", "QUEST_KUU_KEY_UNAVAILABLE", "QUEST_KUU_ACCESS_EXPIRED",
            "QUEST_STORY_VIEWING_REQUIRED", "QUEST_STORY_VIEWING_RECOVERY_REQUIRED",
            "QUEST_STORY_PREDECESSOR_UNCLEARED", "QUEST_STORY_UNLOCK_UNVERIFIED",
            "QUEST_PARTY_EDIT_RECOVERY_REQUIRED"].includes(started.code)
          ? started.error : "クエストを開始できませんでした。");
      showError(started.sceneRecoveryError || started.questCleanupError
        ? {start:started.error, restore:started.sceneRecoveryError, cleanup:started.questCleanupError}
        : started.capacity ?? started.blockers ?? started.error,
        message, started.code ?? "QUEST_START_FAILED");
      return {...started, userMessage:message};
    }
    return started;
  };
  runtime.startOfflineQuest = (questId, revision, continueTransition) => startQuest(questId, revision, continueTransition);
  installSortie(runtime, {current, getGeneration, acquireSelection, startQuest, returnSortieHome, openQuestStartupRecovery});
  return enterQuest;
}

function installSortie(runtime, {current, getGeneration, acquireSelection, startQuest, returnSortieHome, openQuestStartupRecovery}) {
  let pendingSortie;
  let disposed = false;
  const prepare = async options => {
    if (disposed || pendingSortie) return invalidSortie();
    const request = boundary(() => prepareSortie(runtime, {...options, getGeneration, acquireSelection, startQuest,
      returnSortieHome, openQuestStartupRecovery,
      current:() => !disposed && current(), onClosed:() => { if (pendingSortie === request) pendingSortie = null; }}))
      .then(result => result.ok ? result.value : result);
    pendingSortie = request;
    const outcome = await request;
    if (!outcome.ok) pendingSortie = null;
    return outcome;
  };
  runtime.prepareOfflineQuestSortie = (routeKey, openSelection) => prepare({routeKey, openSelection});
  runtime.prepareOfflineAssistSortie = (routeKey, openSelection, questName) => prepare({routeKey, openSelection, assist:true, questName});
  runtime.prepareOfflineStoryRecovery = openSelection => prepare({recoverStoryCompleted:false, openSelection});
  runtime.prepareOfflineCompletedStoryRecovery = openSelection => prepare({recoverStoryCompleted:true, openSelection});
  runtime.disposeOfflineQuestSortie = async () => {
    disposed = true;
    const outcome = await pendingSortie;
    if (outcome?.ok) {
      const released = await outcome.value.release(true);
      if (!released.ok) throw Object.assign(new Error(released.error), {cause:released.exception});
    }
  };

}

function invalidSortie() {
  return {...fail("出撃の選択状態が変わりました。クエストを選び直してください。"), code:"QUEST_SORTIE_CHANGED"};
}

async function prepareSortie(runtime, {routeKey, openSelection, assist = false, questName, recoverStoryCompleted, current, getGeneration, acquireSelection, startQuest,
  returnSortieHome, openQuestStartupRecovery, onClosed}) {
  const origin = runtime.active;
  const assets = runtime.gameAssets;
  const catalog = assets.questCatalogRevision;
  const dictionaryGeneration = getGeneration();
  const routes = assets.questRoutes();
  const recoveringStory = typeof recoverStoryCompleted === "boolean";
  if (!routes.ok) return routes;
  if (!current() || !origin || typeof openSelection !== "function") return invalidSortie();
  if (!recoveringStory && (origin.scene !== "quest/quest_select" || typeof routeKey !== "string" ||
      !Object.hasOwn(routes.value, routeKey))) return invalidSortie();
  let questId = routes.value[routeKey];
  const returnSelection = recoveringStory ? null : runtime.captureQuestSelection?.(routeKey);
  let recoveredStory = null;
  let recoveryLaunch = null;
  const checkRoute = () => {
    const latest = assets.questRoutes();
    if (!latest.ok) return latest;
    const matches = recoveringStory ? Object.values(latest.value).includes(questId)
      : Object.hasOwn(latest.value, routeKey) && latest.value[routeKey] === questId;
    return matches ? ok(null) : invalidSortie();
  };
  const valid = () => current() && runtime.gameAssets === assets && assets.questCatalogRevision === catalog &&
    getGeneration() === dictionaryGeneration;
  const atOrigin = () => valid() && runtime.active === origin;
  const acquired = await acquireSelection();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  const saveGeneration = storage.saveGeneration;
  let retained = false;
  try {
    if (!atOrigin()) return invalidSortie();
    const recovery = await storage.recoveryState({includeStory:true});
    if (!atOrigin()) return invalidSortie();
    if (!recovery.ok) return recovery;
    if (recoveringStory) {
      if (recovery.value.kind !== "story_viewing_pending" || recovery.value.completed !== recoverStoryCompleted) return invalidSortie();
      // A completed viewing can be explicitly cancelled even if its entry conditions have expired.
      const saved = await storage.readStoryViewingRecovery(recoverStoryCompleted, (state, id) => recoverStoryCompleted
        ? ok(null) : assets.checkStoryViewingProgress(state, id));
      if (!atOrigin()) return invalidSortie();
      if (!saved.ok) return saved;
      ({target:recoveredStory, launch:recoveryLaunch} = saved.value);
      questId = recoveredStory.quest_id;
    } else if (recovery.value.kind === "story_viewing_pending") {
      return {...fail("先に保存済みのストーリー閲覧を復旧してください。"), code:"QUEST_STORY_VIEWING_RECOVERY_REQUIRED"};
    } else if (recovery.value.kind !== "home") return fail("先に保存済みのクエストや報酬を確認してください。");
    const ready = assets.questReady(questId);
    if (!ready.ok) return ready;
    const admission = recoveredStory ? ok(recoveredStory.party_id)
      : await storage.checkNewAdmission(questId, undefined, state => assets.checkStoryQuestProgress(state, questId));
    if (!atOrigin()) return invalidSortie();
    if (!admission.ok) return admission;
    const saved = await runtime.questParty.readPlacementForSortie(saveGeneration, undefined, undefined, {questId});
    if (!atOrigin()) return invalidSortie();
    if (!saved.ok) return saved;
    const checkedRoute = checkRoute();
    if (!checkedRoute.ok) return checkedRoute;
    if ((!saved.value && !(recoverStoryCompleted && saved.value === null)) ||
        (!recoverStoryCompleted && !saved.value.available_ids.length))
      return fail("使用できる保存パーティがありません。");
    const revisions = saved.value === null ? null : {party_revision:saved.value.collection.revision,
      owned_unit_settings_revision:saved.value.owned_unit_settings_revision};
    const ids = new Set(saved.value?.eligible_ids ?? []);
    if (recoveredStory && !recoverStoryCompleted && !ids.has(recoveredStory.party_id))
      return {...fail("途中のストーリー閲覧に対応する保存パーティを確認できません。"), code:"QUEST_PARTY_INVALID"};
    const selectedPartyId = ids.has(admission.value) ? admission.value : 0;
    const opened = await openSelection({questId, selectedPartyId, parties:saved.value?.sortie_parties ?? [],
      ...(recoveredStory ? {recoverySelection:structuredClone(recoveredStory.selection),
        ...(recoverStoryCompleted ? {storyCompleted:true} : {storyLaunch:recoveryLaunch})} : {})});
    if (!opened.ok) return opened;
    const selectionScene = runtime.active;
    if (!valid() || selectionScene?.scene !== (assist ? "quest/assist_select" : "select_party") || selectionScene === origin) return invalidSortie();
    const candidates = assist ? structuredClone(opened.value?.candidates) : null;
    if (assist && (!Array.isArray(candidates) || !candidates.length)) return invalidSortie();
    const session = sortieSession({runtime, valid, checkRoute, selectionScene, ids, selectedPartyId, storage, startQuest,
      questId, catalog, generation:saveGeneration, revisions, current, returnSortieHome, openQuestStartupRecovery, onClosed,
      candidates, parties:saved.value?.sortie_parties ?? [], questName, returnSelection:recoveredStory?.selection ?? returnSelection,
      interruptedStory:recoverStoryCompleted ? null : recoveredStory, completedStory:recoverStoryCompleted ? recoveredStory : null});
    retained = true;
    return ok(session);
  } finally {
    if (!retained) await storage.release();
  }
}

const SORTIE_RETURN_INVALID = new Set(["SCENE_RETURN_FRAME_MISSING", "SCENE_RETURN_FRAME_EXPIRED",
  "QUEST_PARTY_NOT_CONFIGURED", "QUEST_PARTY_INVALID", "QUEST_ROUTE_DICTIONARY_UNAVAILABLE", "QUEST_SORTIE_CHANGED"]);

function sortieSession({runtime, valid, checkRoute, selectionScene, ids, selectedPartyId, storage, startQuest, questId, catalog, generation, revisions,
  current, returnSortieHome, openQuestStartupRecovery, onClosed, interruptedStory, completedStory, candidates, parties, questName, returnSelection}) {
  let starting = null;
  let cancelling = null;
  let releasing = null;
  let closing = false;
  let closed = false;
  let homeOffered = false;
  let startupRecoveryOffered = false;
  let expiredAdmission = null;
  let viewingWrite = null;
  let storyTarget = completedStory;
  let storyCompleted = completedStory !== null;
  let storyViewerStopped = storyCompleted;
  let storyRequestBound = false;
  let completionController = null;
  let helper = null;
  const close = () => { closed = true; completionController?.invalidate(); onClosed(); };
  const releaseStorage = () => releasing ??= storage.release().then(() => { close(); return ok(null); })
    .finally(() => { releasing = null; });
  const verifyCancellation = async () => {
    if (!storyTarget) return ok(null);
    if (!storyCompleted) return invalidSortie();
    const stopped = await completionController?.stopAndWait();
    if (stopped && !stopped.ok) return stopped;
    if (!storyViewerStopped) return invalidSortie();
    const recovery = await storage.readStoryViewingRecovery(true, () => ok(null));
    if (!recovery.ok) return recovery;
    const target = recovery.value.target;
    return target.request_id === storyTarget.request_id && target.quest_id === questId ? ok(target) : invalidSortie();
  };
  const finishCancellation = async (returned, target) => {
    if (target) {
      const destination = runtime.active;
      const cleared = await storage.cancelCompletedStoryViewing(target,
        () => !closed && valid() && runtime.active === destination);
      await releaseStorage();
      if (!cleared.ok) return {...cleared, code:cleared.code ?? "QUEST_STORY_VIEWING_RECOVERY_REQUIRED"};
      return returned;
    }
    await releaseStorage();
    return returned;
  };
  const beginViewing = async (selection, viewerCurrent) => {
    if (closed || closing || starting || cancelling || releasing || homeOffered || expiredAdmission || viewingWrite || storyTarget ||
        (candidates && !helper) ||
        !valid() || runtime.active !== selectionScene || !ids.has(selectedPartyId) || typeof viewerCurrent !== "function")
      return invalidSortie();
    const partyId = selectedPartyId;
    const storyCurrent = () => !closed && !closing && valid() && runtime.active === selectionScene && viewerCurrent();
    viewingWrite = boundary(async () => {
      const route = checkRoute();
      if (!route.ok) return route;
      const ready = runtime.gameAssets.questReady(questId);
      if (!ready.ok) return ready;
      if (interruptedStory) {
        const recovered = await storage.readInterruptedStoryViewing((state, id) => runtime.gameAssets.checkStoryViewingProgress(state, id));
        if (!recovered.ok) return recovered;
        if (JSON.stringify(recovered.value.target) !== JSON.stringify(interruptedStory)) return invalidSortie();
      } else {
        const admission = await storage.checkNewAdmission(questId, partyId,
          state => runtime.gameAssets.checkStoryQuestProgress(state, questId));
        if (admission.code !== "QUEST_STORY_VIEWING_REQUIRED") return admission.ok ? invalidSortie() : admission;
      }
      const party = await runtime.questParty.readPlacementForSortie(generation, partyId, revisions, {questId});
      if (!party.ok) return party;
      if (party.value?.revision !== revisions.party_revision || !storyCurrent()) return invalidSortie();
      const currentRoute = checkRoute();
      if (!currentRoute.ok) return currentRoute;
      return interruptedStory ? storage.restartStoryViewing(interruptedStory, storyCurrent)
        : storage.beginStoryViewing(questId, partyId, returnSelection ? {...selection, ...returnSelection} : selection, storyCurrent);
    }).then(result => result.ok ? result.value : result);
    try {
      const result = await viewingWrite;
      if (result.ok) storyTarget = result.value;
      return result;
    } finally {
      viewingWrite = null;
    }
  };
  const session = {
    get selectedPartyId() { return selectedPartyId; },
    get parties() { return parties; },
    get helper() { return helper && structuredClone(helper); },
    async chooseHelper(index, openParty) {
      if (!candidates || helper || homeOffered || closed || closing || starting || cancelling || releasing || !valid() ||
          runtime.active !== selectionScene || selectionScene.scene !== "quest/assist_select" ||
          !Number.isInteger(index) || !candidates[index] || typeof openParty !== "function") return invalidSortie();
      const chosen = structuredClone(candidates[index]);
      starting = boundary(async () => {
        const route = checkRoute();
        if (!route.ok) return route;
        const opened = await openParty();
        if (!opened.ok) return opened;
        if (runtime.active?.scene !== "select_party") return invalidSortie();
        selectionScene = runtime.active;
        if (!valid()) return invalidSortie();
        helper = chosen;
        return opened;
      }).then(result => result.ok ? result.value : result);
      try { return await starting; }
      finally { starting = null; }
    },
    selectParty(partyId) {
      if (closed || closing || starting || cancelling || releasing || homeOffered || expiredAdmission || !valid() || (candidates && !helper) ||
          viewingWrite || (storyTarget && (!storyCompleted || !storyViewerStopped)) || runtime.active !== selectionScene || !ids.has(partyId) ||
          (interruptedStory && !storyCompleted && partyId !== interruptedStory.party_id)) return invalidSortie();
      selectedPartyId = partyId;
      return ok(selectedPartyId);
    },
    // The trusted viewer calls this only after validating its materials and isolation.
    beginStoryViewing(selection, viewerCurrent) {
      return interruptedStory ? Promise.resolve(invalidSortie()) : beginViewing(selection, viewerCurrent);
    },
    restartStoryViewing(viewerCurrent) {
      return interruptedStory ? beginViewing(interruptedStory.selection, viewerCurrent) : Promise.resolve(invalidSortie());
    },
    // The adapter must verify the actual normal-end or official-skip operation before normalizing the notice.
    bindStoryCompletion({source, verifyNotice, viewerCurrent, stopViewer, continueTransition}) {
      if (closed || closing || starting || cancelling || releasing || viewingWrite || storyCompleted || !storyTarget || completionController ||
          !source || typeof verifyNotice !== "function" || typeof viewerCurrent !== "function" || typeof stopViewer !== "function" || !valid())
        return invalidSortie();
      const storyCurrent = () => !closed && !closing && valid() && runtime.active === selectionScene;
      completionController = createStoryCompletionController({
        requestId:storyTarget.request_id, source, verifyNotice, current:storyCurrent, viewerCurrent,
        commit:async () => {
          viewingWrite = boundary(() => storage.saveStoryViewing(storyTarget, true, () => storyCurrent() && viewerCurrent()))
            .then(result => result.ok ? result.value : result);
          try {
            const result = await viewingWrite;
            if (result.ok) {
              storyCompleted = true;
              storyRequestBound = true;
            }
            return result;
          } finally {
            viewingWrite = null;
          }
        },
        stop:async () => {
          const result = await stopViewer();
          if (result.ok) storyViewerStopped = true;
          return result;
        },
        start:() => session.startSelected(continueTransition),
      });
      return ok(completionController);
    },
    startSelected(continueTransition) {
      return session.start(selectedPartyId, continueTransition);
    },
    async start(partyId, continueTransition) {
      if (closed || closing || starting || cancelling || releasing || homeOffered || !valid() || runtime.active !== selectionScene || !ids.has(partyId))
        return invalidSortie();
      if (viewingWrite || (storyTarget && (!storyCompleted || !storyViewerStopped))) return invalidSortie();
      if (interruptedStory && !storyTarget) return invalidSortie();
      if (expiredAdmission) return expiredAdmission;
      if (candidates && (!helper || selectionScene.scene !== "select_party")) return invalidSortie();
      selectedPartyId = partyId;
      starting = boundary(async () => {
        const ready = runtime.gameAssets.questReady(questId);
        if (!ready.ok) return ready;
        if (storyTarget && (!storyRequestBound || partyId !== storyTarget.party_id)) {
          const recovered = await storage.readStoryViewingRecovery(true,
            (state, id) => runtime.gameAssets.checkStoryQuestProgress(state, id));
          if (!recovered.ok) return recovered;
          const previous = recovered.value.target;
          if (previous.request_id !== storyTarget.request_id || previous.quest_id !== questId) return invalidSortie();
          const party = await runtime.questParty.readPlacementForSortie(generation, partyId, revisions, {questId});
          if (!party.ok) return party;
          const storyCurrent = () => !closed && !closing && valid() && runtime.active === selectionScene;
          if (party.value?.revision !== revisions.party_revision || !storyCurrent()) return invalidSortie();
          const route = checkRoute();
          if (!route.ok) return route;
          const renewed = await storage.renewStoryViewingSelection(previous, partyId, true, storyCurrent);
          if (!renewed.ok) return renewed;
          storyTarget = renewed.value;
          storyRequestBound = true;
        }
        const permitted = await storage.checkNewAdmission(questId, partyId,
          state => runtime.gameAssets.checkStoryQuestProgress(state, questId));
        if (!valid() || runtime.active !== selectionScene) return invalidSortie();
        if (!permitted.ok) return permitted;
        const checkedRoute = checkRoute();
        if (!checkedRoute.ok) return checkedRoute;
        return startQuest(questId, catalog, continueTransition,
          {partyId, generation, revisions, storage, checkRoute, helper, questName, returnSelection, current:() => !closed && valid()});
      }).then(result => result.ok ? result.value : result);
      try {
        const result = await starting;
        if ((result.ok && result.value != null) || (!result.ok && result.savedWaveIndex !== undefined)) close();
        else {
          if (!result.ok && result.sceneRestored && !result.questCleanupError && !result.sceneRecoveryError &&
              result.code !== "QUEST_CHECKPOINT_RECOVERY_REQUIRED" && valid() && runtime.active?.scene === selectionScene.scene)
            selectionScene = runtime.active;
          if (["QUEST_DAILY_UNAVAILABLE", "QUEST_KUU_ACCESS_EXPIRED"].includes(result.code))
            expiredAdmission = {...result, userMessage:`${result.error} 戻る操作でクエストを選び直してください。`};
        }
        if (expiredAdmission) return expiredAdmission;
        return result;
      } finally {
        starting = null;
      }
    },
    async cancel(returnToOrigin) {
      if (closed || closing || starting || cancelling || releasing || !current() || runtime.active !== selectionScene ||
          viewingWrite || (storyTarget && !storyCompleted) || completionController?.busy || typeof returnToOrigin !== "function")
        return invalidSortie();
      const checkReturnPlacement = () => !closed && valid() && runtime.active === selectionScene
        ? runtime.questParty.readPlacementForSortie(generation) : invalidSortie();
      runtime.readSortieReturnPlacement = checkReturnPlacement;
      cancelling = boundary(async () => {
        const permitted = await verifyCancellation();
        if (!permitted.ok) return permitted;
        const returned = valid() ? await returnToOrigin() : invalidSortie();
        if (!returned.ok && SORTIE_RETURN_INVALID.has(returned.code) && current() && typeof returnSortieHome === "function") {
          homeOffered = true;
          return {...returned, canReturnHome:true};
        }
        if (returned.ok && returned.value != null) {
          if (runtime.active?.scene !== "quest/quest_select") return invalidSortie();
          return finishCancellation(returned, permitted.value);
        }
        return returned;
      });
      try {
        const outcome = await cancelling;
        return outcome.ok ? outcome.value : outcome;
      } finally {
        if (runtime.readSortieReturnPlacement === checkReturnPlacement) delete runtime.readSortieReturnPlacement;
        cancelling = null;
      }
    },
    async returnHome() {
      if (!homeOffered || closed || closing || starting || cancelling || releasing || !current() || runtime.active !== selectionScene)
        return invalidSortie();
      cancelling = boundary(async () => {
        const permitted = await verifyCancellation();
        if (!permitted.ok) return permitted;
        const returned = await returnSortieHome();
        if (!returned.ok) {
          startupRecoveryOffered = typeof openQuestStartupRecovery === "function";
          return {...returned, canReturnHome:true, canUseStartupRecovery:startupRecoveryOffered};
        }
        if (runtime.active?.scene !== "user/home") return invalidSortie();
        runtime.clearSceneStack();
        return finishCancellation(returned, permitted.value);
      });
      try {
        const result = await cancelling;
        return result.ok ? result.value : result;
      } finally {
        cancelling = null;
      }
    },
    async openStartupRecovery() {
      if (!startupRecoveryOffered || closed || closing || starting || cancelling || releasing || !current() || runtime.active !== selectionScene)
        return invalidSortie();
      const result = await boundary(async () => {
        await releaseStorage();
        return openQuestStartupRecovery();
      });
      return result.ok ? result.value : result;
    },
    async release(wait = false) {
      if ((starting || cancelling || viewingWrite || completionController?.busy) && !wait) return fail("クエストの出撃操作が終わるまでお待ちください。");
      closing = true;
      completionController?.invalidate();
      if (starting) await boundary(() => starting);
      if (cancelling) await cancelling;
      if (viewingWrite) await viewingWrite;
      const stopped = await completionController?.stopAndWait();
      if (stopped && !stopped.ok) return stopped;
      if (closed) return ok(null);
      return releaseStorage();
    },
  };
  return session;
}
