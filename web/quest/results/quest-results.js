import {boundary, fail, ok} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {finishStoryQuestReturn} from "../storage/story-viewing-storage.js";
import {readQuestContinueQuote} from "../storage/quest-storage.js";
import {waitForQuestAdmissionStage} from "../admission/quest-admission-loading.js";
import {QuestDefeatView} from "./quest-defeat-view.js";
import {QuestRewardView} from "./quest-reward-view.js";

export function mountQuestResultViews(runtime, {
  current, getHomeVisit, returnToQuestSelect, returnHome, restoreQuest, refreshGameData,
  enterQuestScene, questSceneTransition, runAdmission, itemIcon,
}) {
  const rewardView = new QuestRewardView(document.querySelector("#offline-quest-reward"),
    id => runtime.gameAssets.offlineItemLabel(id), async () => {
      if (getHomeVisit()) {
        const restored = await restoreQuest();
        if (restored && current()) await refreshGameData();
      }
      return returnToQuestSelect();
    }, () => runtime.gameAssets.characterChoices(), returnHome, async reward => {
      runtime.restoreQuestSelection?.(reward);
      await clearReturnedStory(reward);
    }, itemIcon);
  const defeatView = new QuestDefeatView(document.querySelector("#offline-quest-defeat"), returnToQuestSelect,
    () => window.confirm("撤退すると、このクエストの未受取報酬と再開データを失います。撤退しますか？"), returnHome,
    result => runtime.restoreQuestSelection?.(result));
  const isEnteringDefeatRetry = installQuestResults(runtime, {
    enterQuestScene, questSceneTransition, defeatView, rewardView, runAdmission,
  });
  return {rewardView, defeatView, isEnteringDefeatRetry};
}

async function clearReturnedStory(reward) {
  const generation = reward.return_context?.generation;
  if (!Number.isSafeInteger(generation) || generation < 0) return;
  const cleared = await finishStoryQuestReturn(generation, reward.quest_run_id, reward.quest_id);
  if (!cleared.ok) reportError("STORY_RETURN_RECOVERY_FAILED", {
    component:"quest", operation:"clear_acknowledged_story_return",
    detail:{diagnostic:cleared.code ?? cleared.reason}, exception:cleared.exception,
  });
}

export function installQuestResults(runtime, {enterQuestScene, questSceneTransition, defeatView, rewardView, runAdmission}) {
  let enteringDefeatRetry = false;
  const playConfirmedMotion = motion =>
    motion.ok && motion.value ? runtime.playQuestMovement(motion.value) : motion;
  const receive = async (reward, current) => {
    if (reward.reward_applied === true) return ok(reward);
    const attempt = await boundary(() => rewardView.apply(reward.quest_run_id, false, current, reward.saveGeneration));
    const received = attempt.ok ? attempt.value : attempt;
    return received.ok ? received : {...received, exception:received.exception,
      kind:"reward_receive_pending", rewardFailureKind:received.kind};
  };
  runtime.questResults = {
    receive,
    async retryAdmission(continueTransition, current, prepare) {
      enteringDefeatRetry = true;
      try {
        return await runAdmission({origin:runtime.active, continueTransition, current, prepare});
      } finally {
        enteringDefeatRetry = false;
      }
    },
    async defeat(choices, questId) {
      const scene = runtime.active;
      const battle = runtime.questBattle;
      const current = () => runtime.active === scene && runtime.questBattle === battle &&
        scene?.scene === "quest/quest_battle" && battle?.hasSavedResult("defeat");
      if (!current())
        return fail("確定済みの敗北結果を確認できません。");
      const attempt = await boundary(() => readQuestContinueQuote(null, questId));
      if (!current()) return fail("確定済みの敗北結果を確認できません。");
      const quote = attempt.ok ? attempt.value : attempt;
      if (!quote.ok) reportError("QUEST_CONTINUE_QUOTE_FAILED", {
        component:"quest", operation:"read_continue_quote", exception:quote.exception,
        detail:{quest_id:questId, diagnostic:quote.code ?? quote.error},
      });
      defeatView.show(choices, quote.ok ? quote.value : {unavailable_reason:"コンティニューに必要な聖王石の残高を確認できません。"});
      return ok(null);
    },
    async clear(reward, recoveryCurrent) {
      const battle = runtime.questBattle;
      const current = recoveryCurrent ?? (() => runtime.questBattle === battle && battle?.hasSavedResult("quest_clear"));
      if (!current()) return fail("確定済みのクエスト結果を確認できません。");
      if (recoveryCurrent) {
        const received = await receive(reward, current);
        if (!received.ok) return received;
        reward = reward.saveGeneration === undefined ? received.value : {...received.value, saveGeneration:reward.saveGeneration};
      }
      if (!current()) return fail("確定済みのクエスト結果を確認できません。");
      const entered = await enterQuestScene("quest/quest_result", () => ({...ok(null), canCommit:current}));
      if (entered.ok) rewardView.show(reward);
      return entered;
    },
    async retryScene(continueTransition, stage, admission) {
      const previous = enteringDefeatRetry;
      enteringDefeatRetry = true;
      try {
        const previousScene = runtime.active;
        if (previousScene?.scene === "quest/quest_battle") return ok(previousScene);
        const staged = admission ? waitForQuestAdmissionStage(stage, admission) : stage;
        const entered = continueTransition
          ? await continueTransition("quest/quest_battle", questSceneTransition, staged)
          : await enterQuestScene("quest/quest_battle", staged);
        if (runtime.active !== previousScene && runtime.active?.scene === "quest/quest_battle")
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
