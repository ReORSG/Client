import {boundary, fail} from "../../shared/io.js";
import {prepareQuestRetirement, presentQuestRetirement} from "../battle/quest-retirement.js";
import {QUEST_DATA_CHANGED} from "./catalog-quest-inputs.js";

export async function advanceQuestWave(context, wave, storage, onRetired, current = () => true) {
  const expired = () => fail("クエストの進行操作が更新されました。");
  if (!current()) return expired();
  const input = context.readWaveInput(wave);
  if (!input) return fail(QUEST_DATA_CHANGED);
  if (context.savingWaves.has(wave)) return fail("QuestのWaveを切り替えています。");
  context.savingWaves.add(wave);
  try {
    const advanced = await boundary(async () => {
      if (!wave.awaiting_checkpoint()) {
        const retired = await presentQuestRetirement(context.retirements, wave, false, onRetired);
        if (!retired.ok) return retired;
        if (input.marker !== context.readCatalog().marker) return fail(QUEST_DATA_CHANGED);
        if (!current()) return expired();
        context.readCatalog().core.prepare_next_quest_wave(wave);
      }
      if (!current()) return expired();
      const saved = await context.saveWave(wave, storage, input, current);
      if (saved.ok && input.marker !== context.readCatalog().marker)
        return {...fail(QUEST_DATA_CHANGED), code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED",
          savedWaveIndex:wave.wave_index()};
      return saved;
    });
    return advanced.ok ? advanced.value : advanced;
  } finally {
    context.savingWaves.delete(wave);
  }
}
export async function finalizeQuest(context, wave, storage) {
  const input = context.readWaveInput(wave);
  if (!input) return fail(QUEST_DATA_CHANGED);
  if (context.savingWaves.has(wave)) return fail("Questの終了処理を実行中です。");
  context.savingWaves.add(wave);
  try {
    const retired = prepareQuestRetirement(context.retirements, wave, true);
    if (!retired.ok) return retired;
    if (input.marker !== context.readCatalog().marker) return fail(QUEST_DATA_CHANGED);
    const run = JSON.parse(wave.quest_run_id());
    if (!run.ok) return run;
    const rewards = cleared => {
      const {core, marker} = context.readCatalog();
      if (input.marker !== marker) return fail(QUEST_DATA_CHANGED);
      const result = JSON.parse(core.final_quest_rewards(wave, cleared));
      return result.ok ? {ok:true, value:result.value.rewards} : result;
    };
    const saved = await storage.finalize(run.value, wave.quest_id(), rewards, checkpoint =>
      input.marker === context.readCatalog().marker
        ? JSON.parse(wave.matches_committed_checkpoint(checkpoint)) : fail(QUEST_DATA_CHANGED));
    if (saved.ok) {
      context.detachClock(wave);
      const released = await boundary(() => storage.release());
      if (!released.ok)
        return {...released, exception:released.exception, kind:"reward_receive_pending",
          code:"QUEST_REWARD_LOCK_RELEASE_FAILED", questCleanupError:released.error};
      context.retirements.delete(wave);
      return {...saved, retiredObjects:retired.value};
    }
    return saved;
  } finally {
    context.savingWaves.delete(wave);
  }
}
export async function finalizeQuestDefeat(context, wave, storage) {
  const input = context.readWaveInput(wave);
  if (!input) return fail(QUEST_DATA_CHANGED);
  const identity = JSON.parse(wave.retry_identity());
  if (!identity.ok) return identity;
  const saved = await storage.finalizeDefeat(identity.value, checkpoint =>
    input.marker === context.readCatalog().marker
      ? JSON.parse(wave.matches_committed_checkpoint(checkpoint)) : fail(QUEST_DATA_CHANGED));
  if (saved.ok) context.detachClock(wave);
  return saved;
}

export async function abandonDefeatedQuest(context, wave, storage, current) {
  if (!context.readWaveInput(wave)) return fail(QUEST_DATA_CHANGED);
  if (context.savingWaves.has(wave)) return fail("Questの保存処理を実行中です。");
  const identity = JSON.parse(wave.retry_identity());
  if (!identity.ok) return identity;
  context.savingWaves.add(wave);
  try {
    const removed = await storage.deleteCheckpoint(identity.value.quest_run_id, true, identity.value, current);
    if (removed.ok) {
      context.forgetWave(wave);
      context.detachClock(wave);
      const released = await boundary(() => storage.release());
      if (!released.ok) return {...released, exception:released.exception,
        code:"QUEST_WITHDRAWAL_LOCK_RELEASE_FAILED", withdrawalCommitted:true, questCleanupError:released.error};
    }
    return removed;
  } finally {
    context.savingWaves.delete(wave);
  }
}
