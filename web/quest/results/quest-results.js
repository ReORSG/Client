import {fail, ok} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {waitForQuestAdmissionStage} from "../admission/quest-admission-loading.js";
import {QuestDefeatView} from "./quest-defeat-view.js";
import {QuestRewardView} from "./quest-reward-view.js";

export function mountQuestResultViews(runtime, {
  current, getHomeVisit, returnToQuestSelect, restoreQuest, refreshGameData,
  enterQuestScene, questSceneTransition, runAdmission,
}) {
  const rewardView = new QuestRewardView(document.querySelector("#offline-quest-reward"),
    id => runtime.gameAssets.offlineItemLabel(id), async () => {
      if (getHomeVisit()) {
        const restored = await restoreQuest();
        if (restored && current()) await refreshGameData();
      }
      return returnToQuestSelect();
    }, () => runtime.gameAssets.characterChoices());
  const defeatView = new QuestDefeatView(document.querySelector("#offline-quest-defeat"), returnToQuestSelect);
  const isEnteringDefeatRetry = installQuestResults(runtime, {
    enterQuestScene, questSceneTransition, defeatView, rewardView, runAdmission,
  });
  return {rewardView, defeatView, isEnteringDefeatRetry};
}

export function installQuestResults(runtime, {enterQuestScene, questSceneTransition, defeatView, rewardView, runAdmission}) {
  let enteringDefeatRetry = false;
  const playConfirmedMotion = motion =>
    motion.ok && motion.value ? runtime.playQuestMovement(motion.value) : motion;
  const enterSavedResult = kind => {
    const battle = runtime.questBattle;
    const current = () => runtime.questBattle === battle && battle?.hasSavedResult(kind);
    if (!current()) return fail("確定済みのクエスト結果を確認できません。");
    return enterQuestScene("result_quest", () => ({...ok(null), canCommit:current}));
  };
  runtime.questResults = {
    async retryAdmission(continueTransition, current, prepare) {
      enteringDefeatRetry = true;
      try {
        return await runAdmission({origin:runtime.active, continueTransition, current, prepare});
      } finally {
        enteringDefeatRetry = false;
      }
    },
    async defeat(choices) {
      const entered = await enterSavedResult("defeat");
      if (entered.ok) defeatView.show(choices);
      return entered;
    },
    async clear(reward) {
      const entered = await enterSavedResult("quest_clear");
      if (entered.ok) rewardView.show(reward);
      return entered;
    },
    async retryScene(continueTransition, stage, admission) {
      const previous = enteringDefeatRetry;
      enteringDefeatRetry = true;
      try {
        const previousScene = runtime.active;
        if (previousScene?.scene === "quest_battle") return ok(previousScene);
        const staged = admission ? waitForQuestAdmissionStage(stage, admission) : stage;
        const entered = continueTransition
          ? await continueTransition("quest_battle", questSceneTransition, staged)
          : await enterQuestScene("quest_battle", staged);
        if (runtime.active !== previousScene && runtime.active?.scene === "quest_battle")
          admission?.trackBattle(runtime.active);
        return entered.ok && entered.value && stage ? {...entered,fieldPrepared:true} : entered;
      }
      finally { enteringDefeatRetry = previous; }
    },
    waveTransition: pending => {
      if (pending) runtime.cancelQuestInput();
      const status = document.querySelector("#quest-wave-status");
      status.textContent = pending ? "次の Wave を準備しています。" : "";
      status.hidden = !pending;
    },
    waveTimeout: detail => {
      reportError("QUEST_WAVE_TRANSITION_TIMEOUT", {component:"quest", operation:"switch_wave", detail});
      const status = document.querySelector("#quest-wave-status");
      status.textContent = "次の Wave の準備が時間切れになりました。保存処理の終了を確認しています。";
      status.hidden = false;
    },
    retiredWave: () => runtime.questVoice.retireWave(),
    stopWaveInput: () => runtime.cancelQuestInput(),
    heal: event => {
      const motion = runtime.questPresentation.confirmHeal(event);
      return playConfirmedMotion(motion);
    },
    support: update => {
      const motion = runtime.questPresentation.confirmSupport(update);
      return playConfirmedMotion(motion);
    },
    revive: update => runtime.presentQuestRevival(update),
    revivePending: update => runtime.deferQuestRevivalHp(update),
    statusRelease: (instance, released) => {
      const motion = runtime.questPresentation.confirmStatusRelease(instance, released);
      return playConfirmedMotion(motion);
    },
    poison: hit => runtime.questPresentation.scheduleTurnPoison(hit),
    coverKnockout: instance => runtime.presentQuestKnockout(instance),
    wave: wave => {
      runtime.clearQuestFieldVisuals();
      return runtime.questPresentation.ensureWave(wave);
    },
  };

  return () => enteringDefeatRetry;
}
