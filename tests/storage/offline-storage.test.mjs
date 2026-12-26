import core from "../support/wasm-core.mjs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import {LocalDeletion} from "../../web/storage/deletion/local-deletion.js";
import {installDictionarySettingsUI} from "../../web/game-data/dictionary/settings/dictionary-settings-ui.js";
import {prepareStartupLocalAssets} from "../../web/startup/startup-local-assets.js";
import {allocateLocalId,assetImportTransaction,bindLocalOperationSession,deletionPolicy,generation,guardedWrite,localOperationSession,offlineTransaction,OFFLINE_SAVE_CHANNEL,verifyLocalOperationSession} from "../../web/storage/offline-store.js";
import {QuestPartyStorage} from "../../web/quest/party/quest-party-storage.js";
import {applyClientBuild} from "../../web/distribution/build/update/client-build-apply.js";
import {checkOfflineDrawStorage, normalizeInitialInventory, prepareOfflineEconomy, readOfflineDrawHistory, readOfflineDrawReceipt, readOfflineHomeProgress,
  saveOfflineDraw} from "../../web/economy/offline-economy.js";
import {appendImportItems, completeImportEnumeration, createImportJob, finishImportJob, listWaitingImportJobs} from "../../web/asset-import/storage/asset-import-records.js";
import {browser} from "../support/storage-fixtures.mjs";

test("checkpoint-only reset journals an unreadable snapshot without deleting other save files", async t => {
  const env = browser();
  t.after(() => env.restore());
  env.files.set(".cache/quest.json", "invalid checkpoint");
  env.files.set("settings/quest_party.json", "party");
  env.files.set("log/error.log", "diagnostics");
  env.files.set("assets/test.png", "user asset");
  const deletion = new LocalDeletion();
  const original = await deletion.preview({categories:["checkpoint"], assetPaths:[]});
  assert.deepEqual(original.files.map(item => item.path), [".cache/quest.json"]);
  env.files.set(".cache/quest.json", "replacement checkpoint");
  await assert.rejects(deletion.execute(original), /Data changed/);
  const updated = await deletion.preview({categories:["checkpoint"], assetPaths:[]});
  assert.equal((await deletion.execute(updated)).complete, true);
  assert.equal(env.files.has(".cache/quest.json"), false);
  assert.equal(env.files.get("settings/quest_party.json"), "party");
  assert.equal(env.files.get("log/error.log"), "diagnostics");
  assert.equal(env.files.get("assets/test.png"), "user asset");
});

test("startup opens local storage without modifying user assets", async t => {
  const env = browser();
  t.after(() => env.restore());
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const listeners = new Map();
  Object.defineProperty(globalThis, "document", {configurable:true, value:{
    addEventListener(type, handler) { listeners.set(type, handler); },
  }});
  t.after(() => {
    if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
    else delete globalThis.document;
  });
  const placedMaterial = "assets/images/existing.png";
  env.files.set(placedMaterial, "existing user asset bytes");
  assert.equal((await prepareStartupLocalAssets()).ok, true);
  assert.equal(typeof listeners.get("visibilitychange"), "function");
  assert.equal(env.files.get(placedMaterial), "existing user asset bytes");
  assert.deepEqual(env.writes, []);
});

test("asset settings remain busy through the preference write and its readback", async t => {
  const env = browser();
  t.after(() => env.restore());
  const field = () => ({checked:false, addEventListener(name, handler) { this[name] = handler; }});
  const allowDictionaryUpdate = field();
  const assetSettingsStatus = {};
  const settings = installDictionarySettingsUI({
    assetSettingsStatus, allowDictionaryUpdate, operatorStatus:{},
  });
  assert.equal(settings.busy, false);
  await settings.load();
  allowDictionaryUpdate.checked = false;
  const saved = allowDictionaryUpdate.change();
  assert.equal(settings.busy, true);
  await saved;
  assert.equal(settings.busy, false);
  assert.equal(env.files.has("config.cnf"), false);
  assert.equal(env.files.get("settings/config_cfg_override.yaml"), "update_asset_dictionary: false\n");
  assert.equal(assetSettingsStatus.textContent, "保存しました。");
  const deletion = new LocalDeletion();
  const plan = await deletion.preview({categories:["settings"], assetPaths:[]});
  assert.equal((await deletion.execute(plan)).complete, true);
  allowDictionaryUpdate.checked = true;
  await allowDictionaryUpdate.change();
  assert.equal(env.files.has("settings/config_cfg_override.yaml"), false);
  assert.match(assetSettingsStatus.textContent, /ASSET_SETTINGS_SAVE_FAILED/);
});

test("offline storage notifies Home only after an economy or deletion change commits", async t => {
  const env = browser();
  const original = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const sent = [];
  Object.defineProperty(globalThis, "BroadcastChannel", {configurable:true, value:class {
    constructor(name) { assert.equal(name, OFFLINE_SAVE_CHANNEL); }
    postMessage(payload) { sent.push({payload, state:env.records.get("state")}); }
    close() {}
  }});
  t.after(() => {
    env.restore();
    if (original) Object.defineProperty(globalThis, "BroadcastChannel", original);
    else delete globalThis.BroadcastChannel;
  });
  await offlineTransaction(() => ({answer:null}));
  await assert.rejects(offlineTransaction(() => { throw new Error("rejected write"); }, true), /rejected write/);
  assert.deepEqual(sent, []);
  await offlineTransaction(() => ({state:{revision:1}}), true);
  assert.deepEqual(sent, [{payload:null, state:{revision:1}}]);
});

test("asset writer holds the owner and I/O locks until storage work settles", async t => {
  const env = browser();
  t.after(() => env.restore());
  const epoch = await generation();
  env.held.add("asset-storage-io");
  const blocked = await guardedWrite(epoch, () => assert.fail("must wait for the I/O lock"));
  assert.equal(blocked.code, "STORAGE_BUSY");
  assert.equal(env.held.has("asset-storage-owner"), false);
  env.held.delete("asset-storage-io");
  await guardedWrite(epoch, async () => {
    assert.deepEqual([...env.held], ["asset-storage-owner", "asset-storage-io"]);
    await Promise.resolve();
    assert.deepEqual([...env.held], ["asset-storage-owner", "asset-storage-io"]);
  });
  assert.equal(env.held.size, 0);
});

test("committed economy survives a failed OPFS copy and refuses a missing principal", async () => {
  const env = browser();
  const copy = "settings/gacha/owned_characters.json";
  const owned = Array(9999).fill({owned_instance_id:0,character_id:0,level:0,limit_break:0});
  owned[0] = {owned_instance_id:1, character_id:1001,level:1,limit_break:0};
  const initial = {initialized:true,story_read_flags:{},quest_clear_flags:{}, balances:{1:5,2:0,3:0,4:0}, results:{}, applied_runs:[],
    episode_pt_by_character_id:{}, gacha_receipts:{}, owned_characters:owned,
    owned_sale_locks:{}, auto_sale_lock_min_rank:"SUPER SUPER RARE",
    next_run_id:1, next_owned_instance_id:2, next_gacha_operation_id:1,
    offline_balance_revision:0, inventory_revision:0, last_gacha_time_us:0};
  const noReinitialization = () => assert.fail("must preserve initialized state");
  try {
    env.records.set("state", initial);
    env.failures.add(copy);
    const first = await prepareOfflineEconomy();
    assert.equal(first.state.ok,true);
    assert.equal(first.inventory.ok,false);
    assert.equal(env.records.get("economy-initialized"),true);
    assert.deepEqual(env.records.get("state"),initial);
    env.failures.delete(copy);
    assert.equal((await prepareOfflineEconomy()).inventory.ok,true);
    assert.deepEqual(JSON.parse(env.files.get(copy)),owned);
    const duplicate = structuredClone(initial);
    duplicate.owned_characters[1] = {...duplicate.owned_characters[0],owned_instance_id:2};
    duplicate.next_owned_instance_id = 3;
    env.records.set("state",duplicate);
    env.files.set(copy,JSON.stringify(duplicate.owned_characters));
    const normalize = state => state.owned_characters[1].owned_instance_id === 0 ? null : {
      ...state, inventory_revision:state.inventory_revision+1,
      owned_characters:state.owned_characters.map((slot,index) => index === 1 ? owned[1] : slot),
    };
    await normalizeInitialInventory(normalize);
    assert.equal(env.records.get("state").inventory_revision,1);
    assert.deepEqual(JSON.parse(env.files.get(copy)),owned);
    await normalizeInitialInventory(normalize);
    assert.equal(env.records.get("state").inventory_revision,1);
    env.records.set("state", initial);
    await checkOfflineDrawStorage();
    const quote = await checkOfflineDrawStorage("HolyStone", 1);
    assert.deepEqual(quote, {currency_item:"1", cost:5, balance:5, free_slots:9998,
      balance_revision:0, inventory_revision:0});
    const changed = structuredClone(initial);
    changed.balances[1] = 10;
    env.records.set("state", changed);
    await assert.rejects(saveOfflineDraw({currency:"HolyStone", draws:1, quote,
      prepareDraw:noReinitialization}), {supportCode:"GACHA_QUOTE_CHANGED"});
    assert.deepEqual(env.records.get("state"), changed);
    const revised = {...initial, inventory_revision:1};
    env.records.set("state", revised);
    await assert.rejects(saveOfflineDraw({currency:"HolyStone", draws:1, quote,
      prepareDraw:noReinitialization}), {supportCode:"GACHA_QUOTE_CHANGED"});
    assert.deepEqual(env.records.get("state"), revised);
    env.records.set("state", initial);
    await assert.rejects(saveOfflineDraw({
      currency:"HolyStone", draws:1, quote, prepareDraw:noReinitialization,
      verifyTable() { throw new Error("table changed"); },
    }), /table changed/);
    assert.deepEqual(env.records.get("state"), initial);
    let tableCurrent = true;
    await assert.rejects(saveOfflineDraw({
      currency:"HolyStone", draws:1, quote,
      verifyTable() { if (!tableCurrent) throw new Error("table changed during draw"); },
      async prepareDraw() {
        tableCurrent = false;
        return {character_ids:[1001]};
      },
    }), /table changed during draw/);
    assert.deepEqual(env.records.get("state"), {...initial, next_gacha_operation_id:2});
    env.records.set("state", initial);
    env.held.add("reorsg-quest-run");
    await assert.rejects(saveOfflineDraw({currency:"HolyStone",draws:1,prepareDraw:noReinitialization}));
    env.held.delete("reorsg-quest-run");
    const pending = structuredClone(initial);
    pending.results["1"] = {result_finalized:true,reward_receipt_acknowledged:false};
    env.records.set("state",pending);
    await assert.rejects(saveOfflineDraw({currency:"HolyStone",draws:1,prepareDraw:noReinitialization}), /Quest/);
    assert.deepEqual(env.records.get("state"),pending);
    env.records.set("state",initial);
    const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis,"performance");
    try {
      Object.defineProperty(globalThis,"performance",{
        configurable:true,value:{timeOrigin:NaN,now:() => 0},
      });
      await assert.rejects(saveOfflineDraw({
        currency:"HolyStone",draws:1,prepareDraw() {
          assert.fail("must reject an invalid clock before preparing a draw");
        },
      }), /Invalid Gacha clock/);
      assert.deepEqual(env.records.get("state"),initial);
    } finally {
      if (performanceDescriptor) Object.defineProperty(globalThis,"performance",performanceDescriptor);
      else delete globalThis.performance;
    }
    await assert.rejects(saveOfflineDraw({
      currency:"HolyStone", draws:1, playerId:"18446744073709551615",
      prepareDraw:noReinitialization,
    }), /Invalid offline draw PlayerID/);
    assert.deepEqual(env.records.get("state"), initial);
    await assert.rejects(saveOfflineDraw({
      currency:"HolyStone",draws:1,playerId:"7",prepareDraw({id,timeUs,seed}) {
        assert.equal(id,1);
        assert.equal(env.records.get("state").next_gacha_operation_id, 2);
        assert.equal(BigInt(seed), BigInt(timeUs) ^ 7n);
        return {character_ids:[]};
      },
    }));
    assert.deepEqual(env.records.get("state"),{...initial,next_gacha_operation_id:2});
    let playerId = "18446744073709551614";
    let playerReads = 0;
    const draw = await saveOfflineDraw({currency:"HolyStone",draws:1,quote,
      readPlayerId() { playerReads++; return playerId; },
      prepareDraw({id,timeUs,seed,playerId:acceptedPlayer}) {
      assert.equal(id,2);
      assert.match(timeUs,/^[1-9][0-9]+$/);
      assert.equal(acceptedPlayer,playerId);
      assert.equal(BigInt(seed), BigInt(timeUs) ^ BigInt(playerId));
      playerId = "0";
      env.failures.add(copy);
      return {gacha_id:0,manifest_sha256:"b".repeat(64),
        game_assets_commit:"c".repeat(40),table_path:"./assets/gacha/gacha_rare_0.json",
        table_sha256:"a".repeat(64),character_ids:[1001],verified_ranks:{1001:0}};
    }});
    assert.equal(playerReads,1);
    assert.equal(draw.kind,"recovery_required");
    assert.ok(draw.exception instanceof Error);
    await assert.rejects(checkOfflineDrawStorage(), /同期/);
    assert.equal(env.records.get("state").balances[1],0);
    assert.equal(env.records.get("state").gacha_receipts["2"].player_id,"18446744073709551614");
    const pendingLookup = await readOfflineDrawReceipt(draw.operationId);
    assert.equal(pendingLookup.kind, "recovery_required");
    assert.ok(pendingLookup.exception instanceof Error);
    const pendingHistory = await readOfflineDrawHistory();
    assert.equal(pendingHistory.inventory.ok, false);
    assert.ok(pendingHistory.inventory.exception instanceof Error);
    assert.equal((await readOfflineDrawReceipt(1)).kind, "receipt_missing");
    assert.equal(env.records.get("state").balances[1], 0);
    env.failures.delete(copy);
    const oldBuildState = globalThis.reorsgClientBuildState;
    try {
      globalThis.reorsgClientBuildState = async () => ({pending:{}});
      navigator.serviceWorker = {controller:{}};
      const blocked = await readOfflineDrawReceipt(draw.operationId);
      assert.equal(blocked.kind,"recovery_required");
      assert.equal(blocked.code,"CLIENT_BUILD_UPDATE_PENDING");
    } finally {
      delete navigator.serviceWorker;
      globalThis.reorsgClientBuildState = oldBuildState;
    }
    const afterRestart = await prepareOfflineEconomy(null);
    assert.deepEqual(afterRestart.recoveredDraw,env.records.get("state").gacha_receipts["2"]);
    const alreadySynced = await prepareOfflineEconomy(noReinitialization);
    assert.equal(alreadySynced.recoveredDraw,null);
    assert.deepEqual(alreadySynced.receiptIds, [2]);
    assert.deepEqual(alreadySynced.latestDraw,afterRestart.recoveredDraw);
    assert.equal((await saveOfflineDraw({operationId:draw.operationId,prepareDraw:noReinitialization})).ok,false);
    const replayed = await readOfflineDrawReceipt(draw.operationId);
    const newerState = structuredClone(env.records.get("state"));
    newerState.balances["3"] = 100;
    env.records.set("state", newerState);
    const beforeLookup = structuredClone(env.records.get("state"));
    const inspected = await readOfflineDrawReceipt(draw.operationId, {includeSnapshot:true});
    assert.deepEqual(inspected.value.receipt, replayed.value);
    assert.deepEqual(inspected.value.receiptIds, [2]);
    assert.equal(inspected.value.balances["3"], 100);
    assert.deepEqual(inspected.value.owned[1], {owned_instance_id:2,character_id:1001,level:1,limit_break:0});
    assert.equal(inspected.value.repaired, false);
    env.files.delete(copy);
    const repaired = await readOfflineDrawReceipt(draw.operationId, {includeSnapshot:true});
    assert.equal(repaired.value.repaired, true);
    assert.deepEqual(repaired.value.receipt, inspected.value.receipt);
    const history = await readOfflineDrawHistory();
    assert.deepEqual(history.receiptIds, [2]);
    assert.equal(history.owned.length, 9999);
    assert.deepEqual(history.owned[1], {owned_instance_id:2,character_id:1001,level:1,limit_break:0});
    const getDirectory = navigator.storage.getDirectory;
    const unavailable = new DOMException("Inventory storage cannot be opened", "NotReadableError");
    try {
      navigator.storage.getDirectory = async () => { throw unavailable; };
      const blockedHistory = await readOfflineDrawHistory();
      assert.deepEqual(blockedHistory.receiptIds, [draw.operationId]);
      assert.equal(blockedHistory.inventory.exception, unavailable);
      assert.equal(blockedHistory.latestDraw, null);
      assert.equal(blockedHistory.owned, null);
    } finally {
      navigator.storage.getDirectory = getDirectory;
    }
    assert.deepEqual((await readOfflineDrawReceipt(draw.operationId)).value, replayed.value);
    assert.equal((await readOfflineDrawReceipt(1)).kind,"receipt_missing");
    const missingWithSnapshot = await readOfflineDrawReceipt(1, {includeSnapshot:true});
    assert.equal(missingWithSnapshot.kind,"receipt_missing");
    assert.deepEqual(missingWithSnapshot.snapshot.receiptIds, [2]);
    assert.equal(missingWithSnapshot.snapshot.balances["3"], 100);
    env.files.delete(copy);
    const missingWithUnsyncedInventory = await readOfflineDrawReceipt(1, {includeSnapshot:true});
    assert.equal(missingWithUnsyncedInventory.kind,"receipt_missing");
    assert.equal(missingWithUnsyncedInventory.snapshot.inventory.ok,false);
    assert.equal(env.files.has(copy),false);
    assert.equal((await readOfflineDrawHistory()).inventory.ok,true);
    await assert.rejects(readOfflineDrawReceipt(3),/not issued/);
    assert.deepEqual(env.records.get("state"),beforeLookup);
    assert.deepEqual(replayed.value,env.records.get("state").gacha_receipts["2"]);
    assert.deepEqual(JSON.parse(env.files.get(copy))[1],{owned_instance_id:2,character_id:1001,level:1,limit_break:0});
    env.held.add("offline-economy-write");
    env.held.add("asset-storage-io");
    try {
      assert.equal(await readOfflineHomeProgress(state => state.balances["3"]), 100);
    } finally {
      env.held.delete("asset-storage-io");
      env.held.delete("offline-economy-write");
    }
    env.records.delete("state");
    env.files.delete(copy);
    await assert.rejects(readOfflineDrawHistory(), /正本が見つかりません/);
    await assert.rejects(prepareOfflineEconomy(), /正本が見つかりません/);
    assert.equal(env.records.has("state"),false);
    env.records.delete("economy-initialized");
    env.files.set(copy, "[]");
    await assert.rejects(readOfflineDrawHistory(), /正本が見つかりません/);
    await assert.rejects(readOfflineHomeProgress(noReinitialization), /正本が見つかりません/);
    env.files.delete(copy);
    assert.equal(await readOfflineDrawHistory(), null);
    assert.deepEqual(await readOfflineHomeProgress(noReinitialization), {ok:true,value:null});
    assert.equal(await prepareOfflineEconomy(null), null);
    assert.equal(env.records.has("state"), false);
  } finally {
    env.restore();
  }
});

test("partial deletion survives a new controller, blocks stale writes and keeps protected files",async()=>{
  const env=browser();
  try{
    class ChunkedCacheFile extends Blob {
      arrayBuffer() { assert.fail("Cache verification must read bounded slices"); }
      slice(start, end) {
        assert.ok(end - start <= 1024 * 1024);
        return super.slice(start, end);
      }
    }
    env.files.set("cache/temp/a",new ChunkedCacheFile([new Uint8Array(1024 * 1024 + 1)]));
    env.files.set("settings/audio_volumes.json","unselected audio settings");
    env.readbacks.set("settings/audio_volumes.json", () => assert.fail("Unselected settings must not be read"));
    const recoveryFiles = ["cache/game_assets/candidate.json",
      "cache/temp/asset_repair/1/evidence/0", "cache/obsolete_assets/1/original.png"];
    for (const path of recoveryFiles) env.files.set(path,"preserved recovery data");
    env.files.set("game_info.json","distribution");env.files.set("settings/token.json","authentication");
    let catalog = "first";
    const editor=new QuestPartyStorage(text=>({ok:true,value:JSON.parse(text)}), () => catalog);
    const staleEdit = await editor.beginEdit();
    assert.equal(staleEdit.ok,true);
    const epoch=await generation();
    env.files.set("settings/quest_party.json","party");
    const deletion=new LocalDeletion();
    const plan=await deletion.preview({categories:["party","cache"],assetPaths:[]});
    env.failures.add("settings/quest_party.json");
    const first=await deletion.execute(plan);assert.equal(first.complete,false);
    assert.equal(env.files.has("cache/temp/a"),false);
    assert.equal(env.records.get("deletion-control").pending.completed.length,1);
    const update = await applyClientBuild({canApply:() => true});
    assert.equal(update.kind,"deferred",update.error);
    assert.equal(update.diagnostic,"local_deletion_pending");
    assert.equal((await guardedWrite(epoch,()=>{throw new Error("must not run");})).ok,false);
    env.failures.clear();
    const oldBuildState = globalThis.reorsgClientBuildState;
    try {
      globalThis.reorsgClientBuildState = async () => ({pending:{}});
      navigator.serviceWorker = {controller:{}};
      await assert.rejects(new LocalDeletion().resume(), {supportCode:"CLIENT_BUILD_UPDATE_PENDING"});
      assert.equal(env.files.get("settings/quest_party.json"),"party");
      assert.equal(env.records.get("deletion-control").pending.completed.length,1);
    } finally {
      delete navigator.serviceWorker;
      globalThis.reorsgClientBuildState = oldBuildState;
    }
    const operationJournal = "cache/temp/asset_ops/1/journal.json";
    env.files.set(operationJournal, "unverified operation");
    await assert.rejects(new LocalDeletion().resume(), {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
    assert.equal(env.files.get("settings/quest_party.json"),"party");
    env.files.delete(operationJournal);
    assert.equal((await new LocalDeletion().resume()).complete,true);
    assert.deepEqual(env.removed,["cache/temp/a","settings/quest_party.json"]);
    assert.equal(env.files.get("settings/audio_volumes.json"),"unselected audio settings");
    for (const path of recoveryFiles) assert.equal(env.files.get(path),"preserved recovery data");
    assert.equal(env.files.get("game_info.json"),"distribution");assert.equal(env.files.get("settings/token.json"),"authentication");
    assert.equal((await editor.read()).value,null);
    assert.equal((await editor.save({},staleEdit.value.token)).code,"QUEST_PARTY_CONFLICT");
    const party = {formation_id:1,members:[{character_id:2,position_no:1,ability_ids:[0,0]}]};
    const firstWrite = await editor.beginEdit();
    env.beforeWrites.set("settings/quest_party.json", () => {
      env.files.set("settings/quest_party.json", "");
      catalog = "after-initial-write";
    });
    assert.equal((await editor.save(party, firstWrite.value.token)).code, "QUEST_PARTY_CONFLICT");
    assert.equal(env.files.has("settings/quest_party.json"), false);
    assert.equal((await editor.read()).value, null);
    env.beforeWrites.delete("settings/quest_party.json");
    const freshEdit = await editor.beginEdit();
    assert.equal(freshEdit.ok,true);
    const otherEditor = new QuestPartyStorage(text => ({ok:true,value:JSON.parse(text)}));
    const otherEdit = await otherEditor.beginEdit();
    assert.equal((await editor.save(party,freshEdit.value.token)).value.revision,1);
    assert.equal((await otherEditor.save({...party,formation_id:2},otherEdit.value.token)).code,"QUEST_PARTY_CONFLICT");
    assert.equal((await editor.read()).value.formation_id,1);
    const catalogEdit = await editor.beginEdit();
    catalog = "second";
    assert.equal((await editor.save({...party,formation_id:3},catalogEdit.value.token)).code,"QUEST_PARTY_CONFLICT");
    assert.equal((await editor.read()).value.formation_id,1);
    const writingEdit = await editor.beginEdit();
    env.beforeWrites.set("settings/quest_party.json", () => { catalog = "third"; });
    assert.equal((await editor.save({...party,formation_id:4},writingEdit.value.token)).code,"QUEST_PARTY_CONFLICT");
    assert.equal((await editor.read()).value.formation_id,1);
    const readingEdit = await editor.beginEdit();
    const path = "settings/quest_party.json";
    env.beforeWrites.delete(path);
    env.readbacks.set(path, () => {
      const contents = env.files.get(path);
      if (typeof contents === "string" && JSON.parse(contents).formation_id === 4) catalog = "fourth";
      return contents;
    });
    assert.equal((await editor.save({...party,formation_id:4},readingEdit.value.token)).code,"QUEST_PARTY_CONFLICT");
    env.readbacks.delete(path);
    assert.equal((await editor.read()).value.formation_id,1);
    assert.equal((await guardedWrite(epoch,()=>({ok:true}))).ok,false);
    const {syncResetParties} = await import("../../web/storage/deletion/local-deletion-files.js");
    const broken = "broken party";
    env.files.set(path, broken);
    const item = {path, size:Buffer.byteLength(broken), sha256:createHash("sha256").update(broken).digest("hex")};
    const replacement = {schema_version:6, revision:1, parties:[]};
    let started = false;
    env.beforeWrites.set(path, () => { env.files.set(path, "partial"); throw new Error("interrupted replacement"); });
    await assert.rejects(syncResetParties(item, replacement, started, async () => {
      assert.equal(env.files.has(path), false);
      started = true;
    }), /interrupted replacement/);
    assert.equal(started, true);
    env.beforeWrites.delete(path);
    await syncResetParties(item, replacement, started, () => assert.fail("replacement already started"));
    assert.deepEqual(JSON.parse(await new Blob([env.files.get(path)]).text()), replacement);
  }finally{env.restore();}
});

test("changed confirmation and competing Quest lease do not delete anything",async()=>{
  const env=browser();
  try{
    env.files.set("config.cnf","old");const deletion=new LocalDeletion();
    const plan=await deletion.preview({categories:["settings"],assetPaths:[]});
    env.files.set("config.cnf","new");await assert.rejects(deletion.execute(plan),/confirm.*again/);
    assert.equal(env.records.has("deletion-control"),false);assert.equal(env.files.get("config.cnf"),"new");
    const cache = {categories:["cache"],assetPaths:[]};
    env.files.set("cache/temp/fixture","data");
    const cachePlan = await deletion.preview(cache);
    const journal = "cache/temp/asset_ops/1/journal.json";
    env.files.set(journal,JSON.stringify({schema_version:2,operation_id:1,kind:"multi_path_import",
      phase:"restoring",entries:[{destination_path:"./assets/sample.png",new_sha256:"a".repeat(64),
        new_size_bytes:2,previous_existed:false,backup_path:null,previous_sha256:null}]}));
    await assert.rejects(deletion.preview(cache), /recovery_required/);
    await assert.rejects(deletion.execute(cachePlan), /recovery_required/);
    assert.equal(env.files.has(journal),true);
    assert.equal(env.files.has("cache/temp/fixture"),true);
    env.held.add("reorsg-quest-run");await assert.rejects(deletion.preview({categories:["settings"],assetPaths:[]}));
    assert.deepEqual(env.removed,[]);
  }finally{env.restore();}
});

test("bound operation ownership prevents stale economy and asset writes", async () => {
  const env = browser();
  try {
    const acquired = await localOperationSession("acquireIdle");
    await bindLocalOperationSession(acquired.session_generation);
    assert.equal((await verifyLocalOperationSession()).session_generation,1);
    await offlineTransaction(() => ({state:{revision:1}}),true);
    const job = await createImportJob("file", "fixture", "copy", "immediate");
    const record = env.records.get("local_operation_session");
    env.records.set("local_operation_session", {...record,phase:"draining",handoff_target_id:"b".repeat(32)});
    await assert.rejects(offlineTransaction(() => ({state:{revision:2}}),true),{supportCode:"LOCAL_OPERATION_SESSION_INVALID"});
    await assert.rejects(assetImportTransaction(() => assert.fail("stale writer started"),true),{supportCode:"LOCAL_OPERATION_SESSION_INVALID"});
    await assert.rejects(createImportJob("file", "stale fixture", "copy", "immediate"),{supportCode:"LOCAL_OPERATION_SESSION_INVALID"});
    await finishImportJob(job, "paused");
    await assert.rejects(allocateLocalId("operation_id"),{supportCode:"LOCAL_OPERATION_SESSION_INVALID"});
    assert.equal((await guardedWrite(0, () => assert.fail("stale OPFS writer started"))).ok,false);
    assert.equal(env.records.get("state").revision,1);
  } finally { env.restore(); }
});
