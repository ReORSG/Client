import {boundary, fail, ok} from "../../shared/io.js";
import {hasBoundOperationSession, verifyLocalOperationSession} from "../../data/storage/offline-store.js";

export const QUEST_WAVE_TRANSITION_TIMEOUT_MS = 30_000;

function value(result) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function checkDisplay(result) {
  if (result?.ok === false) value(result);
}

export class QuestBattleController {
  #assets;
  #wave;
  #storage;
  #display;
  #results;
  #busy = false;
  #failure = null;
  #outcome = null;
  #endingPreparation = false;
  #clearShown = false;
  #finished = false;
  #retryPrepared = false;
  #retryFieldPrepared = false;
  #nextWaveSaved = false;
  #nextWaveDisplayReady = false;
  #waveRetired = false;
  #waveTimeoutDraining = false;
  #wavePreparation = null;
  #finalReward = null;
  #finalRetirements = [];
  #defeatSaved = false;
  #defeatResult = null;
  #defeatShown = false;
  #savedWaveIndex;
  #lifecycle = new AbortController();
  #release = null;

  constructor(assets, {wave, storage}, display, results = null) {
    this.#assets = assets;
    this.#wave = wave;
    this.#storage = storage;
    this.#display = display;
    this.#results = results;
    this.#savedWaveIndex = wave.wave_index?.();
  }

  async update({select = true} = {}) {
    if (this.signal.aborted) return ok(null);
    if (this.#failure) return this.#failure;
    if (this.#busy || this.#finished || !this.#assets.questForeground) return ok(null);
    this.#busy = true;
    try {
      if (this.#outcome) return await this.#finish();
      const updated = await boundary(() => this.#advance(select));
      if (this.signal.aborted) return ok(null);
      if (!updated.ok) {
        this.#failure = updated;
        return updated;
      }
      if (this.#outcome) return await this.#finish();
      return updated;
    } finally {
      this.#endWork();
    }
  }

  async retry(continueTransition) {
    if (!this.#canChooseDefeat()) return fail("現在は再挑戦できません。");
    this.#busy = true;
    try {
      const retried = await boundary(async () => {
        const prepare = async admission => {
          const scene = await this.#prepareDefeatRetry(admission ? undefined : continueTransition, admission);
          if (scene?.ok === false || scene?.noRoute) return scene;
          return this.#startDefeatRetry(scene, admission);
        };
        const scene = this.#results?.retryAdmission
          ? await this.#results.retryAdmission(continueTransition, () => !this.signal.aborted, prepare)
          : await prepare();
        if (scene?.ok === false || scene?.noRoute) {
          if (this.#results?.retryAdmission) this.#retryFieldPrepared = false;
          return scene;
        }
        this.#retryPrepared = false;
        this.#retryFieldPrepared = false;
        this.#outcome = null;
        this.#endingPreparation = false;
        this.#defeatSaved = false;
        this.#defeatResult = null;
        this.#defeatShown = false;
        this.#finished = false;
        return ok(null);
      });
      return retried.ok ? retried.value : retried;
    } finally {
      this.#endWork();
    }
  }

  async #startDefeatRetry(scene, admission) {
    const expired = () => admission?.beforeDeadline() === false;
    this.signal.throwIfAborted();
    if (expired()) return fail("クエストの準備期限を過ぎました。");
    this.#retryFieldPrepared ||= scene?.fieldPrepared === true;
    if (!this.#retryFieldPrepared && this.#results?.wave) value(this.#results.wave(this.#wave));
    const restarted = await this.#display.restart(this.#wave, this.#retryFieldPrepared);
    if (restarted?.ok === false) return restarted;
    this.signal.throwIfAborted();
    if (expired()) return fail("クエストの準備期限を過ぎました。");
    if (admission?.stillCurrent?.() === false) return fail("クエストの再挑戦操作が失効しました。");
    return this.#assets.activateQuestClock(this.#wave);
  }

  async #prepareDefeatRetry(continueTransition, admission) {
    const current = () => !this.signal.aborted && (!admission || admission.valid());
    const restore = (current, beforeAllocation) => {
      admission?.setStage("クエストの再挑戦データを準備中", "retry_checkpoint");
      return this.#restoreDefeatedWave(current, beforeAllocation);
    };
    if (!admission || !this.#display.stageRetry) {
      const restored = await restore(current);
      if (!restored.ok) return restored;
    }
    if (!admission) await this.#display.waitForForeground(this.signal);
    if (!current()) return fail("クエストの再挑戦操作が失効しました。");
    admission?.setStage("戦闘の表示素材を準備中", "battle_resources");
    const stage = this.#display.stageRetry?.(restore, current, admission);
    const scene = await this.#results?.retryScene?.(continueTransition, stage, admission);
    return continueTransition && scene?.ok && scene.value === null ? {...scene, noRoute:true} : scene;
  }

  async #restoreDefeatedWave(current, beforeAllocation) {
    if (!this.#retryPrepared) {
      const restored = await this.#assets.retryQuestWave(this.#wave, this.#storage, current, beforeAllocation);
      if (!restored.ok) return restored;
      this.#wave.free();
      this.#wave = restored.value;
      this.#savedWaveIndex = this.#wave.wave_index?.();
      this.#retryPrepared = true;
    }
    return ok(this.#wave);
  }

  async declineRetry() {
    if (!this.#canChooseDefeat() || this.#retryPrepared)
      return fail("現在は再挑戦を取り消せません。");
    this.#busy = true;
    try {
      const wave = this.#wave;
      const current = () => !this.signal.aborted && this.#wave === wave && this.#assets.questForeground;
      const removed = await this.#assets.abandonDefeatedQuest(wave, this.#storage, current);
      if (!removed.ok && !removed.withdrawalCommitted) return removed;
      this.#freeWave();
      this.#outcome = null;
      this.#endingPreparation = false;
      return removed.ok ? ok("abandoned") : removed;
    } finally {
      this.#endWork();
    }
  }

  #canChooseDefeat() {
    return !this.signal.aborted && !this.#busy && this.#finished
      && this.#outcome === "defeat" && this.#assets.questForeground;
  }

  get signal() { return this.#lifecycle.signal; }
  get completed() { return this.#finished && this.#outcome !== "defeat"; }
  get waveTransitionPending() { return this.#outcome === "next_wave"; }
  get waveTimeoutDraining() { return this.#waveTimeoutDraining; }
  get waveAwaitingDisplay() { return this.#waveRetired && !this.#nextWaveDisplayReady; }
  get acceptsInput() {
    return !this.#endingPreparation && !this.#outcome && !this.#finished && !this.#failure && !this.signal.aborted;
  }
  get stoppingWaveInput() { return this.#endingPreparation || this.waveTransitionPending; }
  get savedWaveIndex() { return this.#savedWaveIndex; }
  hasSavedResult(kind) {
    if (this.signal.aborted || this.#outcome !== kind) return false;
    return kind === "defeat" ? this.#defeatSaved : kind === "quest_clear" && this.#finalReward !== null;
  }
  get canRetryWaveEnd() {
    return !this.#failure && !this.#finished && !this.signal.aborted &&
      (this.#outcome === "next_wave" || this.#outcome === "quest_clear" || this.#outcome === "defeat");
  }

  dispose() {
    if (this.#release) return this.#release;
    this.#release = Promise.resolve(this.#wavePreparation).then(() => this.#storage.release());
    this.stopPresentation();
    return this.#release;
  }

  stopPresentation() {
    if (this.signal.aborted) return;
    this.#lifecycle.abort();
    if (this.#wave) this.#assets.detachQuestClock(this.#wave);
    if (!this.#busy) this.#freeWave();
  }

  #endWork() {
    this.#busy = false;
    if (this.signal.aborted) this.#freeWave();
  }

  #freeWave() {
    this.#wave?.free();
    this.#wave = null;
  }

  async #advance(select) {
    const decision = value(JSON.parse(this.#wave.evaluate_wave_end(
      JSON.stringify(this.#display.readiness()), performance.now())));
    if (decision === "wait") return null;
    if (decision === "begin_preparation" || decision === "resume_battle") {
      if (hasBoundOperationSession()) await verifyLocalOperationSession(true);
      this.signal.throwIfAborted();
      this.#endingPreparation = decision === "begin_preparation";
      if (this.#endingPreparation) this.#results?.stopWaveInput?.();
      checkDisplay(await this.#display.waveState?.(decision));
      return null;
    }
    if (decision?.broke_poor_boxes) {
      if (hasBoundOperationSession()) await verifyLocalOperationSession(true);
      this.signal.throwIfAborted();
      checkDisplay(await this.#display.poorBoxes(decision.broke_poor_boxes));
      return null;
    }
    if (decision !== "continue") {
      if (hasBoundOperationSession()) await verifyLocalOperationSession(true);
      this.signal.throwIfAborted();
      this.#outcome = decision;
      this.#assets.detachQuestClock?.(this.#wave);
      if (this.waveTransitionPending) {
        this.#results?.waveTransition?.(true);
      }
      return null;
    }
    if (select) value(this.#assets.selectQuestAction(this.#wave));
    const step = value(this.#assets.beginQuestStep(this.#wave));
    if (!step) return null;
    if (hasBoundOperationSession()) await verifyLocalOperationSession(true);
    this.signal.throwIfAborted();
    if (step.kind === "normal") await this.#normal(step);
    else if (step.kind === "ally_skill") {
      await this.#skill(step.skill);
      this.signal.throwIfAborted();
      if (this.#results?.heal) await this.#presentHeals(this.#wave.take_action_heal_display());
    }
    else if (step.kind === "forced_turn") await this.#reactions(step.reactions);
    else throw new Error("Questの行動種別が不正です。");
    if ((step.kind === "normal" || step.kind === "forced_turn") && this.#results?.heal)
      await this.#presentHeals(this.#wave.take_turn_heals());
    return step.kind;
  }

  async #presentHeals(records) {
    for (const heal of JSON.parse(records)) {
      await this.#waitForPresentation();
      value(await this.#results.heal(heal));
    }
  }

  async #waitForPresentation() {
    this.signal.throwIfAborted();
    if (!this.#assets.questForeground) {
      await this.#display.waitForForeground(this.signal);
    }
    this.signal.throwIfAborted();
  }

  async #skill(skill) {
    const updates = skill.support_updates ?? [];
    for (const update of updates) {
      if (update.previous_hp === 0 && update.hp > 0) this.#results?.revivePending?.(update);
    }
    checkDisplay(await this.#display.skill(skill));
    await this.#waitForPresentation();
    for (const update of updates) {
      if (update.hp <= 0) continue;
      const present = update.previous_hp === 0 ? this.#results?.revive : this.#results?.support;
      if (present) {
        await this.#waitForPresentation();
        value(await present(update));
      }
    }
  }

  async #normal(step) {
    if (step.enemy_skill) {
      await this.#skill(step.enemy_skill);
    } else {
      const plan = value(this.#assets.prepareQuestNormalTargets(this.#wave));
      let current = true;
      try {
        checkDisplay(await this.#display.normal(step, plan, index => {
          if (!current || this.signal.aborted || !this.#assets.questForeground)
            return fail("現在の攻撃を処理できません。");
          return this.#assets.applyQuestNormalHit(this.#wave, index);
        }));
      } finally {
        current = false;
      }
    }
    this.signal.throwIfAborted();
    await this.#display.waitForForeground(this.signal);
    this.signal.throwIfAborted();
    const {reactions, cover_knockout} = value(JSON.parse(this.#wave.complete_normal_action()));
    if (cover_knockout !== null && this.#results?.coverKnockout)
      value(await this.#results.coverKnockout(cover_knockout));
    this.signal.throwIfAborted();
    if (this.#results?.heal) await this.#presentHeals(this.#wave.take_action_heal_display());
    await this.#reactions(reactions);
  }

  async #reactions(reactions) {
    if (reactions.length === 0) return;
    await this.#display.waitForForeground?.(this.signal);
    this.signal.throwIfAborted();
    if (!this.#assets.questForeground) throw new Error("ターン反応を処理できません。");
    const poisonHits = [];
    for (const {instance_id, poison} of reactions) {
      if (!poison) continue;
      const hit = value(JSON.parse(this.#wave.resolve_turn_poison(instance_id)));
      if (hit !== null) poisonHits.push(hit);
    }
    for (const {instance_id, wake} of reactions) {
      if (wake) this.#wave.resolve_turn_wake(instance_id);
    }
    if (!this.signal.aborted && JSON.parse(this.#wave.battle_view()).turn_reactions_pending)
      throw new Error("未処理のターン反応があります。");
    if (this.#results?.poison) {
      for (const hit of poisonHits) value(this.#results.poison(hit));
    }
    for (const {instance_id, released_statuses} of reactions) {
      if (released_statuses?.length && this.#results?.statusRelease) {
        await this.#waitForPresentation();
        value(await this.#results.statusRelease(instance_id, released_statuses));
      }
    }
  }

  async #finish() {
    const result = await boundary(async () => {
      if (this.#outcome === "defeat") {
        if (!this.#defeatSaved) {
          const saved = await this.#assets.finalizeQuestDefeat(this.#wave, this.#storage);
          if (!saved.ok) return saved;
          this.#defeatSaved = true;
          this.#defeatResult = saved.value;
        }
        await this.#waitForPresentation();
        const choices = {
          result:this.#defeatResult,
          retry: continueTransition => this.retry(continueTransition),
          decline: () => this.declineRetry(),
        };
        if (!this.#defeatShown) {
          const shown = await this.#display.defeat?.(choices);
          if (shown?.ok === false) return shown;
          this.#defeatShown = true;
        }
        await this.#waitForPresentation();
        const displayed = await this.#results?.defeat?.(choices, this.#wave.quest_id?.());
        if (displayed?.ok === false) return {...displayed, kind:"defeat_scene_pending"};
        this.signal.throwIfAborted();
        this.#finished = true;
        return ok("defeat");
      }
      if (this.#outcome !== "next_wave" && this.#outcome !== "quest_clear")
        return fail("Questの終了種別が不正です。");
      if (this.#outcome === "next_wave") {
        const shown = await this.#showClear();
        return shown.ok ? this.#switchWave() : shown;
      }
      await this.#display.waitForForeground(this.signal);
      this.signal.throwIfAborted();
      if (this.#finalReward === null) {
        const saved = await this.#assets.finalizeQuest(this.#wave, this.#storage);
        if (!saved.ok) return saved;
        this.#finalReward = saved.value;
        this.#finalRetirements = saved.retiredObjects ?? [];
      }
      if (this.#results?.receive && this.#finalReward.reward_applied !== true) {
        const received = await this.#results.receive(this.#finalReward, () => !this.signal.aborted);
        if (!received.ok) return received;
        this.#finalReward = received.value;
      }
      const display = await boundary(async () => {
        const presentation = await this.#showFinalClear();
        if (!presentation.ok) return presentation;
        await this.#waitForPresentation();
        return this.#results?.clear?.(this.#finalReward);
      });
      const shown = display.ok ? display.value : display;
      if (shown?.ok !== true) {
        if (shown?.kind === "reward_receive_pending") return shown;
        return {...(shown ?? fail("クエスト結果画面が接続されていません。")),
          kind:"reward_scene_pending"};
      }
      this.signal.throwIfAborted();
      this.#finished = true;
      return ok({kind: "quest_clear", reward: this.#finalReward});
    });
    return result.ok ? result.value : result;
  }

  async #showFinalClear() {
    if (this.#finalRetirements.length) {
      this.signal.throwIfAborted();
      const attempt = await boundary(() => this.#display.retire([...this.#finalRetirements]));
      const retired = attempt.ok ? attempt.value : attempt;
      if (retired?.ok === false) return retired;
      this.#finalRetirements = [];
    }
    return this.#showClear();
  }

  async #showClear() {
    if (this.#clearShown) return ok(null);
    const attempt = await boundary(() => this.#display.clear(this.#outcome));
    const shown = attempt.ok ? attempt.value : attempt;
    if (shown?.ok === false) return shown;
    this.signal.throwIfAborted();
    this.#clearShown = true;
    return ok(null);
  }

  async #switchWave() {
    const acceptedAt = performance.now();
    const deadline = acceptedAt + QUEST_WAVE_TRANSITION_TIMEOUT_MS;
    const questId = this.#wave.quest_id?.();
    const originWave = this.#savedWaveIndex;
    const request = new AbortController();
    const abort = () => request.abort();
    let timeoutDetail;
    const expire = () => {
      if (request.signal.aborted) return;
      // Elapsed time = current monotonic time minus acceptance time.
      const elapsedMs = performance.now() - acceptedAt;
      if (elapsedMs < QUEST_WAVE_TRANSITION_TIMEOUT_MS) return;
      timeoutDetail = {stage:this.#nextWaveSaved ? "prepare_wave_display" : "prepare_wave_checkpoint",
        quest_id:questId, wave:originWave, elapsed_ms:Math.floor(elapsedMs),
        timeout_ms:QUEST_WAVE_TRANSITION_TIMEOUT_MS};
      this.#waveTimeoutDraining = true;
      abort();
      this.#results?.waveTimeout?.(timeoutDetail);
    };
    const current = () => !this.signal.aborted && !request.signal.aborted && performance.now() < deadline;
    const timedOut = () => {
      expire();
      return {...fail("次の Wave を制限時間内に開始できませんでした。"),
        code:"QUEST_WAVE_TRANSITION_TIMEOUT", timeoutDetail};
    };
    this.signal.addEventListener("abort", abort, {once:true});
    const visibility = globalThis.document;
    const page = globalThis.window;
    visibility?.addEventListener("visibilitychange", expire);
    page?.addEventListener("pageshow", expire);
    // Remaining delay = deadline minus current monotonic time, rounded up for the timer.
    const timer = setTimeout(expire, Math.max(0, Math.ceil(deadline - performance.now())));
    try {
      // The underlying work retains its locks until it settles, even after the deadline.
      this.#wavePreparation = Promise.resolve().then(() =>
        boundary(() => this.#prepareNextWave(current, request.signal)));
      const prepared = await this.#wavePreparation;
      this.signal.throwIfAborted();
      if (!current()) return timedOut();
      const result = prepared.ok ? prepared.value : prepared;
      if (!result.ok) return result;
      const activated = this.#assets.activateQuestClock(this.#wave);
      if (!current()) {
        this.#assets.detachQuestClock(this.#wave);
        this.signal.throwIfAborted();
        return timedOut();
      }
      if (!activated.ok) return activated;
      this.#nextWaveSaved = false;
      this.#nextWaveDisplayReady = false;
      this.#waveRetired = false;
      this.#outcome = null;
      this.#endingPreparation = false;
      this.#clearShown = false;
      this.#results?.waveTransition?.(false);
      return ok("next_wave");
    } finally {
      clearTimeout(timer);
      visibility?.removeEventListener("visibilitychange", expire);
      page?.removeEventListener("pageshow", expire);
      this.signal.removeEventListener("abort", abort);
      this.#waveTimeoutDraining = false;
      this.#wavePreparation = null;
    }
  }

  async #prepareNextWave(current, signal) {
    const expired = () => fail("次の Wave の準備要求が失効しました。");
    if (!current()) return expired();
    await this.#display.waitForForeground(signal);
    if (!current()) return expired();
    if (!this.#waveRetired) {
      this.#waveRetired = true;
      this.#results?.retiredWave?.();
    }
    if (!this.#nextWaveSaved) {
      const retire = objects => current() ? this.#display.retire(objects) : expired();
      const saved = await this.#assets.advanceQuestWave(this.#wave, this.#storage, retire, current);
      if (!saved.ok) {
        this.#savedWaveIndex = saved.savedWaveIndex ?? this.#savedWaveIndex;
        return saved;
      }
      this.#nextWaveSaved = true;
      this.#savedWaveIndex = this.#wave.wave_index?.();
    }
    if (!current()) return expired();
    if (!this.#assets.questForeground) await this.#display.waitForForeground(signal);
    if (!current()) return expired();
    if (!this.#nextWaveDisplayReady) {
      if (!this.#display.replacesWaveField && this.#results?.wave) value(this.#results.wave(this.#wave));
      const restarted = await this.#display.restart(this.#wave, false, current);
      if (restarted?.ok === false) return restarted;
      if (!current()) return expired();
      this.#nextWaveDisplayReady = true;
    }
    return ok(null);
  }
}
