import {rustCore} from "../shared/rust-core.js";
import {boundary, isClientBuildTrial, requireNormalClientStorage} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";
import "../build-state.js";

export function partyEditJournal(operation, state, ...args) {
  const input = operation === "pending" || operation === "guard"
    ? {quest_party_edit_pending:state?.quest_party_edit_pending} : state;
  const result = JSON.parse(rustCore().quest_party_edit_journal(JSON.stringify(input ?? null), operation, JSON.stringify(args)));
  if (!result.ok) throw Object.assign(new Error(result.error), operation === "guard"
    ? {supportCode:"QUEST_PARTY_EDIT_RECOVERY_REQUIRED"} : {});
  return result.value;
}

export const ASSET_STORAGE_WRITE_LOCKS = Object.freeze(["asset-storage-owner", "asset-storage-io"]);
export const QUEST_RUN_LOCK = "reorsg-quest-run";
export const QUEST_PARTY_LOCK = "reorsg-quest-party";
export const QUEST_IDLE_ASSET_WRITE_LOCKS = Object.freeze([QUEST_RUN_LOCK, ...ASSET_STORAGE_WRITE_LOCKS]);
export const OFFLINE_SAVE_CHANNEL = "reorsg-offline-save";
export const LOCAL_OPERATION_SESSION_CHANNEL = "reorsg-operation-session";
export const localOperationSessionEvents = new EventTarget();

function notifyOfflineSave() {
  if (typeof BroadcastChannel !== "function") return;
  let channel;
  try {
    channel = new BroadcastChannel(OFFLINE_SAVE_CHANNEL);
    channel.postMessage(null);
  } catch (exception) {
    reportError("OFFLINE_SAVE_NOTIFICATION_FAILED", {component:"storage", operation:"notify_commit", exception});
  } finally {
    channel?.close();
  }
}

export function deletionPolicy(method,...args) {
  const result=JSON.parse(rustCore().local_deletion(method,JSON.stringify(args)));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
const ASSET_WRITER_STORE = "asset_writer_state";
const WRITER_UNINITIALIZED = "asset-writer-store-uninitialized";
const IMPORT_JOBS = "asset_import_jobs";
const IMPORT_ITEMS = "asset_import_items";
const IMPORT_BATCHES = "asset_import_batches";
const ASSET_REPAIR_OPERATIONS = "asset_repair_operations";
const ASSET_VERIFICATION = "asset_verification";
const OFFLINE_DATABASE_VERSION = 9;
const LOCAL_OPERATION_SESSION_KEY = "local_operation_session";
const LOCAL_SESSION_ID_BYTES = 16;
let localOperationOwner;
let activeOperationGeneration = null;
let operationSessionRequired = false;
let operationRecoveryDepth = 0;

function operationOwner() {
  localOperationOwner ??= Array.from(crypto.getRandomValues(new Uint8Array(LOCAL_SESSION_ID_BYTES)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  return localOperationOwner;
}

function operationSessionPolicy(method, ...args) {
  const result = JSON.parse(rustCore().local_operation_session(method, JSON.stringify(args)));
  if (!result.ok) {
    if (activeOperationGeneration !== null && (method === "check" || method === "activity"))
      queueMicrotask(() => localOperationSessionEvents.dispatchEvent(new Event("lost")));
    let diagnostic = ({
      "端末内操作セッションの保存情報が不正です。":"invalid_operation_session",
      "操作セッションが変更されました。最新の状態を確認してください。":"operation_session_changed",
      "端末時計が逆行しています。時刻を確認してください。":"operation_session_clock_reversed",
    })[result.error];
    if (diagnostic === "operation_session_changed" && (method === "check" || method === "activity")) {
      const [session, owner, now, generation] = args;
      if (session.phase !== "active") diagnostic = "operation_session_inactive";
      else if (session.owner_id !== owner || session.session_generation !== generation)
        diagnostic = "operation_session_owner_changed";
      else if (now >= session.expires_at_ms) diagnostic = "operation_session_expired";
    }
    const stage = "operation_session_" + method.replace(/[A-Z]/g, character => "_" + character.toLowerCase());
    throw Object.assign(new Error(result.error), {supportCode:"LOCAL_OPERATION_SESSION_INVALID",
      logContext:{stage, diagnostic}});
  }
  return result.value;
}

export function hasBoundOperationSession() { return activeOperationGeneration !== null; }
export function requireOperationSessionForClient() { operationSessionRequired = true; }

export async function withOperationSessionRecovery(work) {
  operationRecoveryDepth++;
  try { return await work(); }
  finally { operationRecoveryDepth--; }
}

function checkedOperationGeneration(terminal = false) {
  if (terminal && (activeOperationGeneration !== null || operationRecoveryDepth !== 0)) return null;
  if (activeOperationGeneration !== null) return activeOperationGeneration;
  if (operationSessionRequired && operationRecoveryDepth === 0)
    throw Object.assign(new Error("端末内の操作権を取得してください。"), {supportCode:"LOCAL_OPERATION_SESSION_INVALID",
      logContext:{stage:"operation_session_check", diagnostic:"operation_session_unbound"}});
  return null;
}

export async function bindLocalOperationSession(generation) {
  const confirmed = await localOperationSession("check", generation);
  if (activeOperationGeneration !== null && activeOperationGeneration !== generation)
    throw new Error("操作権を再取得するにはページの再読み込みが必要です。");
  activeOperationGeneration = generation;
  localOperationSessionEvents.dispatchEvent(Object.assign(new Event("observed"), {detail:confirmed.expires_at_ms}));
  return confirmed;
}

export async function verifyLocalOperationSession(activity = false) {
  const generation = checkedOperationGeneration();
  if (generation === null) return null;
  const confirmed = await localOperationSession(activity ? "activity" : "check", generation);
  localOperationSessionEvents.dispatchEvent(Object.assign(new Event("observed"), {detail:confirmed.expires_at_ms}));
  return confirmed;
}

function notifyOperationSessionChange() {
  if (typeof BroadcastChannel !== "function") return;
  let channel;
  try {
    channel = new BroadcastChannel(LOCAL_OPERATION_SESSION_CHANNEL);
    channel.postMessage(null);
  } catch (exception) {
    reportError("LOCAL_OPERATION_SESSION_NOTIFICATION_FAILED", {component:"storage",operation:"notify_operation_session",exception});
  } finally { channel?.close(); }
}

export async function requireBuildWritesAllowed() {
  requireNormalClientStorage();
  if (typeof indexedDB === "undefined" || !globalThis.navigator?.serviceWorker?.controller) return;
  if ((await reorsgClientBuildState()).pending)
    throw Object.assign(new Error("Clientの更新を確認するまで保存できません。"), {supportCode:"CLIENT_BUILD_UPDATE_PENDING"});
}

function openDatabase({existingOnly = false} = {}) {
  existingOnly ||= isClientBuildTrial();
  return new Promise((resolve,reject)=>{
    const request=existingOnly ? indexedDB.open("reorsg-offline") : indexedDB.open("reorsg-offline",OFFLINE_DATABASE_VERSION);
    request.onupgradeneeded=event=>{
      if (existingOnly) {
        request.transaction.abort();
        return;
      }
      const db=request.result;
      if (event.oldVersion === 0) db.createObjectStore("quest");
      if (event.oldVersion < 2) {
        db.createObjectStore(ASSET_WRITER_STORE);
        request.transaction.objectStore("quest").put(true, WRITER_UNINITIALIZED);
      }
      if (event.oldVersion < 3) {
        db.createObjectStore(IMPORT_JOBS);
        db.createObjectStore(IMPORT_ITEMS).createIndex("job_source", ["job_id", "source_index"], {unique: true});
        db.createObjectStore(IMPORT_BATCHES);
      }
      if (event.oldVersion < 4)
        request.transaction.objectStore(IMPORT_BATCHES).createIndex("job", "job_id", {unique: true});
      if (event.oldVersion < 5) db.createObjectStore(ASSET_VERIFICATION);
      if (event.oldVersion < 6) {
        request.transaction.objectStore(IMPORT_JOBS).createIndex("status", "status");
        request.transaction.objectStore(IMPORT_ITEMS).createIndex("job_state", ["job_id", "state"]);
      }
      if (event.oldVersion < 7)
        request.transaction.objectStore(IMPORT_ITEMS).createIndex("job", "job_id");
      if (event.oldVersion < 8)
        request.transaction.objectStore(IMPORT_ITEMS).createIndex("state", "state");
      if (event.oldVersion < 9)
        db.createObjectStore(ASSET_REPAIR_OPERATIONS).createIndex("operation", "operation_id");
    };
    request.onerror=()=>reject(request.error);
    request.onblocked=()=>reject(new Error("別の画面で保存状態を変更しています。"));
    request.onsuccess=()=>{
      const db=request.result;
      if (existingOnly && db.version !== OFFLINE_DATABASE_VERSION) {
        db.close();
        reject(new Error("保存データのデータベースVersionを確認できません。"));
        return;
      }
      db.onversionchange=()=>db.close();
      resolve(db);
    };
  });
}

// The operation record is independent of economy/deletion resets and lives in the same IDB store.
async function operationSessionTransaction(method, expected) {
  const write = !["read", "check", "readInvalid"].includes(method);
  if (write) await requireBuildWritesAllowed();
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("quest", write ? "readwrite" : "readonly");
    const store = tx.objectStore("quest");
    const request = store.get(LOCAL_OPERATION_SESSION_KEY);
    const completing = ["finishHandoff", "retargetHandoff", "resetInvalid"].includes(method);
    const stateRequest = completing ? store.get("state") : null;
    const controlRequest = completing ? store.get("deletion-control") : null;
    let readyCount = 0;
    let answer, failure;
    const ready = () => {
      if (++readyCount !== (completing ? 3 : 1)) return;
      try {
        if (completing) {
          const state = stateRequest.result;
          const control = controlRequest.result === undefined ? deletionPolicy("initial") : controlRequest.result;
          deletionPolicy("guard", control, null);
          if (state === null || state?.initial_party_pending !== undefined || partyEditJournal("pending", state) || ["quest_entry_pending",
            "story_defeat_decline_pending"].some(key => state?.[key] != null))
            throw new Error("未完了の保存処理を復旧してから操作権を引き継いでください。");
        }
        const record = request.result === undefined ? operationSessionPolicy("initial") : request.result;
        answer = operationSessionPolicy(method, record, operationOwner(), Date.now(), expected ?? null);
        if (write) store.put(answer, LOCAL_OPERATION_SESSION_KEY);
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    request.onsuccess = ready;
    if (completing) stateRequest.onsuccess = controlRequest.onsuccess = ready;
    tx.oncomplete = () => {
      db.close();
      if (write && method !== "activity") notifyOperationSessionChange();
      resolve(answer);
    };
    tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? new Error("操作セッションの保存が中断されました。")); };
  });
}

export function localOperationSession(method, expected = null) {
  if (!["read", "check", "activity", "acquireIdle", "beginHandoff", "readInvalid"].includes(method))
    throw new Error("操作セッションの操作が不正です。");
  return operationSessionTransaction(method, expected);
}

// The caller must stop old requests and settle existing recovery records before confirming ownership.
export function completeLocalOperationHandoff(expected, verifyRecovery) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (await verifyRecovery() !== true) throw new Error("以前の操作の安全な停止を確認できません。");
    const draining = expected.handoff_target_id === operationOwner() ? expected
      : await operationSessionTransaction("retargetHandoff", expected);
    return operationSessionTransaction("finishHandoff", draining);
  });
}

export function resetInvalidLocalOperationSession(expected, verifyRecovery) {
  return withLocks([QUEST_RUN_LOCK, "offline-economy-write", QUEST_PARTY_LOCK, ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (await verifyRecovery() !== true) throw new Error("以前の操作の安全な停止を確認できません。");
    return operationSessionTransaction("resetInvalid", expected);
  });
}
// IDB callbacks must schedule all reads and writes without awaiting OPFS.
export async function assetImportTransaction(work, write = false, verificationOnly = false, {terminal = false, activity = false} = {}) {
  if (write) await requireBuildWritesAllowed();
  const sessionGeneration = write ? checkedOperationGeneration(terminal) : null;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const stores = verificationOnly ? (sessionGeneration === null ? [ASSET_VERIFICATION] : [ASSET_VERIFICATION, "quest"])
      : [IMPORT_JOBS, IMPORT_ITEMS, IMPORT_BATCHES, ASSET_REPAIR_OPERATIONS, "quest", ASSET_VERIFICATION];
    const tx = db.transaction(stores, write ? "readwrite" : "readonly");
    let answer, failure, observedSession;
    const handle = callback => event => {
      try {
        callback(event);
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    tx.oncomplete = () => {
      db.close();
      if (observedSession) localOperationSessionEvents.dispatchEvent(Object.assign(new Event("observed"), {detail:observedSession.expires_at_ms}));
      resolve(answer);
    };
    tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? new Error("素材取込記録の保存が中断されました。")); };
    const verification = tx.objectStore(ASSET_VERIFICATION);
    const complete = value => { answer = value; };
    const run = handle(() => work(verificationOnly ? {verification, handle, complete} : {
      jobs: tx.objectStore(IMPORT_JOBS),
      items: tx.objectStore(IMPORT_ITEMS),
      batches: tx.objectStore(IMPORT_BATCHES),
      repairs: tx.objectStore(ASSET_REPAIR_OPERATIONS),
      counters: tx.objectStore("quest"),
      verification,
      handle,
      complete,
    }));
    if (sessionGeneration === null) run();
    else {
      const session = tx.objectStore("quest").get(LOCAL_OPERATION_SESSION_KEY);
      session.onsuccess = handle(() => {
        operationSessionPolicy("check", session.result, operationOwner(), Date.now(), sessionGeneration);
        if (activity) {
          observedSession = operationSessionPolicy("activity", session.result, operationOwner(), Date.now(), sessionGeneration);
          tx.objectStore("quest").put(observedSession, LOCAL_OPERATION_SESSION_KEY);
        }
        run();
      });
    }
  });
}
export async function assetWriterTransaction(change, write = false, {terminal = false} = {}) {
  if (write) requireNormalClientStorage();
  const sessionGeneration = write ? checkedOperationGeneration(terminal) : null;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([ASSET_WRITER_STORE, "quest"], write ? "readwrite" : "readonly");
    const store = tx.objectStore(ASSET_WRITER_STORE);
    const quest = tx.objectStore("quest");
    const owner = store.get("owner");
    const initialized = quest.get(WRITER_UNINITIALIZED);
    const session = sessionGeneration === null ? null : quest.get(LOCAL_OPERATION_SESSION_KEY);
    let pending = session ? 3 : 2;
    let answer, failure;
    const ready = () => {
      if (--pending) return;
      try {
        if (session) operationSessionPolicy("check", session.result, operationOwner(), Date.now(), sessionGeneration);
        const result = change(owner.result, initialized.result === true);
        answer = result.answer;
        if (write && Object.hasOwn(result, "owner")) {
          store.put(result.owner, "owner");
          if (initialized.result === true) quest.put(false, WRITER_UNINITIALIZED);
        }
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    owner.onsuccess = initialized.onsuccess = ready;
    if (session) session.onsuccess = ready;
    tx.oncomplete = () => { db.close(); resolve(answer); };
    tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? new Error("素材書込み記録の保存が中断されました。")); };
  });
}
export function canReserveLocalIds(previous, count) {
  // The last reserved ID is previous + count and must remain a safe integer.
  return Number.isSafeInteger(previous) && previous >= 0 && previous <= Number.MAX_SAFE_INTEGER - count;
}

export async function allocateLocalId(kind) {
  requireNormalClientStorage();
  const sessionGeneration = checkedOperationGeneration();
  if (!["import_id", "operation_id", "generation_id"].includes(kind))
    throw new Error("Invalid local ID kind");
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("quest", "readwrite");
    const store = tx.objectStore("quest");
    const key = "local-id:" + kind;
    const read = store.get(key);
    const session = sessionGeneration === null ? null : store.get(LOCAL_OPERATION_SESSION_KEY);
    let pending = session ? 2 : 1;
    let id;
    let failure;
    const ready = () => {
      if (--pending) return;
      try {
        if (session) operationSessionPolicy("check", session.result, operationOwner(), Date.now(), sessionGeneration);
      } catch (error) { failure = error; tx.abort(); return; }
      const previous = read.result === undefined ? 0 : read.result;
      if (!canReserveLocalIds(previous, 1)) {
        failure = new Error("Invalid or exhausted local ID counter");
        tx.abort();
        return;
      }
      // The next ID is the last committed ID plus one.
      id = previous + 1;
      store.put(id, key);
    };
    read.onsuccess = ready;
    if (session) session.onsuccess = ready;
    tx.oncomplete = () => { db.close(); resolve(id); };
    tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? new Error("Local ID allocation aborted")); };
  });
}
// The callback is synchronous: state, deletion generation and journal share one IDB transaction.
export async function offlineTransaction(change,write=false,{
  existingOnly = false, questEntryRecovery = false, initialOwnershipRecovery = false,
  storyDefeatDeclineRecovery = false,
  questPartyEditRecovery = false,
  operationSessionGeneration = null, operationActivity = null,
} = {}) {
  const terminalRecovery = questEntryRecovery || initialOwnershipRecovery || storyDefeatDeclineRecovery || questPartyEditRecovery;
  if (write && operationSessionGeneration === null) operationSessionGeneration = checkedOperationGeneration(
    terminalRecovery);
  if (write && existingOnly) throw new Error("Read-only verification cannot write saved data");
  if (operationActivity && (!write || operationSessionGeneration === null))
    throw new Error("操作セッションの更新条件が不正です。");
  if (write) await requireBuildWritesAllowed();
  const db=await openDatabase({existingOnly});
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("quest",write?"readwrite":"readonly"),store=tx.objectStore("quest");
    const stateRequest=store.get("state"),controlRequest=store.get("deletion-control"),
      economyRequest=store.get("economy-initialized");
    const sessionRequest = operationSessionGeneration === null ? null : store.get(LOCAL_OPERATION_SESSION_KEY);
    let count=0,answer,error,changed=false,observedSession;
    const ready=()=>{
      if(++count !== (sessionRequest ? 4 : 3))return;
      try{
        if (sessionRequest) operationSessionPolicy("check", sessionRequest.result, operationOwner(), Date.now(), operationSessionGeneration);
        if(controlRequest.result===null)throw new Error("削除管理情報が破損しています。");
        if(stateRequest.result===null)throw new Error("経済正本が破損しています。");
        if (stateRequest.result?.initial_party_pending !== undefined && !initialOwnershipRecovery)
          throw new Error("初回配布の保存を復旧してください。");
        if (write && stateRequest.result?.quest_entry_pending != null && !questEntryRecovery)
          throw new Error("未完了のクエスト入場を復旧してください。");
        if (write && stateRequest.result?.story_defeat_decline_pending != null && !storyDefeatDeclineRecovery)
          throw Object.assign(new Error("未完了のクエスト撤退を復旧してください。"),
            {supportCode:"STORY_DEFEAT_DECLINE_RECOVERY_REQUIRED"});
        if (write && !questPartyEditRecovery) partyEditJournal("guard", stateRequest.result);
        const control=controlRequest.result===undefined?deletionPolicy("initial"):controlRequest.result;
        const result=change(stateRequest.result,control,economyRequest.result);
        answer=result.answer;
        if(write){
          const changedState=Object.hasOwn(result,"state");
          const changedControl=Object.hasOwn(result,"control");
          if(changedState)store.put(result.state,"state");
          if(changedControl)store.put(result.control,"deletion-control");
          if(result.economyInitialized===true)store.put(true,"economy-initialized");
          if (sessionRequest && (operationActivity === true || (operationActivity === null && !terminalRecovery && result.operationActivity !== false && (changedState || changedControl)))) {
            observedSession = operationSessionPolicy("activity", sessionRequest.result, operationOwner(), Date.now(), operationSessionGeneration);
            store.put(observedSession, LOCAL_OPERATION_SESSION_KEY);
          }
          changed=changedState||changedControl;
        }
      }catch(failure){error=failure;tx.abort();}
    };
    stateRequest.onsuccess=ready;controlRequest.onsuccess=ready;economyRequest.onsuccess=ready;
    if (sessionRequest) sessionRequest.onsuccess = ready;
    tx.oncomplete=()=>{
      db.close();
      resolve(answer);
      if (observedSession) localOperationSessionEvents.dispatchEvent(Object.assign(new Event("observed"), {detail:observedSession.expires_at_ms}));
      if(changed)notifyOfflineSave();
    };
    tx.onabort=()=>{db.close();reject(error??tx.error??new Error("保存が中断されました。"));};
    tx.onerror=()=>{error??=tx.error;};
  });
}
export async function generation() {
  return offlineTransaction((_state,control)=>({answer:deletionPolicy("guard",control,null)}),
    false, {initialOwnershipRecovery:true});
}

export async function enableOfflineStoryUnlock(expectedGeneration, current = () => true) {
  return boundary(async () => {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0)
      throw new Error("ストーリー設定の保存世代を確認できません。");
    const {hasActiveQuestCheckpoint} = await import("../quest/storage/checkpoint-files.js");
    return withLocks([QUEST_RUN_LOCK, "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
      const hasActiveQuest = await hasActiveQuestCheckpoint();
      return offlineTransaction((state, control) => {
        deletionPolicy("guard", control, expectedGeneration);
        if (!current()) throw new Error("ストーリー設定の操作が更新されました。");
        const result = JSON.parse(rustCore().enable_offline_story_unlock(JSON.stringify(state ?? null), hasActiveQuest));
        if (!result.ok) throw new Error(result.error);
        return result.value === null ? {answer:false} : {state:result.value, answer:true};
      }, true);
    });
  });
}

export async function withLocks(names, work, {wait = false, signal} = {}) {
  if (!navigator.locks) throw Object.assign(new Error("排他保存に対応したブラウザーが必要です。"), {supportCode:"STORAGE_LOCK_UNAVAILABLE"});
  const options = wait ? {mode:"exclusive", ...(signal ? {signal} : {})} : {mode:"exclusive", ifAvailable:true};
  const next = index => {
    signal?.throwIfAborted();
    if (index === names.length) return work();
    return navigator.locks.request(names[index], options, lock => {
      if (!lock) throw Object.assign(new Error("他の操作が実行中です。完了後に再試行してください。"), {
        supportCode:"STORAGE_BUSY", storageLock:names[index],
      });
      return next(index + 1);
    });
  };
  return next(0);
}
export async function guardedWrite(expected,work,names=ASSET_STORAGE_WRITE_LOCKS,lockOptions) {
  const result=await boundary(()=>withLocks(names,async()=>{
    await requireBuildWritesAllowed();
    await verifyLocalOperationSession();
    await offlineTransaction((_state,control)=>({answer:deletionPolicy("guard",control,expected)}));
    return work();
  }, lockOptions));
  return result.ok?result.value:result;
}
