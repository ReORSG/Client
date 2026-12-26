import {QuestClock} from "./quest-clock.js";
import {resumeQuestCheckpoint} from "../storage/quest-storage.js";
import {QUEST_DATA_CHANGED, saveCatalogQuestWave, verifyCatalogQuestCheckpoint} from "../storage/catalog-quest-inputs.js";
import {retryQuestWave, retrySavedQuest} from "../storage/quest-retry.js";
import {startCatalogQuestWave} from "../storage/quest-start.js";
import {abandonDefeatedQuest, advanceQuestWave, finalizeQuest, finalizeQuestDefeat} from "../storage/quest-wave-transitions.js";
import {boundary, fail, ok} from "../../shared/io.js";

export class CatalogQuestSession {
  #wasm;
  #readCore;
  #readMarker;
  #questReady;
  #questRewardCapacity;
  #verifyFollowers;
  #questWaves = new WeakMap();
  #questClock = new QuestClock();
  #advancingQuestWaves = new WeakSet();
  #pendingQuestRetirements = new WeakMap();

  constructor(wasm, {readCore, readMarker, questReady, questRewardCapacity, verifyFollowers}) {
    this.#wasm = wasm;
    this.#readCore = readCore;
    this.#readMarker = readMarker;
    this.#questReady = questReady;
    this.#questRewardCapacity = questRewardCapacity;
    this.#verifyFollowers = verifyFollowers;
  }

  get activeWave() { return this.#questClock.wave; }

  #readCatalog() { return {core:this.#readCore(), marker:this.#readMarker()}; }

  verifyQuestCheckpoint(checkpoint, options) {
    return verifyCatalogQuestCheckpoint(this.#wasm, () => this.#readCatalog(),
      (wave, input) => this.#questWaves.set(wave, input), checkpoint, {...options, verifyFollowers:this.#verifyFollowers});
  }
  #currentWaveInput(wave) {
    const input = this.#questWaves.get(wave);
    return input?.marker === this.#readMarker() ? input : null;
  }
  activateQuestClock(wave) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    this.#questClock.attach(wave);
    return ok(null);
  }
  detachQuestClock(wave) { this.#questClock.detach(wave); }
  setQuestForeground(value) { this.#questClock.setForeground(value); }
  resetQuestClock() { this.#questClock.reset(); }
  get questForeground() { return this.#questClock.foreground; }
  tickQuestClock(now) { this.#questClock.tick(now); }
  activeQuestBattleHud() {
    const wave = this.#questClock.wave;
    return wave ? this.#readCore().quest_battle_hud(wave) : null;
  }
  selectActiveQuestAction(manual) {
    const wave = this.#questClock.wave;
    return wave ? this.selectQuestAction(wave, manual) : ok(null);
  }
  changeActiveQuestOption(option, now) { this.#questClock.changeOption(option, now); }
  async resumeQuestWave(checkpointDigest, current = () => true, expectedGeneration) {
    const marker = this.#readMarker();
    const active = () => current() && marker === this.#readMarker();
    const resumed = await resumeQuestCheckpoint(checkpointDigest,
      (checkpoint, storage) => this.verifyQuestCheckpoint(checkpoint, {
        restore:true, current:active, beforeRestore:(questId, party) => storage.checkRewardCapacity(
          cleared => this.#questRewardCapacity(questId, JSON.stringify(party), cleared), questId),
      }), active, expectedGeneration);
    if (!resumed.ok || active()) return resumed;
    const {wave, storage} = resumed.value;
    this.#questWaves.delete(wave);
    let savedWaveIndex;
    const cleanup = await boundary(async () => {
      try {
        try { savedWaveIndex = wave.wave_index(); }
        finally { wave.free(); }
      } finally { await storage.release(); }
    });
    const expired = fail(marker === this.#readMarker() ? "クエストの再開操作が更新されました。" : QUEST_DATA_CHANGED);
    const recovery = {...expired, savedWaveIndex, code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED"};
    return cleanup.ok ? recovery : {...recovery, exception:cleanup.exception, questCleanupError:cleanup.error};
  }
  startQuestWave(questId, readStartInputs, options) {
    return startCatalogQuestWave({
      wasm:this.#wasm,
      readCatalog:() => this.#readCatalog(),
      questReady:id => this.#questReady(id),
      questRewardCapacity:(id, party, cleared) => this.#questRewardCapacity(id, party, cleared),
      saveWave:(wave, storage, input, current) => this.#saveQuestWave(wave, storage, input, current),
      waves:this.#questWaves,
    }, questId, readStartInputs, options);
  }
  #saveQuestWave(wave, storage, input, current = () => true) {
    return saveCatalogQuestWave(this.#wasm, this.#questStorageContext(), wave, storage, input, current);
  }
  prepareQuestNormalTargets(wave, origin) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#readCore().prepare_quest_normal_targets(wave, origin));
  }
  applyQuestNormalHit(wave, index) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#readCore().apply_quest_normal_hit(wave, index));
  }
  reserveQuestAllySkill(wave, instanceId) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#readCore().reserve_quest_ally_skill(wave, instanceId));
  }
  selectQuestAction(wave, manual = null) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    if (!this.#questClock.foreground) return ok(null);
    if (manual !== null) wave.tick_clock(performance.now());
    return JSON.parse(this.#readCore().select_quest_action(wave, JSON.stringify(manual)));
  }
  questBattleView(wave) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#readCore().quest_battle_view(wave));
  }
  executeQuestAllySkill(wave) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#readCore().execute_quest_ally_skill(wave));
  }
  takeQuestAction(wave) {
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#readCore().take_quest_action(wave));
  }
  beginQuestStep(wave) {
    if (!this.#questClock.foreground) return ok(null);
    if (!this.#currentWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
    return JSON.parse(this.#readCore().begin_quest_step(wave));
  }
  #questStorageContext() {
    return {
      readWaveInput:wave => this.#currentWaveInput(wave),
      readCatalog:() => this.#readCatalog(),
      savingWaves:this.#advancingQuestWaves,
      retirements:this.#pendingQuestRetirements,
      saveWave:(wave, storage, input, current) => this.#saveQuestWave(wave, storage, input, current),
      detachClock:wave => this.detachQuestClock(wave),
      readMarker:this.#readMarker,
      questRewardCapacity:(id, party, cleared) => this.#questRewardCapacity(id, party, cleared),
      verifyQuestCheckpoint:(checkpoint, options) => this.verifyQuestCheckpoint(checkpoint, options),
      forgetWave:wave => this.#questWaves.delete(wave),
    };
  }
  advanceQuestWave(wave, storage, onRetired, current) {
    return advanceQuestWave(this.#questStorageContext(), wave, storage, onRetired, current);
  }
  finalizeQuest(wave, storage) {
    return finalizeQuest(this.#questStorageContext(), wave, storage);
  }
  finalizeQuestDefeat(wave, storage) {
    return finalizeQuestDefeat(this.#questStorageContext(), wave, storage);
  }
  retryQuestWave(wave, storage, current, beforeAllocation) {
    return retryQuestWave(this.#questStorageContext(), wave, storage, current, beforeAllocation);
  }
  retrySavedQuest(expectedDigest, current, beforeAllocation, expectedGeneration) {
    return retrySavedQuest(this.#questStorageContext(), expectedDigest, current, beforeAllocation, expectedGeneration);
  }
  abandonDefeatedQuest(wave, storage, current) {
    return abandonDefeatedQuest(this.#questStorageContext(), wave, storage, current);
  }
}
