import {fail, ok} from "../../shared/io.js";
import {questBattleEntry} from "../admission/quest-entry.js";
import {presentQuestSkill} from "./actions/quest-skill-motion.js";

export function installQuestBattleScene(runtime, {sceneIndex, enterScene, currentScene}) {
  runtime.registerQuestBattleScene = ({scene, layout, fallbackNode, allyOrientation, display, normal, skill}) => {
    if (scene !== "quest/quest_battle")
      return {...fail("Quest戦闘の正式Sceneは quest_battle です。"), code:"QUEST_BATTLE_SCENE_MISMATCH"};
    if (!sceneIndex.scenes.some(entry => entry.scene_name === scene))
      return {...fail("クエストの戦闘 Scene が配布目録にありません。"), code:"QUEST_BATTLE_SCENE_UNLISTED"};
    if (!layout || typeof fallbackNode !== "function" ||
        !["left", "right"].includes(allyOrientation) || typeof display?.readiness !== "function" ||
        typeof display?.clear !== "function")
      return fail("クエストの戦闘画面を準備できません。");
    const adapter = {...display};
    adapter.retire = ids => runtime.presentQuestRetirement(ids);
    if (typeof adapter.waitForForeground !== "function")
      adapter.waitForForeground = runtime.waitForQuestForeground;
    if (!adapter.poorBoxes) {
      adapter.poorBoxes = async ids => {
        const battle = runtime.questBattle;
        for (const id of ids) {
          if (!battle || battle.signal.aborted || runtime.questBattle !== battle)
            return fail("Questの演出先が更新されました。");
          const presented = await runtime.presentQuestKnockout(id);
          if (!presented.ok) return presented;
        }
        return ok(null);
      };
    }
    if (!adapter.normal) {
      if (typeof normal?.options !== "function" || typeof normal.canContinue !== "function" ||
          (typeof normal.prepareEffect !== "function" && typeof normal.playEffect !== "function"))
        return fail("通常攻撃の演出設定がありません。");
      const prepareEffect = (attacker, motion, movement, targets, reaction) =>
        typeof normal.prepareEffect === "function"
          ? normal.prepareEffect(attacker, movement, targets, reaction)
          : runtime.prepareNormalAttackEffect(attacker, motion, movement,
            (resource, name, current) => normal.playEffect({resource, name, current, attacker, movement, targets, reaction}));
      adapter.normal = async (actor, plan, hit) => {
        const battle = runtime.questBattle;
        const shown = runtime.questFieldActor(actor.instance_id);
        if (!shown) return fail("通常攻撃の表示対象が見つかりません。");
        const attacker = {...shown, ...actor};
        const options = await normal.options(attacker, plan);
        if (!options.ok) return options;
        if (!battle || battle.signal.aborted || battle !== runtime.questBattle)
          return fail("Questの演出先が更新されました。");
        const motion = {...options.value, type:attacker.arms_type, trayType:actor.panel};
        return runtime.presentQuestNormalAction(attacker, plan, hit, motion, {
          prepareEffect: (movement, targets) => prepareEffect(attacker, motion, movement, targets),
          canContinue: phase => normal.canContinue(attacker, phase),
          prepareReaction: async (reactor, targets, reaction) => {
            const prepared = await normal.options(reactor, targets, reaction);
            if (!prepared.ok) return prepared;
            const options = {...prepared.value,type:reactor.arms_type,trayType:0};
            return ok({
              options,
              canContinue:phase => normal.canContinue(reactor, phase, reaction),
              prepareEffect:movement => prepareEffect(reactor, options, movement, targets, reaction),
            });
          },
          onConfirmedHits: normal.onConfirmedHits,
        });
      };
    }
    if (!adapter.skill) {
      if (typeof skill?.prepareEffect !== "function" || typeof skill?.finish !== "function")
        return fail("Skillの演出設定がありません。");
      adapter.skill = cast => {
        const battle = runtime.questBattle;
        return presentQuestSkill(cast, {
          prepareEffect: skill.prepareEffect,
          finish: skill.finish,
          scheduleHits: runtime.scheduleQuestSkillHits,
          current: () => battle && battle === runtime.questBattle && !battle.signal.aborted,
          waitForForeground: () => runtime.waitForQuestForeground(battle.signal),
        });
      };
    }
    return runtime.registerQuestBattleEntry(questBattleEntry({
      scene, display:adapter,
      enterScene,
      currentScene,
      prepareResources: (wave, current, admission, plan) => runtime.prepareQuestDisplayModels(wave, allyOrientation, current,
        !display.normal && typeof normal.prepareEffect !== "function", admission, plan),
      mount: (_id, wave, current) => runtime.prepareQuestFieldVisuals(wave, layout, fallbackNode, allyOrientation, current),
      stageField: (wave, target, current, resources) =>
        runtime.stageQuestField(wave, target, current, layout, fallbackNode, allyOrientation, true, resources),
      fieldReadiness: () => runtime.questPresentation.waveEndReadiness(),
    }));
  };
}
