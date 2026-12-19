import {boundary, fail, ok} from "../../shared/io.js";
import {QUEST_DATA_CHANGED} from "./catalog-quest-inputs.js";
import {acquireQuestLease} from "./quest-storage.js";

export async function retrySavedQuest(context, expectedDigest, current = () => true, beforeAllocation, expectedGeneration) {
  const expired = () => fail("クエストの再挑戦操作が更新されました。");
  if (!current()) return expired();
  const marker = context.readMarker();
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  const attempt = await boundary(async () => {
    if (!current()) return expired();
    if (marker !== context.readMarker()) return fail(QUEST_DATA_CHANGED);
    const saved = await storage.recoveryState({continueFromDigest:expectedDigest, expectedGeneration});
    if (!current()) return expired();
    if (marker !== context.readMarker()) return fail(QUEST_DATA_CHANGED);
    if (!saved.ok) return saved;
    if (!["defeat_confirmation", "paid_continue"].includes(saved.value.kind) ||
        saved.checkpointDigest !== expectedDigest)
      return fail("再挑戦する保存データが更新されました。");
    return saveQuestRetry(context, storage, {...saved.value.result, party:saved.value.party},
      marker, current, beforeAllocation);
  });
  const retried = attempt.ok ? attempt.value : attempt;
  if (retried.ok) return ok({wave:retried.value, storage});
  const released = await boundary(() => storage.release());
  return released.ok ? retried : {...retried, exception:retried.exception ?? released.exception,
    questCleanupError:released.error};
}
async function saveQuestRetry(context, storage, identity, marker, current = () => true, beforeAllocation) {
  let prepared = null;
  const active = () => current() && marker === context.readMarker();
  const dispose = wave => {
    try {
      context.forgetWave(wave);
    } finally {
      wave.free();
    }
  };
  const attempt = await boundary(async () => {
    const {quest_id, party} = identity;
    const capacity = cleared => context.questRewardCapacity(quest_id, JSON.stringify(party), cleared);
    const saved = await storage.retryCheckpoint(identity, capacity, async checkpoint => {
      if (marker !== context.readMarker()) return fail(QUEST_DATA_CHANGED);
      if (!current()) return fail("クエストの再挑戦操作が更新されました。");
      if (prepared?.text === checkpoint) return beforeAllocation?.verifyLocked?.() ?? ok(null);
      const restored = await context.verifyQuestCheckpoint(checkpoint, {restore:true, current:active, assetStorageLocked:true});
      if (!restored.ok) return restored;
      const previous = prepared;
      prepared = {text: checkpoint, wave: restored.value};
      if (previous) dispose(previous.wave);
      if (!previous && beforeAllocation) {
        if (!active()) return fail("クエストの再挑戦操作が更新されました。");
        const resources = await beforeAllocation(undefined, active, prepared.wave, true);
        if (!resources.ok) return resources;
        const verified = await beforeAllocation.verifyLocked?.();
        if (verified && !verified.ok) return verified;
      }
      return ok(null);
    }, active);
    if (!saved.ok) return saved;
    if (prepared?.text !== saved.value) return fail("再挑戦の保存データを確認できませんでした。");
    if (!active()) return {
      ...fail(marker !== context.readMarker() ? QUEST_DATA_CHANGED : "クエストの再挑戦操作が更新されました。"),
      code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED", savedWaveIndex:prepared.wave.wave_index(),
    };
    return ok(prepared.wave);
  });
  const result = attempt.ok ? attempt.value : attempt;
  if (result.ok || !prepared) return result;
  const cleanup = await boundary(() => dispose(prepared.wave));
  return cleanup.ok ? result : {...result, exception:result.exception ?? cleanup.exception,
    questCleanupError:cleanup.error};
}

export async function retryQuestWave(context, wave, storage, current, beforeAllocation) {
  const input = context.readWaveInput(wave);
  if (!input) return fail(QUEST_DATA_CHANGED);
  if (context.savingWaves.has(wave)) return fail("Questの保存処理を実行中です。");
  context.savingWaves.add(wave);
  try {
    const identity = JSON.parse(wave.retry_identity());
    if (!identity.ok) return identity;
    const restored = await saveQuestRetry(context, storage, identity.value, input.marker, current, beforeAllocation);
    if (restored.ok) {
      context.detachClock(wave);
      context.forgetWave(wave);
    }
    return restored;
  } finally {
    context.savingWaves.delete(wave);
  }
}
