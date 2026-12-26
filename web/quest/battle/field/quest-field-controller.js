import {fail, ok} from "../../../shared/io.js";
import {QuestPresentation} from "../presentation/quest-presentation.js";
import {QuestFieldVisuals} from "./quest-field-visuals.js";
import {presentNormalAction, presentNormalMotion} from "../actions/quest-normal-motion.js";
import {prepareQuestNormalEffects, startNormalEffect} from "../actions/quest-effect.js";
import {prepareQuestDisplayModels} from "../presentation/quest-display-preparation.js";
import {prepareQuestVoices} from "../voice/quest-voice-preparation.js";

export function installQuestFieldController(runtime, view) {
  runtime.prepareQuestDisplayModels = async (wave, allyOrientation, current, prepareNormalEffects, {setStage, signal, resources}, plan) => {
    const options = {assets:view.assets, gameAssets:runtime.gameAssets, allyOrientation, current, signal, plan,
      registerAssetCheck:resources?.registerAssetCheck};
    const models = await prepareQuestDisplayModels(wave, options);
    if (!models.ok) return models;
    let effects, voices;
    let prepared = false;
    try {
      if (prepareNormalEffects) {
        setStage("全 Wave の通常攻撃エフェクトを準備中", "attack_effects");
        effects = await prepareQuestNormalEffects(wave, options);
        if (!effects.ok) return effects;
      }
      setStage("クエストのボイスを準備中", "quest_voice");
      voices = await prepareQuestVoices(wave, options);
      if (!voices.ok) return voices;
      prepared = true;
      return ok({...models.value, normalEffects:effects?.value, voices:voices.value.voices, dispose});
    } finally {
      if (!prepared) dispose();
    }
    function dispose(release) {
      try { voices?.value?.dispose(); }
      finally {
        try { effects?.value?.dispose(release); }
        finally { models.value.dispose(release); }
      }
    }
  };
  runtime.presentQuestField = (scene, actors, layout, localNodes) =>
    runtime.questPresentation.renderField(view, scene, actors, layout, localNodes);
  let questField = null;
  let displayResources = null;
  const invalidateAssets = ({detail}) => {
    displayResources?.invalidate?.(detail.path);
    displayResources?.normalEffects?.invalidate?.(detail.path);
  };
  view.assets?.assetEvents?.addEventListener("asset_invalidated", invalidateAssets);
  const releaseImage = image => view.renderer.release(image);
  runtime.questFieldActor = instance => questField?.actor(instance);
  runtime.prepareNormalAttackEffect = async (actor, motion, movement, start) => {
    const field = questField;
    const battle = runtime.questBattle;
    const current = () => Boolean(field && questField === field && battle && runtime.questBattle === battle &&
      !battle.signal.aborted && runtime.questPresentation.movementCurrent(movement));
    if (!current()) return fail("Questの演出先が更新されました。");
    const selection = runtime.gameAssets.questAttackEffect(field.questId, actor.id, actor.ally, {
      hasTarget:false,bossType:actor.boss_type ?? 0,trayType:motion.trayType,side:actor.ally ? "RIGHT" : "LEFT",
    });
    const effects = displayResources?.normalEffects;
    const prepared = await startNormalEffect({selection,current,start,
      load:name => effects ? effects.borrow(name) : view.assets.attackEffect(name)});
    return prepared.ok ? ok({type:motion.type,...prepared.value}) : prepared;
  };
  let fieldRequest = 0;
  let questDamage = null;
  runtime.bindQuestDamagePresentation = handler => {
    if (!view.current || typeof handler !== "function") return fail("Questの被弾表示先が見つかりません。");
    const binding = {scene:view.current, handler};
    questDamage = binding;
    return ok(() => {
      if (questDamage === binding) questDamage = null;
    });
  };
  const disposeQuestField = () => {
    fieldRequest++;
    questField?.destroy();
    questField = null;
  };
  runtime.clearQuestFieldVisuals = disposeQuestField;
  runtime.presentQuestRetirement = ids => questField
    ? questField.retire(ids, runtime.questBattle?.signal) : Promise.resolve(ok(null));
  runtime.playQuestMovement = movement => questField
    ? questField.playMovement(movement) : Promise.resolve(fail("Questの描画先が見つかりません。"));
  runtime.presentQuestDamage = record => {
    if (!questField) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return questField.presentDamage(record);
  };
  runtime.presentQuestKnockout = instance => {
    if (!questField) return fail("Questの描画先が見つかりません。");
    const motion = runtime.questPresentation.confirmKnockout(instance);
    return motion.ok && motion.value ? questField.playMovement(motion.value) : motion;
  };
  runtime.presentQuestRevival = update => questField
    ? questField.presentRevival(update) : fail("Questの描画先が見つかりません。");
  const nextQuestFrame = signal => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let pending;
    const cancel = () => {
      cancelAnimationFrame(pending);
      reject(signal.reason);
    };
    const check = () => {
      if (!runtime.gameAssets.questForeground) {
        pending = requestAnimationFrame(check);
        return;
      }
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    signal.addEventListener("abort", cancel, {once:true});
    pending = requestAnimationFrame(check);
  });
  runtime.waitForQuestForeground = async signal => {
    signal.throwIfAborted();
    while (!runtime.gameAssets.questForeground) await nextQuestFrame(signal);
  };
  runtime.presentQuestNormalMotion = (actor, options, callbacks) => {
    if (!questField || !runtime.questBattle) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return presentNormalMotion(runtime.questPresentation, questField, actor, options, {
      ...callbacks, nextFrame:nextQuestFrame, signal:runtime.questBattle.signal,
    });
  };
  runtime.presentQuestNormalAction = (actor, plan, applyHit, options, callbacks) => {
    if (!questField || !runtime.questBattle) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return presentNormalAction(runtime.questPresentation, questField, actor, plan, applyHit, options, {
      ...callbacks, nextFrame:nextQuestFrame, signal:runtime.questBattle.signal,
    });
  };
  runtime.scheduleQuestSkillHits = (skill, movements) => {
    if (!questField || !runtime.questBattle || runtime.questBattle.signal.aborted)
      return fail("Questの演出先が見つかりません。");
    return runtime.questPresentation.scheduleSkillHits(skill.hits, movements);
  };
  runtime.prepareQuestFieldVisuals = async (wave, layout, fallbackNode, allyOrientation, stillCurrent = () => true) => {
    const scene = view.current;
    if (!scene) return fail("Questの描画先が見つかりません。");
    const request = ++fieldRequest;
    const current = () => stillCurrent() && view.current === scene && request === fieldRequest;
    const prepared = await runtime.stageQuestField(wave, scene, current, layout, fallbackNode, allyOrientation);
    if (!prepared.ok) return prepared;
    let published = false;
    try {
      if (!current()) return fail("Questの描画先が更新されました。");
      const drawn = view.setQuestField(scene, layout.layer, prepared.value.nodes);
      if (!drawn.ok) return drawn;
      prepared.value.publish();
      published = true;
      return ok(null);
    } finally {
      if (!published) prepared.value.dispose();
    }
  };
  runtime.stageQuestField = async (wave, target, current, layout, fallbackNode, allyOrientation, sceneEntry = false, resources) => {
    if (!Number.isSafeInteger(layout.layer) || layout.layer < 0)
      return fail("Questの描画レイヤーが不正です。");
    const presentation = new QuestPresentation();
    const field = new QuestFieldVisuals(view, target, presentation, runtime.gameAssets,
      layout, fallbackNode, allyOrientation, resources ?? displayResources);
    const disposeField = () => {
      try { field.destroy(); }
      finally { presentation.dispose(); }
    };
    let ready = false;
    try {
      const prepared = await field.prepare(wave.quest_id(), wave, current);
      if (!prepared.ok) return prepared;
      const nodes = field.initialNodes();
      if (!nodes.ok) return nodes;
      if (sceneEntry) target.questField = {layer:layout.layer, nodes:nodes.value};
      ready = true;
      return ok({
        dispose() {
          try { disposeField(); }
          finally { resources?.dispose(releaseImage); }
        },
        nodes:nodes.value,
        publish() {
          if (sceneEntry) delete target.questField;
          questField?.destroy(false);
          if (resources) {
            displayResources?.dispose(releaseImage);
            displayResources = resources;
            runtime.questVoice?.setPreparedVoices(resources.voices);
          }
          runtime.questPresentation.adopt(presentation);
          field.presentation = runtime.questPresentation;
          runtime.questPresentation.setForeground(!document.hidden);
          questField = field;
        },
      });
    } finally {
      // The caller owns the prepared resources until this stage succeeds.
      if (!ready) disposeField();
    }
  };
  return {
    get preparedPortrait() { return displayResources?.fallback; },
    disconnectAssets() { view.assets?.assetEvents?.removeEventListener("asset_invalidated", invalidateAssets); },
    dispose() {
      try { disposeQuestField(); }
      finally {
        runtime.questVoice?.setPreparedVoices(null);
        displayResources?.dispose(releaseImage);
        displayResources = null;
      }
    },
    clearDamage() { questDamage = null; },
    get hasField() { return questField !== null; },
    renderFrame() {
    if (questField && runtime.gameAssets.questForeground) {
      const drawn = questField.render(runtime.questPresentation.elapsedSeconds());
      if (!drawn.ok) throw new Error(drawn.error);
    }
    const damageHandler = questDamage && questDamage.scene === view.current ? questDamage.handler : null;
    if ((questField || damageHandler) && runtime.gameAssets.questForeground) {
      const ready = runtime.questPresentation.takeBattleDamage();
      if (!ready.ok) throw new Error(ready.error);
      if (ready.value.length) {
        if (damageHandler) damageHandler(ready.value);
        else questField?.presentDamageBatch(ready.value);
      }
    }
    },
  };
}
