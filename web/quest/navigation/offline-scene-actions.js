import {boundary, fail} from "../../shared/io.js";
import {readOfflineOwnershipSettings} from "../../economy/offline-economy.js";
import {readQuestRecovery} from "../storage/quest-storage.js";

export function installInitialOwnershipGate(view, runtime) {
  const checkEntry = view.checkEntry;
  view.checkEntry = async (name, signal) => {
    if (name === "user/home" && runtime.active?.scene === "title") {
      signal?.throwIfAborted();
      const saved = await boundary(readOfflineOwnershipSettings);
      signal?.throwIfAborted();
      if (!saved.ok) return saved;
      if (saved.value.mode === null) return fail("ゲームを始めるには所持モードを確定してください。");
    }
    return checkEntry(name, signal);
  };
}

export function installHomeRewardGate(view, runtime) {
  const checkEntry = view.checkEntry;
  view.checkEntry = async (name, signal) => {
    signal?.throwIfAborted();
    if (runtime.active?.scene === "user/home" && !["user/home", "title", "quest/quest_result"].includes(name)) {
      const recovery = await readQuestRecovery();
      signal?.throwIfAborted();
      if (!recovery.ok) return recovery;
      if (recovery.value.kind === "reward") return fail("先にクエストの確定報酬を確認してください。");
    }
    return checkEntry(name, signal);
  };
}

export function createOfflineSceneVisit() {
  let homeVisit = null;
  return {
    getHomeVisit: () => homeVisit,
    installCommit(view, {
      partyView, questSelection, showQuestSelection, clearCandidate, showQuestRecovery,
      rewardView, defeatView, isEnteringDefeatRetry, restoreQuest, verifyQuestResume,
    }) {
      const commitLocalScene = view.onCommit;
      view.onCommit = name => {
        commitLocalScene(name);
        partyView.close();
        questSelection.close();
        homeVisit = name === "user/home" ? Symbol() : null;
        if (name === "quest/quest_select") showQuestSelection();
        if (name === "quest/quest_edit_formation") void partyView.open();
        clearCandidate();
        showQuestRecovery(null);
        rewardView.show(null);
        if (isEnteringDefeatRetry()) defeatView.panel.hidden = true;
        else defeatView.show(null);
        if (homeVisit) void restoreQuest().then(restored => {
          if (restored) return verifyQuestResume();
        });
      };
    },
  };
}

export function installOfflineSceneActions(runtime, {
  current, enterQuestScene, questSceneTransition, checkReady, partyView,
  questSelection, closeResult, retryQuest,
}) {
  runtime.registerOfflineSceneActions = (registry, otherHandlers = new Map()) => {
    const actions = new Map(otherHandlers);
    const displayed = (scene, execute) => context => {
      if (!current() || ![scene].flat().includes(runtime.active?.scene))
        return fail("画面が変更されました。");
      return execute(context);
    };
    const sameScene = execute => context => context.sceneOwnsTransition
      ? fail("この操作にはScene遷移を設定できません。") : execute();
    const navigate = name => async ({continueTransition}) => {
      if (!continueTransition) return enterQuestScene(name);
      const ready = await checkReady(name);
      return ready.ok ? continueTransition(name) : ready;
    };
    const handlers = [
      ["start_game", "title", navigate("user/home")],
      ["save_quest_party", "quest/quest_edit_formation", () => partyView.saveParty(), true],
      ["start_quest", "quest/quest_select", ({continueTransition}) =>
        questSelection.startSelected((questId, revision) => runtime.startOfflineQuest(questId, revision,
          continueTransition && ((scene, authorization, stage) =>
            continueTransition(scene, authorization ?? questSceneTransition, stage))))],
      ["close_quest_result", ["quest/quest_result", "quest/quest_battle"], ({continueTransition}) => closeResult(continueTransition)],
      ["retry_quest", "quest/quest_battle", ({continueTransition}) => retryQuest(continueTransition)],
    ];
    for (const [action, scene, execute, staysOnScene] of handlers) {
      if (actions.has(action)) return Promise.resolve(fail("Actionが重複しています: " + action));
      actions.set(action, {kind:"button",scene,sameScene:staysOnScene,
        execute:displayed(scene, staysOnScene ? sameScene(execute) : execute)});
    }
    return runtime.loadBindings(registry, actions);
  };
}
