import {boundary, fail, ok} from "../../../shared/io.js";
import {reportError} from "../../../shared/error-log.js";
import {EMPTY_CHARACTER_DISPLAY_SELECTIONS} from "../../display-settings/character-display-settings.js";
import {EMPTY_ENEMY_DISPLAY_SELECTIONS} from "../../display-settings/enemy-display-settings.js";

export class QuestFieldVisuals {
  #actorById = new Map();
  #visuals = new Map();
  #models = new Map();
  #pending = new Map();
  #retired = new Set();
  #retirement = null;
  #questId;
  #waveIndex;
  #fallback = null;
  #closed = false;
  #mounted = false;
  #motionFailure = null;

  constructor(view, scene, presentation, gameAssets, layout, fallbackNode, allyOrientation, resources) {
    this.view = view;
    this.scene = scene;
    this.presentation = presentation;
    this.gameAssets = gameAssets;
    this.layout = layout;
    this.fallbackNode = fallbackNode;
    this.allyOrientation = allyOrientation;
    this.resources = resources;
  }

  async prepare(questId, wave, current) {
    const prepared = await boundary(async () => {
      if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
      let roster;
      const readRoster = () => roster ??= wave.presentation_roster();
      const initialized = this.presentation.ensureWave(wave, readRoster);
      if (!initialized.ok) throw new Error(initialized.error);
      this.#waveIndex = wave.wave_index?.();
      const actors = JSON.parse(readRoster()).map(actor => ({...actor,state:0}));
      for (const actor of actors) {
        if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
        const shown = this.presentation.characterVisual(actor.instance_id);
        if (!shown.ok) throw new Error(shown.error);
        if (shown.value.visible) await this.#load(questId, actor, shown.value.name, current);
      }
      if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
      const field = this.presentation.prepareInitialField(readRoster(), this.layout);
      if (!field.ok) throw new Error(field.error);
      this.#actorById = new Map();
      for (const actor of actors) {
        if (!this.#actorById.has(actor.instance_id)) this.#actorById.set(actor.instance_id, actor);
      }
      this.#questId = questId;
      return null;
    });
    if (!prepared.ok) this.destroy();
    return prepared.ok ? ok(this) : prepared;
  }

  initialNodes() {
    return this.presentation.preparedFieldNodes(id => {
      const resource = this.#visuals.get(id)?.resource;
      return resource?.evaluate ? this.#visualNodes(id, resource, resource.evaluate(0).nodes)
        : resource ? [resource] : [];
    });
  }

  #visualNodes(id, resource, nodes) {
    if (resource.isCurrentAsset?.() !== false) return nodes;
    const actor = this.actor(id);
    return actor && this.resources?.fallback ? [this.fallbackNode(this.resources.fallback, actor)] : [];
  }

  async #resolve(questId, actor, current) {
    if (this.resources) return this.resources.modelFor(actor);
    if (this.#models.has(actor.instance_id)) return this.#models.get(actor.instance_id);
    const resolved = await boundary(() => {
      if (!actor.ally) return this.gameAssets.enemyMovementModel(EMPTY_ENEMY_DISPLAY_SELECTIONS, questId, actor.id, "left");
      const orientation = typeof this.allyOrientation === "function"
        ? this.allyOrientation(actor) : this.allyOrientation;
      return orientation === "left" || orientation === "right"
        ? this.gameAssets.characterMovementModel(EMPTY_CHARACTER_DISPLAY_SELECTIONS, actor.id, orientation)
        : ok(null);
    });
    if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
    const selection = resolved.ok ? resolved.value : resolved;
    if (!selection.ok) this.#reportModelFailure("resolve_selection", selection, questId, actor);
    const model = selection.ok ? selection.value : null;
    this.#models.set(actor.instance_id, model);
    return model;
  }

  async #load(questId, actor, name, current, movement = null) {
    const model = await this.#resolve(questId, actor, current);
    if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
    const request = model && {...model, key:name};
    const borrowed = this.resources && request && this.resources.movement(request);
    if (borrowed) {
      this.#replace(actor.instance_id, {resource:borrowed, movement, start:null, completed:false});
      return;
    }
    const animation = request && !this.resources ? await boundary(() => this.view.assets.animation(request)) : null;
    if (animation?.ok) {
      if (!current() || this.#closed) {
        animation.value.dispose();
        throw new Error("Questの描画先が更新されました。");
      }
      this.#replace(actor.instance_id, {resource:animation.value, movement, start:null, completed:false});
      return;
    }
    if (!current() || this.#closed) throw new Error("Questの描画先が更新されました。");
    if (animation && animation.exception?.name !== "MissingMovementError") {
      this.#reportModelFailure("load_animation", animation, questId, actor, model);
      this.gameAssets.invalidateDisplayModel(model.structureRef, model);
      for (const [id, cached] of this.#models) {
        if (cached?.structureRef === model.structureRef && cached.file === model.file &&
            cached.fingerprint === model.fingerprint && cached.structureSha256 === model.structureSha256)
          this.#models.set(id, null);
      }
    }
    if (!this.#fallback && !this.resources) {
      const image = await this.gameAssets.readCharacterFallbackImage();
      if (!image.ok) throw new Error(image.error);
      if (!current() || this.#closed) {
        image.value.close();
        throw new Error("Questの描画先が更新されました。");
      }
      if (this.#fallback) image.value.close();
      else this.#fallback = image.value;
    }
    const fallback = this.fallbackNode(this.resources?.fallback ?? this.#fallback, actor);
    if (movement && movement.complete !== false) {
      const skipped = this.presentation.markMissingMovement(movement);
      if (!skipped.ok) throw new Error(skipped.error);
    }
    const followUp = movement?.serial != null && movement.complete !== false ? movement : null;
    this.#replace(actor.instance_id, {resource:fallback, movement:followUp, completed:false});
  }

  #reportModelFailure(stage, failure, questId, actor, model = null) {
    reportError(failure.code ?? "QUEST_DISPLAY_MODEL_FAILED", {
      component:"quest", operation:"display_model", exception:failure.exception,
      occurrence:failure.exception ?? failure,
      detail:{stage, path:model?.file, quest_id:questId, wave:this.#waveIndex, id:actor.id,
        master_kind:actor.ally ? "character" : "enemy",
        diagnostic:failure.exception?.name === "StaleDisplayModelError" ? "display_model_fingerprint_changed"
          : stage === "load_animation" ? "display_model_animation_unavailable" : "display_model_selection_unreadable"},
    });
  }

  #replace(id, next) {
    const previous = this.#visuals.get(id)?.resource;
    if (previous?.dispose) this.#retired.add(previous);
    this.#visuals.set(id, next);
  }

  async playMovement(movement) {
    const actor = this.actor(movement.id);
    if (!actor || this.#closed) return fail("Questの描画先が更新されました。");
    if (!this.presentation.movementCurrent(movement)) return ok(false);
    const token = Symbol();
    this.#pending.set(movement.id, token);
    const current = () => !this.#closed && this.view.current === this.scene
      && this.#pending.get(movement.id) === token && this.presentation.movementCurrent(movement);
    try {
      const loaded = await boundary(() => this.#load(this.#questId, actor, movement.name, current, movement));
      return current() ? loaded.ok ? ok(true) : loaded : ok(false);
    } finally {
      if (this.#pending.get(movement.id) === token) this.#pending.delete(movement.id);
    }
  }

  actor(id) { return this.#closed ? undefined : this.#actorById.get(id); }
  get questId() { return this.#questId; }

  presentDamage(record) {
    if (this.#closed) return Promise.resolve(ok(false));
    const motion = this.presentation.presentBattleDamage(record);
    return motion.ok && motion.value ? this.playMovement(motion.value) : Promise.resolve(motion);
  }
  presentRevival(update) {
    const actor = this.actor(update.instance_id);
    if (!actor || this.#closed) return fail("Questの蘇生対象を表示できません。");
    const movement = this.presentation.confirmRevival(update,
      {side:actor.ally ? "RIGHT" : "LEFT",hasFace:false});
    return movement.ok && movement.value ? this.playMovement(movement.value) : movement;
  }

  presentDamageBatch(records) {
    for (const record of records) {
      void boundary(() => this.presentDamage(record)).then(result => {
        const displayed = result.ok ? result.value : result;
        if (!displayed.ok && !this.#closed) this.#motionFailure ??= displayed;
      });
    }
  }

  retire(ids, signal) {
    if (this.#closed || signal?.aborted) return Promise.resolve(fail("Questの退場表示が中断されました。"));
    const visible = ids.filter(id => this.#visuals.has(id));
    if (!visible.length) return Promise.resolve(ok(null));
    const begun = this.presentation.beginRetirement(visible);
    if (!begun.ok) return Promise.resolve(begun);
    if (this.#retirement) return this.#retirement.promise;
    let resolve;
    const promise = new Promise(complete => { resolve = complete; });
    const abort = () => this.#finishRetirement(fail("Questの退場表示が中断されました。"));
    this.#retirement = {visible, promise, resolve, signal, abort};
    signal?.addEventListener("abort", abort, {once:true});
    return promise;
  }

  #finishRetirement(result) {
    const retirement = this.#retirement;
    if (!retirement) return;
    this.#retirement = null;
    retirement.signal?.removeEventListener("abort", retirement.abort);
    if (result.ok) {
      for (const id of retirement.visible) {
        const resource = this.#visuals.get(id)?.resource;
        if (resource?.dispose) this.#retired.add(resource);
        this.#visuals.delete(id);
      }
    }
    retirement.resolve(result);
  }

  render(seconds) {
    if (this.#closed) return fail("Questの描画先が更新されました。");
    if (this.#motionFailure) {
      this.#finishRetirement(this.#motionFailure);
      return this.#motionFailure;
    }
    const completed = [];
    const rendered = this.presentation.renderPreparedField(this.view, this.scene, this.layout.layer, id => {
      const visual = this.#visuals.get(id);
      if (!visual) return [];
      if (!visual.resource.evaluate) {
        if (visual.movement && !visual.completed) completed.push({visual});
        return [visual.resource];
      }
      visual.start ??= seconds;
      const frame = visual.resource.evaluate(seconds - visual.start);
      if (visual.movement && visual.movement.complete !== false && !visual.completed
        && (frame.finished || frame.loopCompleted))
        completed.push({visual,event:frame.finished ? 1 : 2});
      // Keep the original movement completion timing when only its images are stale.
      return this.#visualNodes(id, visual.resource, frame.nodes);
    });
    if (!rendered.ok) {
      this.#finishRetirement(rendered);
      return rendered;
    }
    if (this.#retirement && !this.presentation.retirementPending()) this.#finishRetirement(ok(null));
    this.#mounted = true;
    this.#releaseRetired();
    for (const {visual,event} of completed) {
      if (event === undefined) {
        if (this.presentation.movementCurrent(visual.movement)) continue;
        const actor = this.presentation.characterVisual(visual.movement.id);
        if (!actor.ok) return actor;
        visual.completed = true;
        this.#continueMovement(visual.movement, actor.value);
        continue;
      }
      if (!this.presentation.movementCurrent(visual.movement)) continue;
      const delivered = this.presentation.completeMovement(visual.movement, event);
      if (!delivered.ok) return delivered;
      visual.completed = true;
      this.#continueMovement(visual.movement, delivered.value);
    }
    return rendered;
  }

  #continueMovement(movement, next) {
    if (movement.serial == null || !next?.visible || next.serial === movement.serial ||
        this.#pending.has(movement.id)) return;
    const {id, request} = movement;
    void this.playMovement({id, request, name:next.name, serial:next.serial, complete:next.locked})
      .then(result => { if (!result.ok && !this.#closed) this.#motionFailure = result; });
  }

  #releaseRetired() {
    for (const resource of this.#retired) {
      for (const image of resource.images) this.view.renderer.release(image);
      resource.dispose();
    }
    this.#retired.clear();
  }

  destroy(clear = true) {
    if (this.#closed) return;
    this.#closed = true;
    this.#finishRetirement(fail("Questの退場表示が中断されました。"));
    if (clear && this.#mounted && this.view.current === this.scene) this.view.setQuestField(this.scene, this.layout.layer, []);
    for (const {resource} of this.#visuals.values()) {
      if (resource.dispose) this.#retired.add(resource);
    }
    this.#releaseRetired();
    if (this.#fallback) {
      this.view.renderer.release(this.#fallback);
      this.#fallback.close();
      this.#fallback = null;
    }
    this.#visuals.clear();
    this.#actorById.clear();
  }
}
