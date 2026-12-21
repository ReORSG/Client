import {boundary, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {QUEST_RUN_LOCK, QUEST_PARTY_LOCK, ASSET_STORAGE_WRITE_LOCKS, deletionPolicy, offlineTransaction, requireBuildWritesAllowed, verifyLocalOperationSession, withLocks} from "../data/storage/offline-store.js";
import {hasSavedQuestParties, readSavedQuestPlacementText, requireSettledQuestPartyEdit, synchronizeInitialQuestParties,
  verifySavedPlacementNames, classifySavedPlacementFailure} from "../quest/party/quest-party-storage.js";
import {hasActiveQuestCheckpoint, hasQuestCheckpointEvidence} from "../quest/storage/checkpoint-files.js";

const INVENTORY_PATH = ["settings", "gacha"];
const INVENTORY_FILE = "owned_characters.json";

async function inventoryCopy() {
  try {
    const directory = await opfsDirectory(INVENTORY_PATH);
    return await directory.getFileHandle(INVENTORY_FILE);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

function economyOperation(state, operation, ...args) {
  const result = JSON.parse(rustCore().quest_storage(JSON.stringify(state ?? null), operation, JSON.stringify(args)));
  if (!result.ok) throw Object.assign(new Error(result.error), {supportCode: result.code});
  return result.value;
}

function checkedInventory(state) {
  return economyOperation(state, "economyInventory").answer;
}

export async function requireSynchronizedInventory(state) {
  const handle = await inventoryCopy();
  const copy = await handle?.getFile();
  const expected = JSON.stringify(checkedInventory(state));
  if (!copy || copy.size !== new TextEncoder().encode(expected).byteLength || await copy.text() !== expected) {
    throw Object.assign(new Error("所持データを同期してから削除をやり直してください。"),
      {supportCode:"OFFLINE_INVENTORY_SYNC_REQUIRED"});
  }
}

function validateOfflineProgress(state) {
  const result = JSON.parse(rustCore().validate_offline_progress(JSON.stringify(state)));
  if (!result.ok) throw Object.assign(new Error(result.error), {supportCode:"OFFLINE_PROGRESS_INCOMPATIBLE"});
}

export function readOfflineOwnershipSettings() {
  return offlineTransaction((state, control) => {
    const generation = deletionPolicy("guard", control, null);
    if (state === undefined) return {answer:{mode:null, unlocked:false, generation}};
    validateOfflineProgress(state);
    return {answer:{mode:state.ownership_mode, unlocked:state.story_unlock_all, generation}};
  });
}

export function setOwnedSaleLocks(selections, locked, revision, current) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const inventory = await offlineTransaction(state => ({answer:checkedInventory(state)}), false, {existingOnly:true});
    const copy = await inventoryCopy();
    if (!copy || await (await copy.getFile()).text() !== JSON.stringify(inventory))
      throw new Error("所持データの同期が必要です。");
    return offlineTransaction((state, control) => {
      if (!current()) throw new Error("画面が変更されました。");
      deletionPolicy("guard", control, null);
      const result = economyOperation(state, "setOwnedSaleLocks", selections, locked, revision);
      return {state:result.state, answer:result.answer};
    }, true);
  });
}

export function setQuestHelper(selection, previous, revision, current) {
  return setOwnedReference("setQuestHelper", selection, previous, revision, current);
}

export function setLeader(selection, previous, revision, current) {
  return setOwnedReference("setLeader", selection, previous, revision, current);
}

function setOwnedReference(operation, selection, previous, revision, current) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (await hasActiveQuestCheckpoint()) throw new Error("クエストの保存を先に復旧してください。");
    return offlineTransaction((state, control) => {
      if (!current()) throw new Error("画面が変更されました。");
      deletionPolicy("guard", control, null);
      const result = economyOperation(state, operation, selection, previous, revision);
      return {state:result.state, answer:result.answer};
    }, true);
  });
}

export function setOwnedFollowers(current, prepare) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (await hasActiveQuestCheckpoint()) throw new Error("クエストの保存を先に復旧してください。");
    const calculate = await prepare();
    return offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      if (!current()) throw new Error("画面が変更されました。");
      const result = calculate(state);
      return result.state === null ? {answer:result.owned_unit_settings_revision}
        : {state:result.state, answer:result.owned_unit_settings_revision};
    }, true);
  });
}

export function ownedSale(selections, revision, expectedQuote, current, prepare) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (await hasActiveQuestCheckpoint()) throw new Error("クエストの保存を先に復旧してください。");
    const placement = await readSavedQuestPlacementText();
    if (!placement.ok || !placement.value) throw new Error("確定編成を確認できません。");
    const {state, generation} = await offlineTransaction((state, control) => {
      const generation = deletionPolicy("guard", control, null);
      return {answer:{state, generation}};
    }, false, {existingOnly:true});
    await requireSynchronizedInventory(state);
    const calculate = await prepare(placement.value, selections);
    const check = latest => {
      if (!current() || latest.inventory_revision !== revision) throw new Error("所持状態または画面が変更されました。");
      const result = calculate(latest);
      result.quote.generation = generation;
      return result;
    };
    if (expectedQuote === null) return ok(check(state).quote);
    const committed = await offlineTransaction((latest, control) => {
      deletionPolicy("guard", control, generation);
      const result = check(latest);
      if (JSON.stringify(result.quote) !== JSON.stringify(expectedQuote)) throw new Error("売却の確認内容が変更されました。");
      return {state:result.state, answer:result};
    }, true);
    const synced = await boundary(() => synchronizeInventory(committed.state.owned_characters, null));
    if (!synced.ok) return {...synced, kind:"recovery_required"};
    return ok(committed.quote);
  });
}

export function readAutoSaleLockRank() {
  return offlineTransaction(state => ({answer:economyOperation(state, "autoSaleLockRank").answer}),
    false, {existingOnly:true});
}

export function readLoadingSpriteSettings() {
  return offlineTransaction(state => {
    if (state === undefined) return {answer:{manual_allowed:false}};
    const result = JSON.parse(rustCore().offline_loading_sprite(JSON.stringify(state)));
    if (!result.ok) throw new Error(result.error);
    return {answer:result.value};
  }, false, {existingOnly:true});
}

export function setLoadingSpriteSelection(selection, previous, current) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], () =>
    offlineTransaction((state, control) => {
      if (!current()) throw new Error("画面が変更されました。");
      deletionPolicy("guard", control, null);
      const settings = JSON.parse(rustCore().offline_loading_sprite(JSON.stringify(state)));
      if (!settings.ok) throw new Error(settings.error);
      if (settings.value.selection !== previous) throw new Error("設定が変更されています。");
      const result = JSON.parse(rustCore().set_offline_loading_sprite(JSON.stringify(state), JSON.stringify(selection)));
      if (!result.ok) throw new Error(result.error);
      return {state:result.value, answer:selection};
    }, true));
}

export function setAutoSaleLockRank(rank, previous, current) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], () =>
    offlineTransaction((state, control) => {
      if (!current()) throw new Error("画面が変更されました。");
      deletionPolicy("guard", control, null);
      const result = economyOperation(state, "setAutoSaleLockRank", rank, previous);
      return {state:result.state, answer:result.answer};
    }, true));
}

async function synchronizeInventory(inventory, copy) {
  const text = JSON.stringify(inventory);
  if (copy) {
    try {
      if (await (await copy.getFile()).text() === text) return false;
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
  await requireBuildWritesAllowed();
  const directory = await opfsDirectory(INVENTORY_PATH, true);
  await writeFile(directory, INVENTORY_FILE, text);
  const saved = await (await directory.getFileHandle(INVENTORY_FILE)).getFile();
  if (await saved.text() !== text) throw new Error("所持データの保存内容を確認できません。");
  return true;
}

function observedTimeMilliseconds() {
  const clock = globalThis.performance;
  if (typeof clock?.now !== "function" || clock.timeOrigin === undefined) return Date.now();
  const origin = clock.timeOrigin;
  const elapsed = clock.now();
  return Number.isFinite(origin) && Number.isFinite(elapsed) ? origin + elapsed : null;
}

function drawSnapshot(state) {
  return economyOperation(state, "economySnapshot").answer;
}

async function finishDrawSnapshot(snapshot, readCopy, {repair = true} = {}) {
  if (!snapshot) return null;
  const synced = await boundary(async () => {
    const copy = await readCopy();
    if (repair) return synchronizeInventory(snapshot.inventory, copy);
    if (copy && await (await copy.getFile()).text() === JSON.stringify(snapshot.inventory)) return false;
    throw new Error("所持データの同期が必要です。");
  });
  return {
    state: ok(null), inventory: synced.ok ? ok(null) : synced,
    receiptIds: snapshot.history.ids,
    owned: synced.ok ? snapshot.inventory : null,
    balances: synced.ok ? snapshot.balances : null,
    recoveredDraw: synced.ok && synced.value ? snapshot.history.latest : null,
    latestDraw: synced.ok ? snapshot.history.latest : null,
  };
}

function requireUninitializedEconomy(initialized, copy) {
  if (initialized !== undefined || copy)
    throw new Error("オフライン経済の正本が見つかりません。初期化せず復旧を待機します。");
}

export function readOfflineDrawHistory() {
  return withLocks(["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const {snapshot, initialized} = await offlineTransaction((state, control, initialized) => {
      deletionPolicy("guard", control, null);
      return {answer:{snapshot:state === undefined ? null : drawSnapshot(state), initialized}};
    });
    if (!snapshot) requireUninitializedEconomy(initialized, await inventoryCopy());
    return finishDrawSnapshot(snapshot, inventoryCopy);
  }, {wait:true});
}

export async function normalizeInitialInventory(prepare) {
  const calculate = async write => {
    const placement = await readSavedQuestPlacementText();
    return offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      const after = state === undefined ? null : prepare(state, placement.ok ? placement.value : null);
      return write && after ? {state:after, answer:checkedInventory(after)} : {answer:after !== null};
    }, write, {operationActivity:false});
  };
  if (!await calculate(false)) return;
  await withLocks([QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (await hasActiveQuestCheckpoint()) throw new Error("クエストの保存を先に復旧してください。");
    const inventory = await calculate(true);
    if (inventory) await synchronizeInventory(inventory, await inventoryCopy());
  });
}

export async function readOfflineHomeProgress(project) {
  const saved = await offlineTransaction((state, control) => {
    deletionPolicy("guard", control, null);
    return {answer:state === undefined ? {present:false} : {present:true, value:project(state)}};
  });
  // The initialized economy in IndexedDB is authoritative, so ordinary Home reads need no asset writer locks.
  if (saved.present) return saved.value;
  return withLocks(["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const copy = await inventoryCopy();
    return offlineTransaction((state, control, initialized) => {
      deletionPolicy("guard", control, null);
      if (state !== undefined) return {answer:project(state)};
      requireUninitializedEconomy(initialized, copy);
      return {answer:ok(null)};
    });
  }, {wait:true});
}

// The selection request already owns both leases. Keep them active until IDB commits.
export function saveStoryViewing(runLease, economyLease, target, completed, isCurrentStory) {
  if (typeof completed !== "boolean")
    return Promise.resolve(fail("ストーリー閲覧の完了状態を確認できません。"));
  return writeStoryViewing(runLease, economyLease, target, isCurrentStory, async () => {
    if (await hasActiveQuestCheckpoint()) throw new Error("クエストの保存を先に復旧してください。");
    return (state, request) => rustCore().update_offline_story_viewing(state, request, completed);
  });
}

// The caller has stopped the outstanding preparation before attempting cancellation.
export function cancelStoryViewing(runLease, economyLease, target, isCurrentStory) {
  return writeStoryViewing(runLease, economyLease, target, isCurrentStory, async () => {
    const hasCheckpoint = await hasActiveQuestCheckpoint();
    return (state, request) => rustCore().cancel_offline_story_viewing(state, request, hasCheckpoint);
  });
}

function writeStoryViewing(runLease, economyLease, target, isCurrentStory, prepare) {
  const request = JSON.stringify(target);
  const expectedGeneration = target.generation;
  const requireCurrent = () => {
    if (!isCurrentStory(target) || JSON.stringify(target) !== request)
      throw new Error("ストーリーの閲覧操作が更新されました。");
  };
  return runLease.perform(() => economyLease.perform(() => boundary(() =>
    withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      requireCurrent();
      const reduce = await prepare();
      return offlineTransaction((state, control) => {
        deletionPolicy("guard", control, expectedGeneration);
        requireCurrent();
        const result = JSON.parse(reduce(JSON.stringify(state ?? null), request));
        if (!result.ok) throw new Error(result.error);
        return {state:result.value, answer:true};
      }, true);
    }))));
}

export function renewStoryViewing(runLease, economyLease, previous, target, isCurrentStory, expectedCompleted) {
  const request = JSON.stringify(target);
  const expectedGeneration = target.generation;
  const requireCurrent = () => {
    if (!isCurrentStory(target) || JSON.stringify(target) !== request)
      throw new Error("ストーリーの再開操作が更新されました。");
  };
  return runLease.perform(() => economyLease.perform(() => boundary(() =>
    withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      requireCurrent();
      if (await hasActiveQuestCheckpoint()) throw new Error("クエストの保存を先に復旧してください。");
      return offlineTransaction((state, control) => {
        deletionPolicy("guard", control, expectedGeneration);
        requireCurrent();
        const result = JSON.parse(rustCore().renew_offline_story_viewing(
          JSON.stringify(state ?? null), previous, request, expectedCompleted));
        if (!result.ok) throw new Error(result.error);
        return {state:result.value.state, answer:result.value.completed};
      }, true);
    }))));
}

export async function readStoryViewingRecovery(questRecovery, expectedGeneration, verifyTarget) {
  if (!questRecovery.ok) return questRecovery;
  if (questRecovery.value.kind !== "home") return ok({kind:"quest"});
  const result = await boundary(() => withLocks([QUEST_RUN_LOCK, "offline-economy-write",
    QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (await hasActiveQuestCheckpoint()) return ok({kind:"quest"});
    const {story, economy} = await offlineTransaction((state, control) => {
      const epoch = deletionPolicy("guard", control, expectedGeneration);
      const economy = JSON.stringify(state ?? null);
      if (state !== undefined) {
        const quest = JSON.parse(rustCore().quest_storage(economy, "questRecoveryPrecedesStory", "[]"));
        if (!quest.ok) return {answer:{story:quest, economy}};
        if (quest.value.answer) return {answer:{story:ok({kind:"quest"}), economy}};
      }
      requireSettledQuestPartyEdit(state);
      const story = JSON.parse(rustCore().read_offline_story_recovery(economy, JSON.stringify(epoch)));
      return {answer:{story, economy}};
    }, false, {existingOnly:true});
    if (!story.ok || story.value.kind !== "story") return story;
    const target = story.value;
    const attempt = await boundary(() => checkStoryViewingInputs(target, economy, verifyTarget));
    const verified = attempt.ok ? attempt.value : attempt;
    // Verification adds readiness details; the saved journal owns the recovery identity and phase.
    if (verified.ok) return ok({...verified.value, ...target});
    return {...verified, exception:verified.exception, questId:target.quest_id, storyQuestUnverified:true,
      logContext:{...verified.logContext, quest_id:target.quest_id},
      diagnostic:verified.diagnostic ?? verified.code ?? "story_recovery_quest_unverified"};
  }));
  return result.ok ? result.value : result;
}

async function checkStoryViewingInputs(target, economy, verifyTarget) {
  const parties = await readSavedQuestPlacementText();
  if (!parties.ok) return parties;
  const inputs = parties.value === null ? ok(false) : JSON.parse(rustCore().check_story_recovery_party_inputs(
    parties.value, target.party_id, economy));
  if (!inputs.ok) return classifySavedPlacementFailure(parties.value, inputs);
  if (parties.value !== null) {
    const names = verifySavedPlacementNames(JSON.parse(parties.value));
    if (!names.ok) return names;
  }
  const partyText = inputs.value || target.completed ? parties.value : null;
  return verifyTarget(target, partyText, economy);
}

export function finishStoryQuestReturn(generation, runId, questId) {
  return boundary(() => withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    await offlineTransaction((_state, control) => {
      deletionPolicy("guard", control, generation);
      return {};
    }, false, {existingOnly:true});
    if (await hasActiveQuestCheckpoint()) return false;
    return offlineTransaction((state, control) => {
      deletionPolicy("guard", control, generation);
      const result = JSON.parse(rustCore().finish_offline_story_quest_return(
        JSON.stringify(state ?? null), JSON.stringify(generation), JSON.stringify(runId), questId));
      if (!result.ok) throw new Error(result.error);
      return result.value === null ? {answer:false} : {state:result.value, answer:true};
    }, true);
  }));
}

export async function clearAcknowledgedStoryRecovery({storageLocked = false} = {}) {
  const cleanup = (state, control) => {
    if (state === undefined || control.pending || state.quest_entry_pending != null ||
        state.story_defeat_decline_pending != null || state.quest_party_edit_pending != null) return {};
    const generation = deletionPolicy("guard", control, null);
    const cleaned = JSON.parse(rustCore().clear_acknowledged_story_recovery(
      JSON.stringify(state), JSON.stringify(generation)));
    if (!cleaned.ok) throw new Error(cleaned.error);
    return cleaned.value === null ? {} : {state:cleaned.value};
  };
  const result = await boundary(async () => {
    const needed = () => offlineTransaction((state, control) => ({answer:cleanup(state, control).state !== undefined}));
    const clear = async () => {
      // The checkpoint or its write journal can still be needed for Quest recovery.
      if (!await needed() || await hasActiveQuestCheckpoint()) return;
      await offlineTransaction(cleanup, true, {operationActivity:false});
    };
    if (storageLocked) await clear();
    else if (await needed()) await withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], clear);
  });
  // An active owner may still need its return context.
  return ["STORAGE_BUSY", "STORAGE_LOCK_UNAVAILABLE"].includes(result.code) ? ok(null) : result;
}

let kuuObservationStart;
const SECONDS_PER_MINUTE = 60;

export function readKuuClocks() {
  const wall = Date.now();
  const elapsed = performance.now();
  kuuObservationStart ??= {wall, elapsed};
  // Estimated epoch time = wall time at the first observation + monotonic time since that observation.
  const monotonic = kuuObservationStart.wall + Math.floor(elapsed - kuuObservationStart.elapsed);
  return {wall, monotonic};
}

export function readSavedKuuCountdown() {
  return boundary(() => offlineTransaction((state, control) => {
    deletionPolicy("guard", control, null);
    requireSettledQuestPartyEdit(state);
    const {wall, monotonic} = readKuuClocks();
    const {answer:seconds} = economyOperation(state, "observeKuuAccess", wall, monotonic);
    const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
    const remainder = seconds % SECONDS_PER_MINUTE;
    return {answer:[minutes, remainder].map(value => String(value).padStart(2, "0")).join(":")};
  }, false, {existingOnly:true}));
}

export function observeSavedKuuAccess() {
  return boundary(async () => {
    const canObserve = (state, control) => state?.kuu_access != null &&
      state.quest_entry_pending == null && state.story_defeat_decline_pending == null &&
      state.quest_party_edit_pending == null && control.pending == null;
    const ready = () => offlineTransaction((state, control) => ({answer:canObserve(state, control)}),
      false, {existingOnly:true});
    if (!await ready()) return;
    await withLocks(["offline-economy-write"], async () => {
      // A recovery journal may have been committed before this request acquired the lock.
      if (!await ready()) return;
      await offlineTransaction((state, control) => {
        if (!canObserve(state, control)) return {};
        const {wall, monotonic} = readKuuClocks();
        const {state:observed} = economyOperation(state, "observeKuuAccess", wall, monotonic);
        return observed.kuu_access.last_observed_ms === state.kuu_access.last_observed_ms ? {} : {state:observed};
      }, true, {operationActivity:false});
    });
  });
}

export async function prepareOfflineEconomy() {
  return withLocks(["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const copy = await inventoryCopy();
    const snapshot = await offlineTransaction((state, control, initialized) => {
      deletionPolicy("guard", control, null);
      if (state !== undefined)
        return {answer:drawSnapshot(state), economyInitialized:true};
      requireUninitializedEconomy(initialized, copy);
      return {answer:null};
    }, true);

    return finishDrawSnapshot(snapshot, () => copy);
  });
}

export async function persistInitialOwnership(mode, expectedGeneration, isPreparationCurrent, prepare, verifyResources) {
  const recovery = {initialOwnershipRecovery:true};
  const validatedJournal = state => {
    const validation = JSON.parse(rustCore().validate_initial_party_journal(JSON.stringify(state)));
    if (!validation.ok) throw new Error(validation.error);
    return {mode:state.ownership_mode, leader:state.leader,
      inventory:checkedInventory(state), parties:state.initial_party_pending};
  };
  const outcome = await boundary(() => withLocks([QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK,
    ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const operation = mode === null ? null : await verifyLocalOperationSession(true);
    const copy = await inventoryCopy();
    let prepared;
    let resetState = null;
    if (mode !== null) {
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0)
        throw new Error("初回配布の保存世代を確認できません。");
      const status = await offlineTransaction((state, control, initialized) => {
        deletionPolicy("guard", control, expectedGeneration);
        if (state === undefined) requireUninitializedEconomy(initialized, copy);
        if (state?.progress_initialized === false) {
          validateOfflineProgress(state);
          return {answer:{existing:false, resetState:state}};
        }
        return {answer:{existing:state !== undefined, resetState:null}};
      }, false, recovery);
      if (!status.existing) {
        resetState = status.resetState;
        if (resetState !== null) await requireSynchronizedInventory(resetState);
        requireUninitializedEconomy(undefined, await hasSavedQuestParties() || await hasQuestCheckpointEvidence());
        if (!isPreparationCurrent()) throw new Error("初回配布の準備が失効しました。");
        const result = await prepare(mode, resetState);
        if (!result.ok) return result;
        prepared = result.value;
        const resources = await verifyResources();
        if (!resources.ok) return resources;
      }
    }
    const journal = await offlineTransaction((state, control, initialized) => {
      deletionPolicy("guard", control, expectedGeneration);
      if (state !== undefined && state.progress_initialized !== false) {
        validateOfflineProgress(state);
        if (state.progress_initialized !== true || !state.ownership_mode)
          throw new Error("初回配布の保存データに互換性がありません。");
        if (mode !== null && state.ownership_mode !== mode)
          throw new Error("確定済みの所持モードは変更できません。");
        if (state.initial_party_pending === undefined) return {answer:null};
        return {answer:validatedJournal(state)};
      }
      if (state === undefined) requireUninitializedEconomy(initialized, copy);
      else {
        validateOfflineProgress(state);
        if (mode !== null && (resetState === null || JSON.stringify(state) !== JSON.stringify(resetState)))
          throw new Error("初期化後の配布の準備が失効しました。");
      }
      if (mode === null) return {answer:null};
      if (!prepared || prepared.economy.ownership_mode !== mode || !isPreparationCurrent())
        throw new Error("初回配布の準備が失効しました。");
      const stateToCommit = {...prepared.economy, initial_party_pending:prepared.party_payload};
      return {state:stateToCommit, economyInitialized:true,
        answer:validatedJournal(stateToCommit)};
    }, true, {...recovery, operationSessionGeneration:operation?.session_generation ?? null});
    if (journal === null) return ok(false);
    await synchronizeInventory(journal.inventory, copy);
    await synchronizeInitialQuestParties(journal.parties);
    const synchronized = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, expectedGeneration);
      if (state?.initial_party_pending === undefined)
        throw new Error("同期した初回配布の保存記録が見つかりません。");
      const current = validatedJournal(state);
      if (JSON.stringify(current) !== JSON.stringify(journal))
        throw new Error("初回配布の同期中に保存データが変更されました。");
      delete state.initial_party_pending;
      return {state, answer:true};
    }, true, recovery);
    return ok(synchronized);
  }));
  return outcome.ok ? outcome.value : outcome;
}

export async function recoverInitialOwnership(signal) {
  const readStatus = () => offlineTransaction((state, control, initialized) => {
    if (state === undefined) return {answer:control.pending == null ? {absent:true, initialized} : null};
    validateOfflineProgress(state);
    if (state.initial_party_pending === undefined) return {answer:null};
    return {answer:{generation:deletionPolicy("guard", control, null)}};
  }, false, {initialOwnershipRecovery:true});
  const pending = await boundary(async () => {
    const observed = await readStatus();
    if (!observed?.absent) return observed;
    return withLocks([QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS],
      async () => {
        const latest = await readStatus();
        if (!latest?.absent) return latest;
        if (latest.initialized !== undefined || await inventoryCopy() ||
            await hasSavedQuestParties() || await hasQuestCheckpointEvidence())
          throw Object.assign(new Error("保存済みデータがありますが、オフライン経済の正本が見つかりません。"),
            {supportCode:"OFFLINE_ECONOMY_STATE_MISSING"});
        return null;
      }, {wait:Boolean(signal), signal});
  });
  if (!pending.ok || pending.value === null) return pending;
  return persistInitialOwnership(null, pending.value.generation);
}

export async function checkOfflineDrawStorage(currency = null, draws = null) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const {inventory, quote} = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      return {answer:economyOperation(state, "gachaInventoryQuote", currency, draws).answer};
    });
    const copy = await inventoryCopy();
    if (!copy || await (await copy.getFile()).text() !== JSON.stringify(inventory))
      throw new Error("所持データの同期が必要です。");
    return quote;
  });
}

export async function readOfflineDrawReceipt(operationId, {includeSnapshot = false} = {}) {
  return withLocks(["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const snapshot = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      return {answer:economyOperation(state, "gachaReceiptSnapshot", operationId, Boolean(includeSnapshot)).answer};
    });
    if (!snapshot || snapshot.receipt === null) {
      const missing = {...fail("確定済みの抽選結果が見つかりません。"), kind:"receipt_missing"};
      if (!snapshot) return missing;
      return {...missing, snapshot:await finishDrawSnapshot(snapshot, inventoryCopy, {repair:false})};
    }
    const repaired = await boundary(async () => synchronizeInventory(snapshot.inventory, await inventoryCopy()));
    if (!repaired.ok) return Object.assign(repaired, {kind:"recovery_required", operationId});
    return ok(includeSnapshot ? {receipt:snapshot.receipt, receiptIds:snapshot.history.ids,
      owned:snapshot.inventory, balances:snapshot.balances, repaired:repaired.value} : snapshot.receipt);
  }, {wait:true});
}

export async function saveOfflineDraw({
  currency, draws, prepareDraw, verifyTable, playerId = "0", readPlayerId = () => playerId,
  operationId, quote = null,
}) {
  if (operationId !== undefined) return fail("確定済みの抽選結果は照会操作で取得してください。");
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    verifyTable?.();
    const inventory = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      return {answer:checkedInventory(state)};
    });
    const repaired = await boundary(async () => synchronizeInventory(inventory, await inventoryCopy()));
    if (!repaired.ok) return Object.assign(repaired, {kind:"recovery_required"});
    const admitted = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      verifyTable?.();
      economyOperation(state, "gachaPreflight", currency, draws, quote);
      const timeUs = economyOperation(state, "gachaClock", observedTimeMilliseconds()).answer;
      const capturedPlayer = economyOperation(state, "gachaPlayerId", readPlayerId()).answer;
      const issued = economyOperation(state, "allocateGacha");
      return {state: issued.state, answer: {id: issued.answer, timeUs, playerId: capturedPlayer}};
    }, true);
    const seeded = JSON.parse(rustCore().offline_gacha_seed(admitted.timeUs, admitted.playerId));
    if (!seeded.ok) throw new Error(seeded.error);
    const seed = seeded.value;
    const proposal = await prepareDraw({...admitted, seed});
    if (proposal.character_ids?.length !== draws) throw new Error("抽選結果の件数が一致しません。");
    const committed = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      verifyTable?.();
      const result = economyOperation(state, "commitQuotedGacha", [currency, draws, quote, admitted.id], {
        ...proposal, currency, operation_id: admitted.id, time_us: admitted.timeUs,
        seed, player_id: admitted.playerId,
      });
      return {state:result.state, answer:result.answer};
    }, true);
    const synced = await boundary(() => synchronizeInventory(committed.inventory, null));
    if (!synced.ok) return Object.assign(synced, {kind:"recovery_required", operationId:admitted.id});
    return ok(committed.receipt);
  });
}
