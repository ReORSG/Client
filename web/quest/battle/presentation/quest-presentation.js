import {rustCore} from "../../../shared/rust-core.js";
import {fail, ok} from "../../../shared/io.js";
import {buildQuestFieldNodes} from "../field/quest-field-drawing.js";

export function formationPosition(...args) {
  return JSON.parse(rustCore().quest_geometry("formationPosition", JSON.stringify(args)));
}
export function viewOffset(...args) {
  return JSON.parse(rustCore().quest_geometry("viewOffset", JSON.stringify(args)));
}

export class QuestPresentation {
  #core = new (rustCore().QuestPresentationCore)();
  #initializedWave = null;
  dispose() { this.#core.free(); }
  adopt(prepared) {
    [this.#core, prepared.#core] = [prepared.#core, this.#core];
    this.#initializedWave = prepared.#initializedWave;
    prepared.dispose();
  }
  get camera() { return JSON.parse(this.#core.camera()); }
  elapsedSeconds() { return JSON.parse(this.#core.call("elapsedSeconds", "[]")).value; }
  project(...args) { return JSON.parse(this.#core.call("project", JSON.stringify(args))); }
  unproject(...args) { return JSON.parse(this.#core.call("unproject", JSON.stringify(args))); }
  setForeground(...args) { JSON.parse(this.#core.call("setForeground", JSON.stringify(args))); }
  advance(...args) { return JSON.parse(this.#core.call("advance", JSON.stringify(args))); }
  changeSpeed(...args) { return JSON.parse(this.#core.call("changeSpeed", JSON.stringify(args))); }
  zoom(...args) { return JSON.parse(this.#core.call("zoom", JSON.stringify(args))); }
  attackZoom(...args) { return JSON.parse(this.#core.call("attackZoom", JSON.stringify(args))); }
  damageShake(...args) { return JSON.parse(this.#core.call("damageShake", JSON.stringify(args))); }
  returnCamera(...args) { return JSON.parse(this.#core.call("returnCamera", JSON.stringify(args))); }
  resetCamera(...args) { JSON.parse(this.#core.call("resetCamera", JSON.stringify(args))); }
  shake(...args) { return JSON.parse(this.#core.call("shake", JSON.stringify(args))); }
  addCharacter(...args) { return JSON.parse(this.#core.call("addCharacter", JSON.stringify(args))); }
  initializeWave(wave, roster = wave.presentation_roster()) {
    const initialized = JSON.parse(this.#core.call("initializeWave", `[${roster}]`));
    if (initialized.ok) this.#initializedWave = null;
    return initialized;
  }
  ensureWave(wave, readRoster = () => wave.presentation_roster()) {
    const index = wave.wave_index();
    if (this.#initializedWave?.wave === wave && this.#initializedWave.index === index)
      return ok(null);
    const initialized = this.initializeWave(wave, readRoster());
    if (initialized.ok) this.#initializedWave = {wave,index};
    return initialized;
  }
  beginRequest(...args) { return JSON.parse(this.#core.call("beginRequest", JSON.stringify(args))); }
  jump(...args) { return JSON.parse(this.#core.call("jump", JSON.stringify(args))); }
  run(...args) { return JSON.parse(this.#core.call("run", JSON.stringify(args))); }
  character(...args) { return JSON.parse(this.#core.call("character", JSON.stringify(args))); }
  characterVisual(id) { return JSON.parse(this.#core.call("characterVisual", JSON.stringify([id]))); }
  characterMotionPhase(id) { return JSON.parse(this.#core.call("characterMotionPhase", JSON.stringify([id]))); }
  motionCommand(...args) { return JSON.parse(this.#core.call("motionCommand", JSON.stringify(args))); }
  hitCharacter(...args) { return JSON.parse(this.#core.call("hitCharacter", JSON.stringify(args))); }
  drawOrder(...args) { return JSON.parse(this.#core.call("drawOrder", JSON.stringify(args))); }
  fieldModels(actors, layout) {
    const roster = typeof actors === "string" ? actors : JSON.stringify(actors) ?? "null";
    const placement = JSON.stringify(layout) ?? "null";
    return JSON.parse(this.#core.call("fieldModels", `[${roster},${placement}]`));
  }
  beginRetirement(ids) { return JSON.parse(this.#core.call("beginRetirement", JSON.stringify([ids]))); }
  retirementPending() { return JSON.parse(this.#core.call("retirementPending", "[]")).value; }
  renderField(view, scene, actors, layout, localNodes) {
    const result = this.fieldNodes(actors, layout, localNodes);
    return result.ok ? view.setQuestField(scene, layout.layer, result.value) : result;
  }
  fieldNodes(actors, layout, localNodes) {
    const result = this.fieldModels(actors, layout);
    return result.ok ? ok(buildQuestFieldNodes(result.value, localNodes)) : result;
  }
  prepareField(actors, layout) {
    return JSON.parse(this.#core.call("prepareField", JSON.stringify([actors, layout])));
  }
  prepareInitialField(roster, layout) {
    const placement = JSON.stringify(layout) ?? "null";
    return JSON.parse(this.#core.call("prepareInitialField", `[${roster},${placement}]`));
  }
  preparedFieldNodes(localNodes) {
    const result = JSON.parse(this.#core.call("preparedFieldModels", "[]"));
    return result.ok ? ok(buildQuestFieldNodes(result.value, localNodes)) : result;
  }
  renderPreparedField(view, scene, layer, localNodes) {
    const result = this.preparedFieldNodes(localNodes);
    return result.ok ? view.setQuestField(scene, layer, result.value) : result;
  }
  setHome(...args) { return JSON.parse(this.#core.call("setHome", JSON.stringify(args))); }
  beginAttack(...args) { return JSON.parse(this.#core.call("beginAttack", JSON.stringify(args))); }
  startNormalAttack(id, options) {
    return JSON.parse(this.#core.call("startNormalAttack", JSON.stringify([id, options])));
  }
  startReactionAttack(id, options, kind) {
    return JSON.parse(this.#core.call("startReactionAttack", JSON.stringify([id, options, kind])));
  }
  releaseKnockoutCounter(id) {
    return JSON.parse(this.#core.call("releaseKnockoutCounter", JSON.stringify([id])));
  }
  scheduleReactionHit(movement, timing, hit) {
    return JSON.parse(this.#core.call("scheduleReactionHit", JSON.stringify([movement.id, movement.request, timing, hit])));
  }
  normalAttackVoice(...args) { return JSON.parse(this.#core.call("normalAttackVoice", JSON.stringify(args))); }
  voiceEvent(method,...args) { return JSON.parse(this.#core.call(method, JSON.stringify(args))); }
  cancel(...args) { return JSON.parse(this.#core.call("cancel", JSON.stringify(args))); }
  movementEvent(...args) { return JSON.parse(this.#core.call("movementEvent", JSON.stringify(args))); }
  missingAttackMovement(...args) { return JSON.parse(this.#core.call("missingAttackMovement", JSON.stringify(args))); }
  movementCurrent({id, request, name, serial = null}) {
    return JSON.parse(this.#core.call("movementCurrent",
      JSON.stringify([id, request, name, serial]))).value === true;
  }
  markMissingMovement({id, request, name, serial = null}) {
    return serial === null ? this.missingAttackMovement(id, request, name)
      : this.motionCommand(id, request, "missingMovement", {serial, name});
  }
  observeDrawnMovement({id, request, name, serial = null}, event = null) {
    return JSON.parse(this.#core.call("observeDrawnMovement", JSON.stringify([id, request, name, serial, event])));
  }
  completeMovement({id, request, name, serial = null}, event) {
    return serial === null ? this.movementEvent(id, request, name, event)
      : this.motionCommand(id, request, "complete", {serial, name, event});
  }
  async loadCharacterVisual(assets, gameAssets, movement) {
    const animation = await this.loadMovement(assets, movement);
    if (animation) return {kind:"animation", resource:animation};
    if (!this.movementCurrent(movement)) return null;
    const fallback = await gameAssets.readCharacterFallbackImage();
    // The missing movement can advance while the fallback image is loading.
    const current = JSON.parse(this.#core.call("requestCurrent",
      JSON.stringify([movement.id, movement.request]))).value === true;
    if (!current) {
      if (fallback.ok) fallback.value.close();
      return null;
    }
    if (!fallback.ok) throw new Error(fallback.error);
    return {kind:"image", resource:fallback.value};
  }
  async loadMovement(assets, {id, request, name, serial = null, model}) {
    const current = () => this.movementCurrent({id, request, name, serial});
    if (!current()) return null;
    if (model) {
      try {
        const animation = await assets.animation({...model, key: name});
        if (current()) return animation;
        animation.dispose();
        return null;
      } catch (error) {
        if (!current()) return null;
        if (!["MissingMovementError", "NotFoundError", "StaleDisplayModelError"].includes(error.name) &&
            error.cause?.name !== "NotFoundError") throw error;
      }
    }
    this.markMissingMovement({id, request, name, serial});
    return null;
  }
  continueAttack(...args) { return JSON.parse(this.#core.call("continueAttack", JSON.stringify(args))); }
  scheduleDamage(...args) { return JSON.parse(this.#core.call("scheduleDamage", JSON.stringify(args))); }
  scheduleTurnPoison(hit) {
    return JSON.parse(this.#core.call("scheduleTurnPoison", JSON.stringify([hit])));
  }
  scheduleNormalHit(...args) { return JSON.parse(this.#core.call("scheduleNormalHit", JSON.stringify(args))); }
  scheduleSkillHit(request, movements, hit) {
    return JSON.parse(this.#core.call("scheduleSkillHit", JSON.stringify([request, movements, hit])));
  }
  scheduleSkillHits(hits, movements) {
    return JSON.parse(this.#core.call("scheduleSkillHits", JSON.stringify([hits, movements])));
  }
  applyNormalHit(gameAssets, wave, index, request, timing) {
    const plan = gameAssets.prepareQuestNormalTargets(wave);
    if (!plan.ok) return plan;
    const target = plan.value.targets[index];
    if (!target) return fail("通常攻撃のヒット番号が不正です。");
    const planned = this.#normalHitDisplay(target, request, timing);
    if (!planned.ok) return planned;
    return this.#applyDisplayedNormalHit(planned.value, () => gameAssets.applyQuestNormalHit(wave, index));
  }
  applyPreparedNormalHits(plan, applyHit, timing) {
    const display = JSON.parse(this.#core.call("prepareNormalHitDisplays", JSON.stringify([plan.targets, timing])));
    if (!display.ok) return display;
    const records = [];
    for (const [index, request] of display.value.entries()) {
      const hit = applyHit(index);
      if (!hit.ok) return hit;
      if (!hit.value.missed || hit.value.evaded) {
        const scheduled = JSON.parse(this.#core.call("schedulePreparedNormalHit",
          JSON.stringify([plan.targets[index], request, timing, hit.value])));
        if (!scheduled.ok) return scheduled;
      }
      records.push({request, hit:hit.value});
    }
    return ok(records);
  }
  #normalHitDisplay(target, request, timing) {
    const id = target.target_instance;
    const confirmedTiming = {...timing, gx:target.gx, gy:target.gy, sideFlag:target.side_flag};
    const checked = JSON.parse(this.#core.call("validateNormalHitDisplay", JSON.stringify([id, request, confirmedTiming])));
    return checked.ok ? ok({id, request, timing:confirmedTiming}) : checked;
  }
  #applyDisplayedNormalHit({id, request, timing}, apply) {
    const hit = apply();
    if (!hit.ok || (hit.value.missed && !hit.value.evaded)) return hit;
    const scheduled = this.scheduleNormalHit(id, request, timing, hit.value);
    return scheduled.ok ? hit : scheduled;
  }
  takeDamageRecord(...args) { return JSON.parse(this.#core.call("takeDamageRecord", JSON.stringify(args))); }
  takeBattleDamage() { return JSON.parse(this.#core.call("takeBattleDamage", "[]")); }
  presentBattleDamage(record) {
    return JSON.parse(this.#core.call("presentBattleDamage", JSON.stringify([record])));
  }
  confirmKnockout(instance) {
    return JSON.parse(this.#core.call("confirmKnockout", JSON.stringify([instance])));
  }
  confirmHeal(heal) {
    return JSON.parse(this.#core.call("confirmHeal", JSON.stringify([heal])));
  }
  confirmSupport(update) {
    return JSON.parse(this.#core.call("confirmSupport", JSON.stringify([update])));
  }
  confirmRevival(update, display) {
    return JSON.parse(this.#core.call("confirmRevival", JSON.stringify([update,display])));
  }
  takeRevivalEvents() {
    return JSON.parse(this.#core.call("takeRevivalEvents", "[]")).value;
  }
  confirmStatusRelease(instance, released) {
    return JSON.parse(this.#core.call("confirmStatusRelease", JSON.stringify([instance, released])));
  }
  waveEndReadiness() {
    return JSON.parse(this.#core.call("waveEndReadiness", "[]")).value;
  }
  takeDamage(...args) { return JSON.parse(this.#core.call("takeDamage", JSON.stringify(args))); }
  clear(...args) {
    this.#initializedWave = null;
    JSON.parse(this.#core.call("clear", JSON.stringify(args)));
  }
}
