import {boundary, fail, ok} from "../../shared/io.js";
import {DECODER, readVerifiedCatalogManifest} from "../../game-data/catalog/game-assets-files.js";
import {QUEST_DATA_CHANGED, readCatalogQuestInputs} from "./catalog-quest-inputs.js";
import {acquireQuestLease, checkStoryQuestProgress} from "./quest-storage.js";

export async function startCatalogQuestWave(context, questId, readStartInputs, {current = () => true, verifyParty, verifyResources, setStage, beforeAllocation,
  selectionStorage = null, returnSelection = {},
  // Unix epoch microseconds = browser wall-clock milliseconds × 1000.
  readClock = () => BigInt(Date.now()) * 1000n} = {}) {
  if (!current()) return fail("クエストの開始操作が更新されました。");
  const acquired = selectionStorage ? ok(selectionStorage) : await acquireQuestLease();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  const attempt = await boundary(() => prepareQuestStart(context, questId, readStartInputs, storage,
    {current, verifyParty, verifyResources, readClock, setStage, beforeAllocation, returnSelection, includeStory:!selectionStorage}));
  const started = attempt.ok ? attempt.value : attempt;
  if (started.ok) {
    const wave = started.value;
    const finished = await boundary(() => storage.finishSelection());
    const catalogCurrent = context.waves.get(wave)?.marker === context.readCatalog().marker;
    if (finished.ok && current() && catalogCurrent) return ok({wave, storage});
    let savedWaveIndex;
    context.waves.delete(wave);
    const cleanup = await boundary(async () => {
      try {
        try {
          savedWaveIndex = wave.wave_index();
        } finally {
          wave.free();
        }
      } finally {
        await storage.release();
      }
    });
    const stopped = finished.ok
      ? fail(catalogCurrent ? "クエストの開始操作が更新されました。" : QUEST_DATA_CHANGED)
      : finished;
    const failure = {...stopped, exception:stopped.exception, savedWaveIndex,
      code:savedWaveIndex === undefined ? "QUEST_CHECKPOINT_RECOVERY_REQUIRED" : finished.code};
    return cleanup.ok ? failure : {...failure, questCleanupError:cleanup.error};
  }
  if (selectionStorage) return started;
  const released = await boundary(() => storage.release());
  return released.ok ? started : {...started, exception:started.exception ?? released.exception,
    questCleanupError:released.error};
}
async function prepareQuestStart(context, questId, readStartInputs, storage, {current, verifyParty, verifyResources, readClock, setStage, beforeAllocation, returnSelection, includeStory}) {
  const marker = context.readCatalog().marker;
  if (!marker) return fail("検証済みのQuestデータがありません。");
  const ready = context.questReady(questId);
  if (!ready.ok) return ready;
  let preparedReturn = false;
  const started = await boundary(async () => {
    const active = () => marker === context.readCatalog().marker && current();
    const checkProgress = state => checkStoryQuestProgress(context.readCatalog().core, state, questId);
    if (!active()) return fail("クエストの開始操作が更新されました。");
    const recovered = await storage.recoveryState({includeStory});
    if (!recovered.ok) return recovered;
    if (recovered.value.kind === "story_viewing_pending")
      return {...fail("先に保存済みのストーリー閲覧を復旧してください。"), code:"QUEST_STORY_VIEWING_RECOVERY_REQUIRED"};
    if (recovered.value.kind !== "home") return fail("別のQuestの再開または報酬受け取りが必要です。");
    if (!active()) return fail("クエストの開始操作が更新されました。");
    const allowed = await storage.checkNewAdmission(questId, undefined, checkProgress);
    if (!allowed.ok) return allowed;
    const prepared = await storage.prepareQuestReturn(questId, returnSelection, active);
    if (!prepared.ok) return prepared;
    preparedReturn = true;
    if (!active()) return fail("クエストの開始操作が更新されました。");
    setStage?.("配布済みのクエストデータを検証中", "quest_data_validation");
    const manifest = await readVerifiedCatalogManifest(marker, "quest_manifest_missing");
    if (!manifest.ok) return manifest;
    if (!active()) return fail("クエストの開始操作が更新されました。");
    const plan = JSON.parse(context.readCatalog().core.initial_quest_inputs(questId, DECODER.decode(manifest.value)));
    if (!plan.ok) return plan;
    const input = await readCatalogQuestInputs(context.wasm, marker, plan.value, {current:active});
    if (!input.ok) return input;
    if (!active()) return fail("クエストの開始操作が更新されました。");
    const {quest} = input.value;
    setStage?.("保存状態と編成を確認中", "quest_start_inputs");
    const inputs = await readStartInputs();
    if (!inputs.ok) return inputs;
    if (!active()) return fail("クエストの開始操作が更新されました。");
    const {party_snapshot, party_revision, settings, partyId, questName} = inputs.value;
    const selected = await storage.checkNewAdmission(questId, partyId ?? null, checkProgress);
    if (!selected.ok) return selected;
    if (!active()) return fail("クエストの開始操作が更新されました。");
    const partyText = JSON.stringify(party_snapshot);
    const admission = JSON.parse(context.readCatalog().core.validate_quest_admission_party(questId, partyText));
    if (!admission.ok) return admission;
    const party = {schema_version:3, ...party_snapshot, revision:party_revision};
    const capacity = cleared => context.questRewardCapacity(questId, JSON.stringify(party), cleared);
    const verify = async () => {
      const partyCheck = verifyParty ? await verifyParty(party_revision) : ok(null);
      return partyCheck.ok && verifyResources ? verifyResources() : partyCheck;
    };
    if (beforeAllocation) {
      const candidates = JSON.parse(context.readCatalog().core.quest_admission_resources(questId, partyText));
      if (!candidates.ok) return candidates;
      const prepared = await beforeAllocation(candidates.value, active);
      if (!prepared.ok) return prepared;
    }
    if (marker !== context.readCatalog().marker) return fail(QUEST_DATA_CHANGED);
    if (!active()) return fail("クエストの開始操作が更新されました。");
    setStage?.("全 Wave の配置と開始状態を準備中", "quest_wave_preparation");
    const allocated = await storage.allocateRun(capacity, {
      current:active, verify, questId, partyId, checkProgress, questName,
    });
    if (!allocated.ok) return allocated;
    if (marker !== context.readCatalog().marker) return fail(QUEST_DATA_CHANGED);
    if (!active()) return fail("クエストの開始操作が更新されました。");
    const epochMicroseconds = readClock();
    const wave = context.readCatalog().core.prepare_initial_quest_wave(JSON.stringify({
      quest_id: questId, run_id: allocated.value, epoch_microseconds: String(epochMicroseconds),
      auto_mode: settings.auto_mode, speed: settings.speed_multiplier,
      party_snapshot, party_revision, fingerprints: plan.value.fingerprints,
    }), quest);
    try {
      setStage?.("Wave 1 の再開データを保存・検証中", "quest_checkpoint_save");
      const saved = await context.saveWave(wave, storage, {marker, quest, verify, newQuestId:questId, partyId, checkProgress}, active);
      if (!saved.ok) return saved;
      context.waves.set(wave, {marker, quest});
      return ok(wave);
    } finally {
      if (!context.waves.has(wave)) wave.free();
    }
  });
  const outcome = started.ok ? started.value : started;
  if (preparedReturn && !outcome.ok && outcome.code !== "QUEST_CHECKPOINT_RECOVERY_REQUIRED") {
    const cancelled = await storage.cancelQuestPreparation();
    if (!cancelled.ok) return {...outcome, questCleanupError:cancelled.error};
  }
  return outcome;
}
