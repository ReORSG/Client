import {boundary, digest, fail, ok, opfsDirectory, readFileIfPresent} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";

import {rustCore} from "../../shared/rust-core.js";
import {assetHash} from "../../storage/asset-blob.js";
import {readKuuClocks} from "../../economy/offline-economy.js";
import {cancelStoryViewing, clearAcknowledgedStoryRecovery, renewStoryViewing, saveStoryViewing} from "./story-viewing-storage.js";

import {ASSET_STORAGE_WRITE_LOCKS, QUEST_PARTY_LOCK, QUEST_RUN_LOCK, offlineTransaction, deletionPolicy, generation,
  guardedWrite} from "../../storage/offline-store.js";

import {hasActiveQuestCheckpoint as hasQuestCheckpoint, requireCheckpointSize, checkpointDecoder, checkpointName, checkpointWriteJournal, checkpointRecoveryFailure, expiredCheckpointWrite,
  optionalCheckpointBytes, readBoundedCheckpointBytes, readCheckpointBytes, readCheckpointText, recoverCheckpointWrite, removeCheckpointFileAndVerifyAbsent,
  writeCheckpoint} from "./checkpoint-files.js";

import {acquireQuestRunLock} from "./quest-run-lock.js";
import {requireSettledQuestPartyEdit} from "../party/quest-party-storage.js";

export {QUEST_CHECKPOINT_WRITE_PATH} from "./checkpoint-files.js";

const checkpointDiscardExpired = () => fail("再開データの削除操作が更新されました。保存状態を確認し直してください。");

function reduce(state, operation, ...args) {
  const result = JSON.parse(rustCore().quest_storage(JSON.stringify(state), operation, JSON.stringify(args)));
  if (!result.ok) return result;
  const capacity = result.value.capacity_failure;
  if (capacity) {
    const {reason, id, additional_capacity} = capacity;
    const label = reason === "item_limit" ? `Item ID ${id}` : `Character ID ${id} の Episode Pt`;
    const message = reason === "revision_limit" ? "報酬の保存世代が上限に達しています。"
      : `${label} の報酬容量が不足しています。必要な追加容量は ${additional_capacity} です。`;
    return {...fail(message), code:"QUEST_START_REWARD_CAPACITY", capacity};
  }
  Object.assign(state, result.value.state);
  return ok(result.value.answer);
}

function withClearStatus(state, questId, calculate, apply) {
  if (typeof calculate !== "function") return apply(calculate);
  const cleared = reduce(state, "questCleared", questId);
  if (!cleared.ok) return cleared;
  const result = calculate(cleared.value);
  return result.ok ? apply(result.value) : result;
}

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const JST_OFFSET_HOURS = 9;
const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;

export function questWeekday(now = new Date(), getTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone) {
  try {
    const timeZone = getTimeZone();
    if (timeZone) {
      const day = weekdays.indexOf(new Intl.DateTimeFormat("en-US", {timeZone, weekday:"short"}).format(now));
      if (day >= 0) return day;
    }
  } catch {
    // An unavailable or invalid device timezone uses JST.
  }
  // JST calendar date = UTC timestamp + 9 hours (no daylight saving).
  return new Date(now.getTime() + JST_OFFSET_HOURS * MILLISECONDS_PER_HOUR).getUTCDay();
}

function checkNewAdmission(state, questId, weekday = questWeekday(), ...sortieSelection) {
  return checkAdmissionAt(state, questId, weekday, readKuuClocks(), ...sortieSelection);
}

function checkAdmissionAt(state, questId, weekday, clocks, ...sortieSelection) {
  const restriction = reduce(state, "questAdmissionRestriction", questId, weekday, ...sortieSelection, clocks);
  if (!restriction.ok || restriction.value === null) return restriction;
  const code = restriction.value;
  const messages = {
    QUEST_STORY_VIEWING_REQUIRED:"クエストの開始前にストーリーを閲覧してください。",
    QUEST_STORY_VIEWING_RECOVERY_REQUIRED:"先に保存済みのストーリー閲覧を復旧してください。",
    QUEST_DAILY_UNAVAILABLE:"現在の曜日には挑戦できません。",
    QUEST_GRAND_FLOOR_LOCKED:"同じ属性の直前階の報酬を受け取ると解放されます。",
    QUEST_CHALLENGE_STAGE_LOCKED:"同じ属性の直前段階の報酬を受け取ると解放されます。",
    QUEST_GRAND_KEY_UNAVAILABLE:"グラン・キーによる出撃は準備中です。",
    QUEST_KUU_KEY_UNAVAILABLE:"クー館の鍵による出撃は準備中です。",
    QUEST_KUU_ACCESS_EXPIRED:"クー館の有効期間が終了しました。",
  };
  return {...fail(messages[code]), code};
}

export function checkStoryQuestProgress(core, state, questId) {
  const checked = JSON.parse(core.check_story_quest_admission(JSON.stringify(state), questId));
  if (checked.error === "QUEST_STORY_PREDECESSOR_UNCLEARED")
    return {...fail("前の話をクリアしてから挑戦してください。"), code:checked.error};
  if (checked.error === "QUEST_STORY_UNLOCK_UNVERIFIED")
    return {...fail("対象の話の解放条件を確認できないため、出撃できません。"), code:checked.error};
  return checked;
}

export function checkStoryViewingProgress(core, state, questId) {
  const checked = JSON.parse(core.story_quest_viewing_unlocked(JSON.stringify(state), questId));
  if (!checked.ok) return checked;
  if (checked.value === true) return ok(null);
  if (checked.value === false)
    return {...fail("前の話をクリアしてから閲覧してください。"), code:"QUEST_STORY_PREDECESSOR_UNCLEARED"};
  return {...fail("対象の話の解放条件を確認できないため、閲覧できません。"), code:"QUEST_STORY_UNLOCK_UNVERIFIED"};
}

async function transaction(change, mode = "readwrite", options) {
  const result=await boundary(()=>offlineTransaction((state,control)=>{
    deletionPolicy("guard",control,null);
    if(state==null||state.initialized!==true)throw new Error("Offline economy is uninitialized or invalid");
    const observed = state.kuu_access?.last_observed_ms;
    const answer=change(state);
    const clockChanged = observed !== state.kuu_access?.last_observed_ms;
    if (["QUEST_START_REWARD_CAPACITY", "QUEST_REWARD_PLAN_CHANGED", "QUEST_REWARD_READ_ONLY_RECOVERY",
      "QUEST_REWARD_ACTION_EXPIRED", "QUEST_DAILY_UNAVAILABLE", "QUEST_GRAND_FLOOR_LOCKED",
      "QUEST_CHALLENGE_STAGE_LOCKED", "QUEST_GRAND_KEY_UNAVAILABLE", "QUEST_KUU_KEY_UNAVAILABLE", "QUEST_KUU_ACCESS_EXPIRED",
      "QUEST_STORY_VIEWING_REQUIRED", "QUEST_STORY_VIEWING_RECOVERY_REQUIRED",
      "QUEST_STORY_PREDECESSOR_UNCLEARED", "QUEST_STORY_UNLOCK_UNVERIFIED"].includes(answer.code))
      return mode !== "readonly" && clockChanged ? {state,answer,operationActivity:false} : {answer};
    if(!answer.ok)throw new Error(answer.error);
    return mode === "observe" && !clockChanged ? {answer} : {state,answer};
  },mode!=="readonly",mode === "observe" ? {...options, operationActivity:false} : options));
  return result.ok?result.value:result;
}

const checkpointBytes = text => new TextEncoder().encode(text);

async function readSavedCheckpoint() {
  const record = await transaction(state => ok(state.quest_checkpoint), "readonly");
  if (!record.ok) return record;
  if (record.value !== undefined) {
    if (typeof record.value !== "string") return fail("再開データがありません。");
    requireCheckpointSize(checkpointBytes(record.value).byteLength);
    return record;
  }
  const directory = await opfsDirectory([".cache"]);
  const restored = await recoverCheckpointWrite(directory);
  if (!restored.ok) return restored;
  const handle = await directory.getFileHandle(checkpointName);
  return ok(await readCheckpointText(await handle.getFile()));
}

export async function questBlocksDataSwitch() {
  if (await hasQuestCheckpoint()) return true;
  return offlineTransaction(state => {
    if (state === undefined) return {answer: false};
    const pending = reduce(structuredClone(state), "questRecoveryPrecedesStory");
    if (!pending.ok) throw new Error(pending.error);
    return {answer: pending.value};
  });
}

export function acquireQuestLease(signal) {
  return acquireQuestRunLock(async lease => new QuestStorage(lease, await generation()), QUEST_RUN_LOCK, signal);
}

export function acquireQuestSelectionLease() {
  return acquireQuestRunLock(async run => {
    const economy = await acquireQuestRunLock(lease => lease, "offline-economy-write");
    if (!economy.ok) throw Object.assign(new Error(economy.error), {supportCode:economy.code});
    let party;
    try {
      party = await acquireQuestRunLock(lease => lease, QUEST_PARTY_LOCK);
      if (!party.ok) throw Object.assign(new Error(party.error), {supportCode:party.code});
      return new QuestStorage(run, await generation(), economy.value, party.value);
    } catch (error) {
      const partyRelease = party?.ok ? await boundary(() => party.value.release()) : ok(null);
      const economyRelease = await boundary(() => economy.value.release());
      const failures = [partyRelease, economyRelease].filter(result => !result.ok);
      if (failures.length) {
        throw Object.assign(new AggregateError([error, ...failures.map(result => result.exception)],
          "出撃準備で取得したロックの解放を確認できませんでした。"),
        {supportCode:"QUEST_SELECTION_LOCK_CLEANUP_FAILED"});
      }
      throw error;
    }
  });
}

export function readQuestContinueQuote(expectedGeneration = null, questId) {
  return offlineTransaction((state, control) => {
    deletionPolicy("guard", control, expectedGeneration);
    return {answer:reduce(state, "questContinueQuote", questId)};
  }, false, {existingOnly:true});
}

let recoveryReadInFlight;

export async function readQuestRecovery({includeStory = false, signal} = {}) {
  // Home's recovery read and its navigation gate must not compete for the same lease.
  while (recoveryReadInFlight) {
    signal?.throwIfAborted();
    let cancel;
    try {
      if (!signal) await recoveryReadInFlight;
      else await Promise.race([recoveryReadInFlight, new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, {once:true});
        if (signal.aborted) cancel();
      })]);
    } finally {
      if (cancel) signal.removeEventListener("abort", cancel);
    }
  }
  signal?.throwIfAborted();
  const work = readQuestRecoveryLocked(includeStory, signal);
  recoveryReadInFlight = work;
  try { return await work; }
  finally { if (recoveryReadInFlight === work) recoveryReadInFlight = undefined; }
}

async function readQuestRecoveryLocked(includeStory, signal) {
  const acquired = await acquireQuestLease(signal);
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  const attempt = await boundary(async () => {
    signal?.throwIfAborted();
    // A concurrent sortie can create both the economy state and the checkpoint.
    const existing = await offlineTransaction((state, _control, initialized) => {
      if (state === undefined && initialized !== undefined)
        throw Object.assign(new Error("経済正本が見つかりません。保存データを復旧してください。"),
          {supportCode:"QUEST_RECOVERY_ECONOMY_MISSING"});
      return {answer:state !== undefined};
    });
    if (!existing && !await hasQuestCheckpoint()) return ok({kind:"home"});
    return storage.recoveryState({includeStory, signal});
  });
  return closeQuestRecoveryLease(storage, attempt.ok ? attempt.value : attempt);
}

export async function resumeQuestCheckpoint(expectedDigest, restore, current = () => true, expectedGeneration) {
  if (typeof expectedDigest !== "string")
    return fail("再開するWaveの保存データを確認してください。");
  const expired = () => fail("クエストの再開操作が更新されました。");
  if (!current()) return expired();
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  const attempt = await boundary(async () => {
    if (!current()) return expired();
    const recovery = await storage.recoveryState({expectedGeneration});
    if (!current()) return expired();
    if (!recovery.ok) return recovery;
    if (recovery.value.kind !== "resume_confirmation" || recovery.checkpointDigest !== expectedDigest)
      return fail("保存データが更新されました。再試行して確認してください。");
    const restored = await restore(recovery.value.checkpoint, storage);
    return restored.ok ? ok({wave: restored.value, storage}) : restored;
  });
  const resumed = attempt.ok ? attempt.value : attempt;
  if (resumed.ok) return resumed;
  return closeQuestRecoveryLease(storage, resumed);
}

export async function discardUnavailableCheckpoint(expectedDigest, expectedKind, current, expectedGeneration) {
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  const attempt = await boundary(() =>
    storage.discardUnavailableCheckpoint(expectedDigest, expectedKind, current, expectedGeneration));
  return closeQuestRecoveryLease(storage, attempt.ok ? attempt.value : attempt);
}

async function closeQuestRecoveryLease(storage, result) {
  const released = await boundary(() => storage.release());
  if (released.ok) return result;
  if (!result.ok)
    return {...result, exception:result.exception, questCleanupError:released.error};
  return {...released, exception:released.exception, code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED",
    questCleanupError:released.error};
}

export function expiredRewardAction() {
  return {...fail("報酬の確認画面が変更されました。"), code:"QUEST_REWARD_ACTION_EXPIRED"};
}

class QuestStorage {
  #lease;
  #economy;
  #party;
  #pending;
  #releasePromise;
  #closing = false;
  #storyTarget = null;
  #completedStoryRequest = null;
  constructor(lease, epoch, economy = null, party = null) {
    this.#lease = lease; this.#generation = epoch; this.#economy = economy; this.#party = party;
  }
  #generation;
  get saveGeneration() { return this.#generation; }
  async finishSelection() {
    try {
      await this.#party?.release();
    } finally {
      this.#party = null;
    }
  }
  release() {
    this.#closing = true;
    return this.#releasePromise ??= this.#release();
  }
  async #release() {
    await this.#pending;
    try {
      await this.finishSelection();
    } finally {
      try {
        await this.#economy?.release();
      } finally {
        this.#economy = null;
        await this.#lease.release();
      }
    }
  }
  async #exclusive(work, lockOptions) {
    if (this.#closing || this.#pending) return fail("Questの保存処理中です");
    const locks = this.#economy ? ASSET_STORAGE_WRITE_LOCKS : ["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS];
    this.#pending = boundary(() => this.#lease.perform(() =>
      guardedWrite(this.#generation, work, locks, lockOptions)));
    try {
      const result = await this.#pending;
      return result.ok ? result.value : result;
    }
    finally { this.#pending = null; }
  }
  // Called by the trusted viewing controller after verifying preparation or completion.
  // Keep the original selection leases and reject notifications from other requests.
  async beginStoryViewing(questId, partyId, selection, current) {
    const target = {quest_id:questId, sid:questId, party_id:partyId, generation:this.#generation,
      request_id:crypto.randomUUID(), selection:structuredClone(selection)};
    const saved = await this.saveStoryViewing(target, false, current);
    return saved.ok ? ok(target) : saved;
  }
  readInterruptedStoryViewing(checkProgress) {
    return this.readStoryViewingRecovery(false, checkProgress);
  }
  readStoryViewingRecovery(completed, checkProgress) {
    if (!this.#economy || !this.#party) return Promise.resolve(fail("ストーリー閲覧の復旧に必要な排他がありません。"));
    return this.#exclusive(async () => {
      if (await hasQuestCheckpoint()) return {...fail("クエストの保存を先に復旧してください。"), code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED"};
      return transaction(state => {
        const recovery = JSON.parse(rustCore().read_offline_story_viewing_target(JSON.stringify(state), JSON.stringify(this.#generation)));
        if (!recovery.ok) return recovery;
        if (recovery.value?.completed !== completed) return fail("対象のストーリー閲覧記録を確認できません。");
        const target = recovery.value.target;
        const permitted = checkProgress(state, target.quest_id);
        return permitted.ok ? ok({target, launch:recovery.value.launch}) : permitted;
      }, "readonly");
    });
  }
  async restartStoryViewing(previous, current) {
    return this.renewStoryViewingSelection(previous, previous?.party_id, false, current);
  }
  async renewStoryViewingSelection(previous, partyId, completed, current) {
    if (this.#closing || this.#pending || !this.#economy || !this.#party || typeof completed !== "boolean" ||
        previous?.generation !== this.#generation || typeof current !== "function" ||
        (this.#storyTarget !== null && (!completed || this.#completedStoryRequest !== previous.request_id)))
      return fail("ストーリー閲覧の再開操作が更新されました。");
    const target = {...structuredClone(previous), party_id:partyId, request_id:crypto.randomUUID()};
    const request = JSON.stringify(target);
    this.#pending = boundary(() => renewStoryViewing(this.#lease, this.#economy, previous.request_id, target,
      value => !this.#closing && current(value), completed));
    try {
      const saved = await this.#pending;
      const result = saved.ok ? saved.value : saved;
      if (!result.ok) return result;
      this.#storyTarget = request;
      if (completed) this.#completedStoryRequest = target.request_id;
      return ok(target);
    } finally {
      this.#pending = null;
    }
  }
  async cancelCompletedStoryViewing(target, current) {
    if (this.#closing || this.#pending || !this.#economy || !this.#party ||
        target?.generation !== this.#generation || typeof current !== "function" ||
        (this.#storyTarget !== null && this.#completedStoryRequest !== target.request_id))
      return fail("ストーリー閲覧の取消操作が更新されました。");
    this.#pending = boundary(() => cancelStoryViewing(this.#lease, this.#economy, target,
      value => !this.#closing && current(value)));
    try {
      const saved = await this.#pending;
      const result = saved.ok ? saved.value : saved;
      if (result.ok) {
        this.#storyTarget = null;
        this.#completedStoryRequest = null;
      }
      return result;
    } finally {
      this.#pending = null;
    }
  }
  async saveStoryViewing(target, completed, current) {
    if (this.#closing || this.#pending || !this.#economy || !this.#party ||
        typeof completed !== "boolean" || typeof current !== "function" || target?.generation !== this.#generation)
      return fail("ストーリー閲覧に対応する出撃選択を確認できません。");
    const request = JSON.stringify(target);
    if (completed ? this.#storyTarget !== request || this.#completedStoryRequest !== null : this.#storyTarget !== null)
      return fail("ストーリー閲覧の操作が更新されました。");
    this.#pending = boundary(() => saveStoryViewing(this.#lease, this.#economy, target, completed,
      value => !this.#closing && current(value)));
    try {
      const saved = await this.#pending;
      const result = saved.ok ? saved.value : saved;
      if (result.ok) {
        if (completed) this.#completedStoryRequest = JSON.parse(request).request_id;
        else this.#storyTarget = request;
      }
      return result;
    } finally {
      this.#pending = null;
    }
  }
  prepareQuestReturn(questId, selection, current) {
    return this.#exclusive(() => transaction(state => current()
      ? reduce(state, "prepareQuestReturn", questId, this.#generation, selection)
      : fail(expiredCheckpointWrite)));
  }
  cancelQuestPreparation() {
    return this.#exclusive(() => transaction(state => reduce(state, "cancelQuestPreparation")));
  }
  allocateRun(capacity, {current = () => true, verify = () => ok(null), questId, partyId = null, checkProgress, questName} = {}) {
    return this.#exclusive(async () => {
      const checked = await verify();
      if (!checked.ok) return checked;
      return transaction(state => {
        if (!current()) return fail("クエストの開始操作が更新されました。");
        const progress = checkProgress?.(state);
        if (progress && !progress.ok) return progress;
        const admission = checkNewAdmission(state, questId, undefined, partyId, this.#generation, this.#completedStoryRequest);
        return admission.ok ? withClearStatus(state, questId, capacity, bounds => reduce(state, "allocateRun", bounds,
          {quest_id:questId, quest_name:questName, party_id:partyId, generation:this.#generation}))
          : admission;
      });
    });
  }
  checkNewAdmission(questId, partyId, checkProgress) {
    return this.#exclusive(() => transaction(state => {
      const progress = checkProgress?.(state);
      if (progress && !progress.ok) return progress;
      const admitted = partyId === undefined ? checkNewAdmission(state, questId)
        : checkNewAdmission(state, questId, undefined, partyId, this.#generation, this.#completedStoryRequest);
      return admitted.ok ? ok(state.last_quest_party_id ?? 0) : admitted;
    }, "observe"));
  }
  checkRewardCapacity(capacity, questId) {
    return this.#exclusive(() => transaction(state => withClearStatus(state, questId, capacity,
      bounds => reduce(state, "checkRewardCapacity", bounds)), "readonly"));
  }
  results() { return this.#exclusive(() => transaction(state => reduce(state, "results"), "readonly")); }
  finalize(runId, questId, rewards, matchesCheckpoint) {
    return this.#exclusive(async () => {
      const existing = await transaction(state => ok(Object.hasOwn(state.results ?? {}, runId)), "readonly");
      if (!existing.ok) return existing;
      let checkpoint;
      if (!existing.value) {
        checkpoint = await readSavedCheckpoint();
        if (!checkpoint.ok) return checkpoint;
        const verified = await matchesCheckpoint(checkpoint.value);
        if (!verified.ok) return verified;
      }
      return transaction(state => {
        if (checkpoint && state.quest_checkpoint !== undefined && state.quest_checkpoint !== checkpoint.value)
          return checkpointDiscardExpired();
        const finalize = lines => reduce(state, "finalize", runId, questId, lines.fixed_rewards,
          lines.drops, lines.episode_pt_by_character_id, lines.gold_reward, lines.gold_breakdown,
          lines.episode_participant_order);
        const saved = state.results?.[runId];
        if (typeof rewards === "function" && saved) return finalize(saved);
        return withClearStatus(state, questId, rewards, finalize);
      });
    });
  }
  finalizeDefeat(identity, matchesCheckpoint) {
    return this.#exclusive(async () => {
      const checkpoint = await readSavedCheckpoint();
      if (!checkpoint.ok) return checkpoint;
      const text = checkpoint.value;
      const verified = matchesCheckpoint(text);
      if (!verified.ok) return verified;
      return transaction(state => {
        if (state.quest_checkpoint !== undefined && state.quest_checkpoint !== text) return checkpointDiscardExpired();
        const matched = reduce(state, "matchesCheckpoint", text, identity.quest_run_id, identity);
        return matched.ok ? reduce(state, "finalizeDefeat", identity) : matched;
      });
    });
  }
  receive(runId, current = () => true) {
    return this.#exclusive(() => transaction(state => current() ? reduce(state, "receive", runId) : expiredRewardAction()));
  }
  readAppliedReward(runId, acknowledge) {
    return this.#exclusive(() => transaction(state => reduce(state, "readAppliedReward", runId, acknowledge), "readonly"));
  }
  async readPendingReward() {
    const pending = await this.#exclusive(() => transaction(state => reduce(state, "pendingReward"), "readonly"));
    return pending.ok ? pending : {...pending, exception:pending.exception,
      kind:"reward_recovery_required", code:"QUEST_REWARD_RECOVERY_REQUIRED"};
  }
  rewardRecoveryPlan(runId) {
    return this.#exclusive(() => transaction(state => reduce(state, "rewardRecoveryPlan", runId), "readonly"));
  }
  receiveRecovered(runId, plan, current = () => true) {
    return this.#exclusive(() => transaction(state => {
      if (!current()) return expiredRewardAction();
      const received = reduce(state, "receiveRecovered", runId, plan);
      if (!received.ok) return received;
      if (received.value.read_only) return {...fail(received.value.reason),
        kind:"read_only_recovery", code:"QUEST_REWARD_READ_ONLY_RECOVERY"};
      if (received.value.recovery_plan_changed) return {...fail("確定前に残高が変更されました。"),
        code:"QUEST_REWARD_PLAN_CHANGED"};
      return received;
    }));
  }
  acknowledge(runId, current = () => true) {
    return this.#exclusive(() => transaction(state => current() ? reduce(state, "acknowledge", runId) : expiredRewardAction()));
  }
  readCheckpoint() {
    return this.#exclusive(async () => {
      const recovered = await this.#recoverEntry();
      if (!recovered.ok) return recovered;
      return readSavedCheckpoint();
    });
  }
  recoveryState({continueFromDigest, expectedGeneration, rewardRunId, includeStory = false, signal} = {}) {
    return this.#exclusive(async () => {
      if (expectedGeneration !== undefined && expectedGeneration !== this.#generation)
        return fail("保存状態が変更されました。再開データを確認し直してください。");
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const pending = reduce(state.value, "pendingReward");
      if (!pending.ok) return {...pending, kind:"reward_recovery_required", code:"QUEST_REWARD_RECOVERY_REQUIRED"};
      if (pending.value !== null) {
        const result = pending.value.result;
        if (result.reward_applied === true && (rewardRunId === undefined || rewardRunId === result.quest_run_id)) {
          const attempt = await boundary(() => this.#clearReceivedCheckpoint(state.value, result, rewardRunId === undefined));
          const cleaned = attempt.ok ? attempt.value : attempt;
          if (!cleaned.ok) {
            result.checkpointCleanupError = cleaned.error;
            result.checkpointCleanupReported = true;
            reportError("QUEST_REWARD_CHECKPOINT_CLEANUP_FAILED", {
              component:"quest", operation:"clear_received_checkpoint", exception:cleaned.exception,
              detail:{...cleaned.logContext, diagnostic:cleaned.diagnostic ?? cleaned.code,
                path:cleaned.path ?? "./.cache/" + checkpointName, quest_id:result.quest_id,
                run_id:result.quest_run_id},
            });
          }
          if (includeStory && rewardRunId === undefined) {
            if (!cleaned.ok) return cleaned;
            const acknowledged = await transaction(state => reduce(state, "acknowledge", result.quest_run_id));
            if (!acknowledged.ok) return acknowledged;
            return this.#homeRecovery(true);
          }
        }
        return {...pending, saveGeneration:this.#generation};
      }
      if (rewardRunId !== undefined) {
        if (state.value.quest_entry_pending != null || state.value.story_defeat_decline_pending != null)
          return checkpointRecoveryFailure(fail("未完了のクエスト保存があるため、再開データの削除を保留しました。"),
            "defer_checkpoint_cleanup_after_reward", checkpointName);
        const receipt = reduce(state.value, "readAppliedReward", rewardRunId, true);
        return receipt.ok ? this.#clearReceivedCheckpoint(state.value, receipt.value, false) : receipt;
      }
      if (continueFromDigest !== undefined) {
        const journal = reduce(state.value, "pendingQuestEntry");
        if (!journal.ok) return journal;
        if (journal.value?.previous_sha256 === continueFromDigest) {
          const {old_run_id, quest_id} = journal.value;
          const {wave_index} = state.value.results[old_run_id];
          return {...ok({kind:"paid_continue", result:{quest_run_id:old_run_id, quest_id, wave_index}}),
            checkpointDigest:continueFromDigest};
        }
        if (journal.value) return ok({kind:"quest_entry_pending"});
      }
      const entry = await this.#recoverEntry();
      if (!entry.ok) return entry;
      if (state.value.quest_entry_pending != null) state.value.quest_entry_pending = null;
      if (state.value.story_defeat_decline_pending != null) {
        const attempt = await boundary(() => this.#recoverStoryDefeatDecline(state.value));
        const declined = attempt.ok ? attempt.value : attempt;
        if (!declined.ok) return Object.assign(declined, {code:"STORY_DEFEAT_DECLINE_RECOVERY_REQUIRED"});
      }
      if (state.value.quest_checkpoint !== undefined) {
        const text = state.value.quest_checkpoint;
        if (text === null) return this.#homeRecovery(includeStory);
        const bytes = checkpointBytes(text);
        const checked = await boundary(() => requireCheckpointSize(bytes.byteLength));
        const recovered = checked.ok ? reduce(state.value, "recovery", text, this.#generation) : checked;
        if (!recovered.ok || recovered.value.kind !== "completed")
          return {...recovered, ...(recovered.ok ? {} : {kind:recovered.kind ?? "corrupt"}),
            checkpointDigest:await digest(bytes), saveGeneration:this.#generation};
        const result = recovered.value.result;
        if (!result.reward_applied || !result.reward_receipt_acknowledged)
          return fail("確定済みのQuest報酬を確認できませんでした。再開データを保持しました。");
        const cleanup = await this.#clearReceivedCheckpoint(state.value, result, false);
        return cleanup.ok ? this.#homeRecovery(includeStory) : cleanup;
      }
      const opened = await boundary(async () => {
        try {
          const directory = await opfsDirectory([".cache"]);
          const restored = await recoverCheckpointWrite(directory);
          if (!restored.ok) return restored;
          const handle = await directory.getFileHandle(checkpointName);
          return ok({directory, handle});
        } catch (error) {
          if (error.name === "NotFoundError") return ok(null);
          throw error;
        }
      });
      if (!opened.ok) return checkpointRecoveryFailure(opened, "open_checkpoint");
      if (!opened.value.ok) return opened.value;
      if (!opened.value.value) return this.#homeRecovery(includeStory);
      const {directory, handle} = opened.value.value;
      const openedFile = await boundary(() => handle.getFile());
      if (!openedFile.ok) return checkpointRecoveryFailure(openedFile, "read_checkpoint");
      const file = openedFile.value;
      const read = await boundary(() => readBoundedCheckpointBytes(file));
      if (read.code === "QUEST_CHECKPOINT_SIZE_LIMIT") {
        const hashed = await boundary(() => assetHash(file));
        return hashed.ok ? {...read, kind:"corrupt", checkpointDigest:hashed.value, saveGeneration:this.#generation}
          : checkpointRecoveryFailure(hashed, "hash_oversized_checkpoint");
      }
      if (!read.ok) return checkpointRecoveryFailure(read, "read_checkpoint");
      const bytes = read.value;
      let text;
      try {
        text = checkpointDecoder.decode(bytes);
      } catch {
        return {...fail("再開データの UTF-8 が不正です。保存データを保持しました。"),
          kind:"corrupt", checkpointDigest:await digest(bytes), saveGeneration:this.#generation};
      }
      const recovered = reduce(state.value, "recovery", text);
      if (!recovered.ok || ["resume_confirmation", "defeat_confirmation"].includes(recovered.value.kind)) {
        const checkpointDigest = await digest(bytes);
        return {...recovered, ...(recovered.ok ? {} : {kind:recovered.kind ?? "corrupt"}),
          checkpointDigest, saveGeneration:this.#generation};
      }
      if (recovered.value.kind !== "completed") return recovered;
      const result = recovered.value.result;
      if (result.reward_applied !== true || result.reward_receipt_acknowledged !== true)
        return fail("確定済みのQuest報酬を確認できませんでした。再開データを保持しました。");
      const cleanup = await boundary(() => removeCheckpointFileAndVerifyAbsent(directory, checkpointName, bytes));
      if (!cleanup.ok) return Object.assign(cleanup, {kind:"checkpoint_cleanup_pending",
        code:"QUEST_REWARD_CHECKPOINT_CLEANUP_FAILED", path:"./.cache/" + checkpointName});
      return this.#homeRecovery(includeStory);
    }, {wait:Boolean(signal), signal});
  }
  async #homeRecovery(includeStory) {
    if (!includeStory) return ok({kind:"home"});
    const candidate = await transaction(state => ok(state.quest_return_candidate != null), "readonly");
    if (!candidate.ok) return candidate;
    if (candidate.value) {
      const cancelled = await transaction(state => reduce(state, "cancelQuestPreparation"));
      if (!cancelled.ok) return cancelled;
    }
    const cleaned = await clearAcknowledgedStoryRecovery({storageLocked:true});
    if (!cleaned.ok) return {...cleaned, exception:cleaned.exception, kind:"story_viewing_recovery_unverified"};
    const story = await transaction(value => JSON.parse(rustCore().read_offline_story_recovery(
      JSON.stringify(value), JSON.stringify(this.#generation))), "readonly");
    if (!story.ok) return {...story, exception:story.exception, kind:"story_viewing_recovery_unverified"};
    if (story.value.kind === "story") return ok({kind:"story_viewing_pending",
      questId:story.value.quest_id, completed:story.value.completed});
    if (story.value.kind !== "none") return {...fail("ストーリーとクエストの保存状態を再確認してください。"),
      kind:"story_viewing_recovery_unverified"};
    return ok({kind:"home"});
  }
  async #clearReceivedCheckpoint(state, result, recoverWrites) {
    if (state.quest_checkpoint === null) return ok(null);
    if (state.quest_checkpoint !== undefined)
      return this.#removeRunCheckpoint(state.quest_checkpoint, result.quest_run_id, false);
    let directory, handle;
    try {
      directory = await opfsDirectory([".cache"]);
      if (recoverWrites) {
        const restored = await recoverCheckpointWrite(directory);
        if (!restored.ok) return restored;
      } else if (await optionalCheckpointBytes(directory, checkpointWriteJournal) !== null) {
        return checkpointRecoveryFailure(fail("中断したクエスト保存は復旧画面で確認してください。"),
          "defer_checkpoint_journal_after_reward", checkpointWriteJournal);
      }
      handle = await directory.getFileHandle(checkpointName);
    } catch (error) {
      if (error.name === "NotFoundError") return ok(null);
      throw error;
    }
    const bytes = await readBoundedCheckpointBytes(await handle.getFile());
    const checked = reduce(state, "recovery", checkpointDecoder.decode(bytes));
    if (!checked.ok) throw new Error(checked.error);
    if (checked.value.kind !== "completed" ||
        checked.value.result.quest_run_id !== result.quest_run_id)
      throw new Error("受取済みの報酬と再開データが一致しません。");
    await removeCheckpointFileAndVerifyAbsent(directory, checkpointName, bytes);
    return ok(null);
  }
  async savePreparedWave(wave, waveDigest, validate, current, newQuestId, partyId, checkProgress) {
    const encoded = await boundary(() => wave.encode_checkpoint(waveDigest));
    if (!encoded.ok) return encoded;
    return this.saveCheckpoint(encoded.value, validate, committed => {
      wave.confirm_checkpoint(waveDigest, committed);
    }, current, newQuestId, partyId, checkProgress);
  }
  retryCheckpoint(identity, capacity, validate, current = () => true) {
    const expired = () => fail("クエストの再挑戦操作が更新されました。");
    const completed = snapshot => current() ? ok(snapshot) : {
      ...expired(), code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED", savedWaveIndex:identity.wave_index,
    };
    return this.#exclusive(async () => {
      if (!current()) return expired();
      const pending = await transaction(state => reduce(state, "pendingQuestEntry", identity), "readonly");
      if (!pending.ok) return pending;
      if (pending.value !== null) {
        const {snapshot} = pending.value;
        const validation = await boundary(() => validate(snapshot));
        const prepared = validation.ok ? validation.value : validation;
        if (!prepared.ok) return {...prepared, exception:prepared.exception, paidContinuePending:true};
        if (!current()) return {...expired(), paidContinuePending:true};
        const saved = await this.#recoverEntry();
        if (!saved.ok) return {...saved, exception:saved.exception, paidContinuePending:true};
        return completed(snapshot);
      }
      const checkpoint = await readSavedCheckpoint();
      if (!checkpoint.ok) return checkpoint;
      if (!current()) return expired();
      const previous = checkpoint.value;
      const verified = await validate(previous);
      if (!verified.ok) return verified;
      const next = await transaction(state => current() ? withClearStatus(state, identity.quest_id, capacity,
        bounds => reduce(state, "retryCheckpoint", previous, identity, bounds))
        : expired(), "readonly");
      if (!next.ok) return next;
      const prepared = await validate(next.value.snapshot);
      if (!prepared.ok) return prepared;
      const committed = await transaction(state => current() ? withClearStatus(state, identity.quest_id, capacity,
        bounds => reduce(state, "commitRetryCheckpoint", previous, identity, bounds, next.value))
        : expired());
      if (!committed.ok) return committed;
      const saved = await this.#recoverEntry();
      if (!saved.ok) return {...saved, exception:saved.exception, paidContinuePending:true};
      const verifiedSave = await readSavedCheckpoint();
      if (!verifiedSave.ok || verifiedSave.value !== next.value.snapshot)
        return {...fail("再挑戦の保存結果を確認できませんでした。"), code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED"};
      return completed(next.value.snapshot);
    });
  }
  async #recoverEntry() {
    const result = await boundary(async () => {
      const pending = await transaction(state => {
        if (state.quest_entry_pending != null) {
          if (state.story_defeat_decline_pending != null) return ok({conflictingStoryDecline:true});
          requireSettledQuestPartyEdit(state);
          if (state.quest_checkpoint !== undefined) {
            const checked = reduce(state, "pendingQuestEntry");
            return checked.ok ? ok({indexed:true, journal:checked.value}) : checked;
          }
        }
        return reduce(state, "pendingQuestEntry");
      }, "readonly");
      if (!pending.ok || pending.value === null) return pending;
      if (pending.value.indexed)
        return transaction(state => reduce(state, "finishQuestEntry", pending.value.journal.snapshot_sha256),
          "readwrite", {questEntryRecovery:true});
      if (pending.value.conflictingStoryDecline)
        return {...fail("未完了のクエスト入場と撤退が競合しています。保存データは保持されています。"),
          diagnostic:"quest_entry_conflicts_with_story_decline"};
      const journal = pending.value;
      const directory = await opfsDirectory([".cache"], true);
      const restored = await recoverCheckpointWrite(directory);
      if (!restored.ok) return restored;
      const previous = await optionalCheckpointBytes(directory, checkpointName);
      const observed = previous === null ? null : await digest(previous);
      if (observed !== journal.snapshot_sha256) {
        if (observed !== null && observed !== journal.previous_sha256)
          return fail("クエスト入場と直前の保存データが一致しません。");
        const saved = await writeCheckpoint(directory, journal.snapshot, () => ok(null), previous, null);
        if (!saved.ok) return saved;
      }
      const committed = await optionalCheckpointBytes(directory, checkpointName);
      if (committed === null || await digest(committed) !== journal.snapshot_sha256)
        return fail("確定したクエスト入場と再開データが一致しません。入場記録は保持されています。");
      return transaction(state => reduce(state, "finishQuestEntry", journal.snapshot_sha256),
        "readwrite", {questEntryRecovery:true});
    });
    const recovered = result.ok ? result.value : result;
    return recovered.ok ? recovered : checkpointRecoveryFailure(recovered, "recover_quest_entry");
  }
  saveCheckpoint(text, validate, confirm = null, current, newQuestId, partyId, checkProgress) {
    return this.#exclusive(async () => {
      if (current && !current()) return fail(expiredCheckpointWrite);
      const validated = await validate(text);
      if (!validated.ok) return validated;
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      if (current && !current()) return fail(expiredCheckpointWrite);
      if (newQuestId !== undefined || state.value.quest_checkpoint !== undefined)
        return this.#saveRunCheckpoint(text, validate, confirm, current, newQuestId, partyId, checkProgress);
      const result = await boundary(async () => {
        const directory = await opfsDirectory([".cache"], true);
        const restored = await recoverCheckpointWrite(directory);
        if (!restored.ok) return restored;
        const previousRead = await boundary(() => optionalCheckpointBytes(directory, checkpointName));
        if (!previousRead.ok) return checkpointRecoveryFailure(previousRead, "read_previous_checkpoint");
        const previousBytes = previousRead.value;
        if (current && !current()) return fail(expiredCheckpointWrite);
        const previous = previousBytes === null ? null : checkpointDecoder.decode(previousBytes);
        const permitted = reduce(state.value, "canSave", text, previous);
        if (!permitted.ok) return permitted;
        if (text === previous) {
          confirm?.(previous);
          return ok(null);
        }
        return writeCheckpoint(directory, text, validate, previousBytes, confirm, current, partyId);
      });
      return result.ok ? result.value : result;
    });
  }
  async #saveRunCheckpoint(text, validate, confirm, current, questId, partyId, checkProgress) {
    requireCheckpointSize(checkpointBytes(text).byteLength);
    const saved = await transaction(state => {
      if (current && !current()) return fail(expiredCheckpointWrite);
      if (questId !== undefined && state.quest_checkpoint !== text) {
        const progress = checkProgress?.(state);
        if (progress && !progress.ok) return progress;
        const admission = checkNewAdmission(state, questId, undefined, partyId ?? null,
          this.#generation, this.#completedStoryRequest);
        if (!admission.ok) return admission;
      }
      return reduce(state, "saveRunCheckpoint", text, this.#generation, questId, partyId);
    });
    if (!saved.ok) return saved;
    const checked = await boundary(async () => {
      const stored = await readSavedCheckpoint();
      if (!stored.ok) return stored;
      if (stored.value !== text) return fail("再開データの保存結果が一致しません。");
      const verified = await validate(stored.value);
      if (!verified.ok) return verified;
      if (current && !current()) return fail(expiredCheckpointWrite);
      confirm?.(stored.value);
      return ok(null);
    });
    const result = checked.ok ? checked.value : checked;
    return result.ok ? result : {...result, code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED", savedWaveIndex:saved.value};
  }
  #removeRunCheckpoint(text, runId, declined, wave = null, current = () => true) {
    return transaction(state => current()
      ? reduce(state, "removeRunCheckpoint", text, runId, declined, wave, this.#generation)
      : checkpointDiscardExpired());
  }
  deleteCheckpoint(expectedRunId, explicitlyDeclined = false, wave = null, current = () => true) {
    return this.#exclusive(async () => {
      if (!current()) return checkpointDiscardExpired();
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const permitted = reduce(state.value, "canDelete", expectedRunId, explicitlyDeclined);
      if (!permitted.ok) return permitted;
      if (!explicitlyDeclined && state.value.quest_checkpoint === null) return ok(null);
      if (state.value.quest_checkpoint !== undefined)
        return this.#removeRunCheckpoint(state.value.quest_checkpoint, expectedRunId, explicitlyDeclined, wave, current);
      const removed = await boundary(async () => {
        const directory = await opfsDirectory([".cache"]);
        if (!current()) return checkpointDiscardExpired();
        const restored = await recoverCheckpointWrite(directory);
        if (!restored.ok) return restored;
        const bytes = await readCheckpointBytes(directory, checkpointName);
        const text = checkpointDecoder.decode(bytes);
        const matches = reduce(state.value, "matchesCheckpoint", text, expectedRunId, wave);
        if (!matches.ok) return matches;
        if (!current()) return checkpointDiscardExpired();
        if (explicitlyDeclined && state.value.results?.[expectedRunId]?.outcome === "defeat") {
          const sha256 = await digest(bytes);
          const decline = await this.#prepareStoryDefeatDecline(expectedRunId,
            state.value.results[expectedRunId].quest_id, sha256, current);
          if (!decline.ok) return decline;
          return this.#finishDefeatCheckpointRemoval(directory, sha256, decline.value ? undefined : current);
        }
        await removeCheckpointFileAndVerifyAbsent(directory, checkpointName, bytes);
        return explicitlyDeclined ? this.#finishStoryDefeatDeclineIfPending() : ok(null);
      });
      return removed.ok ? removed.value : removed;
    });
  }
  discardUnavailableCheckpoint(expectedDigest, expectedKind, current = () => true, expectedGeneration) {
    return this.#exclusive(async () => {
      if (!current()) return checkpointDiscardExpired();
      if (expectedGeneration !== undefined && expectedGeneration !== this.#generation)
        return fail("保存状態が変更されました。再開データを確認し直してください。");
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const pending = reduce(state.value, "pendingReward");
      if (!pending.ok) return pending;
      if (pending.value !== null) return fail("受け取り確認待ちの Quest 報酬があります。");
      const entry = reduce(state.value, "pendingQuestEntry");
      if (!entry.ok) return entry;
      if (entry.value !== null) return fail("先に未完了のクエスト入場を復旧してください。");
      if (state.value.quest_checkpoint !== undefined) {
        const text = state.value.quest_checkpoint;
        if (typeof text !== "string" || await digest(checkpointBytes(text)) !== expectedDigest)
          return checkpointDiscardExpired();
        const recovery = reduce(state.value, "recovery", text, this.#generation);
        if (!recovery.ok || !["resume_confirmation", "defeat_confirmation"].includes(recovery.value.kind)
            || (expectedKind !== undefined && recovery.value.kind !== expectedKind)) return checkpointDiscardExpired();
        return this.#removeRunCheckpoint(text, JSON.parse(text).quest_run_id, true, null, current);
      }
      const directory = await opfsDirectory([".cache"]);
      const journal = await boundary(() => directory.getFileHandle(checkpointWriteJournal));
      if (journal.ok)
        return checkpointRecoveryFailure(fail("先に中断したクエスト保存を復旧してください。"),
          "check_checkpoint_before_discard", checkpointWriteJournal);
      if (journal.exception?.name !== "NotFoundError")
        return checkpointRecoveryFailure(journal, "check_checkpoint_before_discard", checkpointWriteJournal);
      const handle = await directory.getFileHandle("quest.json");
      const file = await handle.getFile();
      if (typeof expectedDigest !== "string" || await assetHash(file) !== expectedDigest)
        return fail("保存データが更新されました。再試行して確認してください。");
      let defeat;
      if (expectedKind !== undefined) {
        if (!["resume_confirmation", "defeat_confirmation"].includes(expectedKind))
          return fail("この保存状態では再開データを削除できません。");
        const recovery = reduce(state.value, "recovery", await readCheckpointText(file));
        if (!recovery.ok || recovery.value.kind !== expectedKind)
          return fail("保存データが更新されました。再試行して確認してください。");
        if (expectedKind === "defeat_confirmation") defeat = recovery.value.result;
      }
      if (!current()) return checkpointDiscardExpired();
      if (defeat) {
        const prepared = await this.#prepareStoryDefeatDecline(defeat.quest_run_id, defeat.quest_id, expectedDigest, current);
        if (!prepared.ok) return prepared;
        return this.#finishDefeatCheckpointRemoval(directory, expectedDigest, prepared.value ? undefined : current);
      }
      const latest = await readFileIfPresent(directory, checkpointName);
      if (latest === null || await assetHash(latest) !== expectedDigest)
        return fail("保存データが更新されました。再試行して確認してください。");
      if (!current()) return checkpointDiscardExpired();
      await removeCheckpointFileAndVerifyAbsent(directory, checkpointName);
      return ok(null);
    });
  }

  // A durable withdrawal can finish after the originating screen closes.
  async #finishDefeatCheckpointRemoval(directory, expectedDigest, current = () => true) {
    const bytes = await optionalCheckpointBytes(directory, checkpointName);
    if (bytes !== null && await digest(bytes) !== expectedDigest)
      return checkpointRecoveryFailure(fail("撤退対象と現在の再開データが一致しません。保存データは保持されています。"),
        "verify_checkpoint_before_defeat_discard");
    if (!current()) return checkpointDiscardExpired();
    if (bytes !== null) await removeCheckpointFileAndVerifyAbsent(directory, checkpointName, bytes);
    return this.#finishStoryDefeatDeclineIfPending();
  }

  #prepareStoryDefeatDecline(runId, questId, sha256, current = () => true) {
    return transaction(state => {
      if (!current()) return checkpointDiscardExpired();
      const prepared = reduce(state, "prepareStoryDefeatDecline", {run_id:runId, quest_id:questId, generation:this.#generation, sha256});
      return prepared.ok ? ok(state.story_defeat_decline_pending != null) : prepared;
    });
  }

  #finishStoryDefeatDeclineIfPending() {
    return transaction(state => state.story_defeat_decline_pending == null ? ok(null)
      : reduce(state, "finishStoryDefeatDecline", this.#generation), "readwrite",
      {storyDefeatDeclineRecovery:true});
  }

  async #recoverStoryDefeatDecline(state) {
    requireSettledQuestPartyEdit(state);
    const pending = reduce(state, "inspectStoryDefeatDecline", this.#generation);
    if (!pending.ok) return pending;
    let directory;
    try { directory = await opfsDirectory([".cache"]); }
    catch (error) {
      if (error.name !== "NotFoundError") throw error;
      return this.#finishStoryDefeatDeclineIfPending();
    }
    if (await optionalCheckpointBytes(directory, checkpointWriteJournal))
      return fail("撤退とクエストの保存処理が競合しています。保存データは保持されています。");
    const bytes = await optionalCheckpointBytes(directory, checkpointName);
    if (bytes !== null) {
      if (await digest(bytes) !== pending.value.sha256)
        return fail("撤退対象と現在の再開データが一致しません。保存データは保持されています。");
      const checkpoint = reduce(state, "recovery", checkpointDecoder.decode(bytes));
      if (!checkpoint.ok || checkpoint.value.kind !== "defeat_confirmation" ||
          checkpoint.value.result.quest_run_id !== pending.value.run_id ||
          checkpoint.value.result.quest_id !== pending.value.quest_id)
        return fail("撤退対象の敗北結果を照合できません。保存データは保持されています。");
      await removeCheckpointFileAndVerifyAbsent(directory, checkpointName, bytes);
    }
    return this.#finishStoryDefeatDeclineIfPending();
  }
}
