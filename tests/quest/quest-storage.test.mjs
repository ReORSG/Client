import core from "../support/wasm-core.mjs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import {QuestStartSettings, readQuestStartSettings} from "../../web/quest/admission/quest-start-settings.js";
import {QuestPartyStorage} from "../../web/quest/party/quest-party-storage.js";
import {acquireQuestLease, acquireQuestSelectionLease, discardUnavailableCheckpoint, questBlocksDataSwitch,
  readQuestContinueQuote, readQuestRecovery, resumeQuestCheckpoint} from "../../web/quest/storage/quest-storage.js";
import {updateQuestReward} from "../../web/quest/storage/quest-reward-storage.js";
import {GameAssets} from "../../web/game-data/catalog/game-assets.js";
import {QuestFieldVisuals} from "../../web/quest/battle/field/quest-field-visuals.js";
import {QuestBattleController} from "../../web/quest/battle/quest-battle-controller.js";
import {QuestClock} from "../../web/quest/battle/quest-clock.js";
import {readEnemyDisplaySettings, saveEnemyDisplaySelection} from "../../web/quest/display-settings/enemy-display-settings.js";
import {installDisplayModelSettings} from "../../web/quest/display-settings/display-model-settings-ui.js";
import {SceneAssets} from "../../web/scene/assets/scene-assets.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../../web/storage/offline-store.js";
import {readStoryViewingRecovery} from "../../web/quest/storage/story-viewing-storage.js";
import {backupPath, importDestinations, pendingRecoveryImports, persistRecoveryImport,
  recoverInterruptedImports} from "../../web/storage/recovery-import-journal.js";
import {browser} from "../support/storage-fixtures.mjs";

test("a Wave with failed clock initialization is never ticked", () => {
  const clock = new QuestClock();
  const wave = {
    set_clock_foreground() { throw new Error("Clock initialization failed"); },
    tick_clock() { assert.fail("An uninitialized clock must not advance"); },
  };
  assert.throws(() => clock.attach(wave), /Clock initialization failed/);
  assert.equal(clock.wave, null);
  clock.tick(1);
});

test("a Wave saved at the transition deadline cannot start its clock", async t => {
  const clock = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let now = 0;
  Object.defineProperty(globalThis, "performance", {configurable:true,value:{now:() => now}});
  t.after(() => Object.defineProperty(globalThis, "performance", clock));
  let waveIndex = 1;
  const timeouts = [];
  const battle = new QuestBattleController({
    questForeground:true,
    detachQuestClock(){},
    async advanceQuestWave(_wave, _storage, _retire, current) {
      assert.equal(current(),true);
      waveIndex = 2;
      now = 30_000;
      assert.equal(current(),false);
      return {ok:true};
    },
    activateQuestClock:() => assert.fail("An expired Wave cannot start"),
  }, {storage:{}, wave:{quest_id:() => 7, wave_index:() => waveIndex,
    evaluate_wave_end:() => '{"ok":true,"value":"next_wave"}'}},
  {readiness:() => ({}), clear:async () => {}, waitForForeground:async () => {},
    restart:() => assert.fail("An expired Wave cannot build its display")},
  {waveTimeout:detail => timeouts.push(detail)});
  const result = await battle.update();
  assert.equal(result.code,"QUEST_WAVE_TRANSITION_TIMEOUT");
  assert.deepEqual(result.timeoutDetail,
    {stage:"prepare_wave_display",quest_id:7,wave:1,elapsed_ms:30_000,timeout_ms:30_000});
  assert.equal(battle.savedWaveIndex,2);
  assert.equal(battle.acceptsInput,false);
  assert.deepEqual(timeouts,[result.timeoutDetail]);
});

test("an expired Wave request cannot enter foreground preparation", async t => {
  const clock = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let now = 0;
  Object.defineProperty(globalThis, "performance", {configurable:true, value:{now:() => now}});
  t.after(() => Object.defineProperty(globalThis, "performance", clock));
  let waits = 0;
  const battle = new QuestBattleController({
    questForeground:true,
    detachQuestClock(){},
    advanceQuestWave:() => assert.fail("Expired preparation must not write a checkpoint"),
  }, {storage:{}, wave:{
    quest_id() { now = 30_000; return 7; },
    evaluate_wave_end:() => '{"ok":true,"value":"next_wave"}',
  }}, {
    readiness:() => ({}), clear:async () => {},
    async waitForForeground() { waits++; },
  });
  const result = await battle.update();
  assert.equal(result.code,"QUEST_WAVE_TRANSITION_TIMEOUT");
  assert.equal(result.timeoutDetail.stage,"prepare_wave_checkpoint");
  assert.equal(waits,0);
  assert.equal(battle.acceptsInput,false);
});

test("a Wave timeout observed on page return holds its lease until the in-flight save settles", async t => {
  let now = 0;
  const page = new EventTarget();
  for (const [name, value] of Object.entries({performance:{now:() => now}, window:page})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable:true});
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  let startSave;
  let settleSave;
  let released = false;
  const saving = new Promise(resolve => { startSave = resolve; });
  const battle = new QuestBattleController({
    questForeground:true,
    detachQuestClock(){},
    advanceQuestWave() {
      return new Promise(resolve => { settleSave = resolve; startSave(); });
    },
    activateQuestClock:() => assert.fail("A disposed battle cannot start a Wave"),
  }, {storage:{release(){ released = true; }},
    wave:{free(){}, evaluate_wave_end:() => '{"ok":true,"value":"next_wave"}'}},
  {readiness:() => ({}), clear:async () => {}, waitForForeground:async () => {}});
  const update = battle.update();
  await saving;
  now = 29_999;
  page.dispatchEvent(new Event("pageshow"));
  assert.equal(battle.waveTimeoutDraining, false);
  now = 30_000;
  page.dispatchEvent(new Event("pageshow"));
  assert.equal(battle.waveTimeoutDraining, true);
  assert.equal(released, false);
  const disposal = battle.dispose();
  await Promise.resolve();
  assert.equal(released,false);
  settleSave({ok:true});
  await update;
  await disposal;
  assert.equal(released,true);
});

test("a Wave that reaches the deadline during clock activation leaves input locked", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "performance");
  let now = 0;
  Object.defineProperty(globalThis, "performance", {configurable:true, value:{now:() => now}});
  t.after(() => Object.defineProperty(globalThis, "performance", previous));
  let waveIndex = 1;
  let attached = false;
  const battle = new QuestBattleController({
    questForeground:true,
    detachQuestClock(){ attached = false; },
    async advanceQuestWave(){ waveIndex = 2; return {ok:true}; },
    activateQuestClock(){ attached = true; now = 30_000; return {ok:true}; },
  }, {storage:{}, wave:{wave_index:() => waveIndex,
    evaluate_wave_end:() => '{"ok":true,"value":"next_wave"}'}},
  {readiness:() => ({}), clear:async () => {}, waitForForeground:async () => {}, restart:async () => ({ok:true})});
  const result = await battle.update();
  assert.equal(result.code, "QUEST_WAVE_TRANSITION_TIMEOUT");
  assert.equal(attached, false);
  assert.equal(battle.acceptsInput, false);
  assert.equal(battle.savedWaveIndex, 2);
});

test("Quest sortie holds run, economy and party locks in order and keeps run ownership after selection", async t => {
  const env = browser();
  t.after(() => env.restore());
  const acquired = await acquireQuestSelectionLease();
  assert.equal(acquired.ok, true);
  assert.deepEqual([...env.held], ["reorsg-quest-run", "offline-economy-write", "reorsg-quest-party"]);
  try {
    assert.equal((await acquireQuestLease()).code, "STORAGE_BUSY");
    await acquired.value.finishSelection();
    assert.deepEqual([...env.held], ["reorsg-quest-run", "offline-economy-write"]);
  } finally {
    await acquired.value.release();
  }
  assert.equal(env.held.size, 0);
  await withLocks(["reorsg-quest-party"], async () => {
    assert.equal((await acquireQuestSelectionLease()).code, "STORAGE_BUSY");
    assert.deepEqual([...env.held], ["reorsg-quest-party"]);
  });
});

test("Quest visuals resolve ally and enemy models separately and share one verified fallback", async t => {
  const env = browser();
  t.after(() => env.restore());
  const calls = [];
  const scene = {};
  const image = {close:() => calls.push("close")};
  const animation = {images:[], evaluate:() => ({nodes:[{matrix:[1,0,0,1,0,0]}]}),
    dispose:() => calls.push("dispose animation")};
  const attack = {images:[], evaluate:seconds => ({nodes:[{}],loopCompleted:seconds >= 1}),
    dispose:() => calls.push("dispose attack")};
  let activeRequest = 2;
  let resolveStale;
  let staleStarted;
  const loadingStale = new Promise(resolve => { staleStarted = resolve; });
  const assets = {
    characterMovementModel: (_saved,id,orientation) => {
      calls.push(["ally",id,orientation]);
      return {ok:true,value:{structureRef:17,armatureName:"ally"}};
    },
    invalidateDisplayModel: (id, model) => calls.push(["invalidate",id,model.armatureName]),
    enemyMovementModel: (_saved,quest,id,orientation) => {
      calls.push(["enemy",quest,id,orientation]);
      return {ok:true,value:null};
    },
    readCharacterFallbackImage: async () => {
      calls.push("fallback");
      return {ok:true,value:image};
    },
  };
  const view = {
    current:scene,
    assets:{animation:async model => {
      if (model.key === "wait") return animation;
      if (model.key === "attack") return attack;
      if (model.key === "damage") throw Object.assign(new Error("Model changed"), {name:"StaleDisplayModelError"});
      assert.equal(model.key,"attack_in");
      return new Promise(resolve => { resolveStale = resolve; staleStarted(); });
    }},
    renderer:{release: asset => assert.equal(asset,image)},
    setQuestField: (_scene,_layer,nodes) => { assert.deepEqual(nodes,[]); return {ok:true}; },
  };
  const presentation = {
    ensureWave: wave => { assert.equal(typeof wave.presentation_roster,"function"); return {ok:true}; },
    characterVisual: () => ({ok:true,value:{visible:true,name:"wait"}}),
    movementCurrent: ({request}) => request === activeRequest,
    observeDrawnMovement: (movement,event) => {
      const active = movement.request === activeRequest;
      if (event === undefined || !active) return {ok:true,value:null};
      calls.push([movement.name,event]);
      return {ok:true,value:{next:null}};
    },
    markMissingMovement: () => ({ok:true}),
    prepareInitialField: () => ({ok:true}),
    preparedFieldNodes: nodes => nodes(1),
    renderPreparedField: (_view,_scene,_layout,nodes) => {
      assert.equal(nodes(1).length,1);
      assert.equal(nodes(2)[0].image,image);
      assert.equal(nodes(3)[0].image,image);
      return {ok:true};
    },
  };
  const visuals = new QuestFieldVisuals(view,scene,presentation,assets,{layer:1},asset => ({image:asset}),"right");
  const roster = [{instance_id:1,id:9,ally:true},{instance_id:2,id:9,ally:false},{instance_id:3,id:10,ally:false}];
  assert.equal((await visuals.prepare(4,{presentation_roster:() => JSON.stringify(roster)},() => true)).ok,true);
  assert.equal(visuals.render(0).ok,true);
  const stale = visuals.playMovement({id:1,request:2,name:"attack_in"});
  await loadingStale;
  activeRequest = 3;
  assert.equal((await visuals.playMovement({id:1,request:3,name:"attack"})).value,true);
  resolveStale({dispose:() => calls.push("dispose stale")});
  assert.deepEqual(await stale,{ok:true,value:false});
  visuals.render(3);
  visuals.render(4);
  visuals.render(6);
  assert.equal((await visuals.playMovement({id:1,request:3,name:"damage"})).value,true);
  assert.equal(visuals.initialNodes()[0].image,image);
  visuals.destroy();
  assert.deepEqual(calls,[["ally",9,"right"],["enemy",4,9,"left"],"fallback",
    ["enemy",4,10,"left"],"dispose stale","dispose animation",["attack",2],
    ["invalidate",17,"ally"],"dispose attack","close"]);
});

test("Quest admission rejects changed bytes even without a legacy verification record", async t => {
  const env = browser();
  t.after(() => env.restore());
  const path = "./assets/images/actor.png";
  const assets = new SceneAssets();
  assets.canonicalAssetPath = async requested => requested;
  await assert.rejects(assets.file(path), {supportCode:"ASSET_LOCAL_MISSING", assetPath:path});
  env.files.set(path.slice(2), "original bytes");
  const {signal} = new AbortController();
  const tracked = assets.trackAdmissionAssets(signal);
  await assets.file(path, {signal});
  assert.equal((await tracked.verify()).ok, true);
  assert.deepEqual(await tracked.commitWithin(() => {
    assert.equal(env.held.has("asset-storage-io"), true);
    return {ok:true,value:"committed"};
  }), {ok:true,value:"committed"});
  env.files.set(path.slice(2), "modified bytes");
  assert.equal((await tracked.commitWithin(() => assert.fail("Changed assets must not commit"))).code,
    "QUEST_ADMISSION_ASSETS_CHANGED");
  assert.equal(tracked.active(), false);
  tracked.close();

  const next = assets.trackAdmissionAssets(signal);
  await assets.file(path, {signal});
  assets.invalidateDictionaries();
  assert.equal(next.active(), false);
  next.close();
});

test("Quest preferences can be saved independently of a running Scene", async t => {
  const env = browser();
  t.after(() => env.restore());
  const submit = {};
  const status = {};
  const fields = {auto_mode:{},speed_multiplier:{}};
  const form = {querySelector:() => submit,elements:fields};
  const settings = new QuestStartSettings({querySelector:selector => selector === "form" ? form : status});
  await settings.load();
  assert.equal(fields.auto_mode.value,"manual");
  fields.auto_mode.value = "auto";
  fields.speed_multiplier.value = "2";
  const saving = settings.save();
  assert.equal(settings.busy,true);
  await saving;
  assert.equal(settings.busy,false);
  assert.deepEqual(await readQuestStartSettings(),{schema_version:1,auto_mode:"auto",speed_multiplier:2});
});

test("Quest checkpoint save waits for asynchronous input and readback checks", async t => {
  const env = browser();
  t.after(() => env.restore());
  env.records.set("state", {initialized:true,story_read_flags:{},quest_clear_flags:{}, balances:{1:1}, applied_runs:[], results:{},
    kuu_access:null, quest_entry_pending:null,
    episode_pt_by_character_id:{}, offline_balance_revision:0, next_run_id:3});
  const savedState = env.records.get("state");
  assert.deepEqual((await readQuestContinueQuote(null, 1)).value, {balance:1,cost:1,affordable:true});
  env.records.set("state", {...savedState, balances:{1:0}});
  assert.deepEqual((await readQuestContinueQuote(null, 1)).value, {balance:0,cost:1,affordable:false});
  assert.equal((await readQuestContinueQuote(null, "invalid")).ok,false);
  env.records.set("state", savedState);
  const path = ".cache/quest.json";
  const hash = "a".repeat(64);
  const actor = {state:{hp:"3f800000", remaining_wait_seconds:"00000000",
    remaining_wait_max_seconds:"00000000", speed_base:3, speed_current:3,
    order_score:"00000000", act_time_enabled:true, individual_turn_count:0}};
  const text = JSON.stringify({schema_version:5, quest_run_id:1, quest_id:1, resume_wave_index:1,
    quest_initial_seed:"1", prng_state:"2", formation_fingerprint_sha256:hash,
    wave_definition_fingerprint_sha256:hash, quest_definition_fingerprint_sha256:hash,
    calculation_master_fingerprints:{character:hash, skill:hash, ability:hash,
      offline_item:hash},
    display_metadata_fingerprints:{character_quest_display:"", skill_quest_display:""},
    action_queue:[], skill_queue:[], reserved_actions:[], ally_hit_combo:0,
    opening_abilities_applied:true, quest_auto_mode:"manual", quest_speed_multiplier:1,
    enemy_registration_remaining_seconds:"3fc00000", play_time_enabled:true,
    panel_slots:Array.from({length:5}, (_, index) => ({index,effect:""})),
    current_turn:0, last_ally_attacker_character_id:0, ally_states:[actor], enemy_states:[actor],
    party_snapshot:{formation_id:1,members:[{character_id:1001,position_no:1,ability_ids:[0,0],follower_character_ids:[0,0]}]}, party_revision:1,
    wave_plans:[{wave_index:1},{wave_index:2}], drop_slot_count:1,
    drop_results:[{wave_index:1,enemy_position:1,item_id:2,count:1}],
    drop_evaluated_enemies:[{wave_index:1,enemy_position:1}]});
  const storySave = env.records.get("state");
  env.records.set("state", {...storySave, quest_party_edit_pending:{}});
  const noTarget = () => assert.fail("A pending party save must block story recovery");
  const home = {ok:true,value:{kind:"home"}};
  assert.equal((await readStoryViewingRecovery(home, 0, noTarget)).code, "QUEST_PARTY_EDIT_RECOVERY_REQUIRED");
  env.records.set("state", storySave);
  assert.deepEqual(await readStoryViewingRecovery(home, 0, noTarget), {ok:true,value:{kind:"none"}});
  const lease = await acquireQuestLease();
  assert.equal(lease.ok, true, JSON.stringify(lease));
  const storage = lease.value;
  t.after(() => storage.release());
  const assets = new GameAssets(core, null, 1);
  const readStartInputs = () => assert.fail("Quest start inputs require the run lease and verified data");
  assert.match((await assets.startQuestWave(1, readStartInputs)).error, /別のタブ/);
  const state = env.records.get("state");
  const full = {...state, episode_pt_by_character_id:{1:Number.MAX_SAFE_INTEGER}};
  env.records.set("state", full);
  const cappedCapacity = await storage.checkRewardCapacity({item_amounts:{},episode_pt_by_character_id:{1:3}});
  assert.equal(cappedCapacity.ok,true,JSON.stringify(cappedCapacity));
  assert.deepEqual(env.records.get("state"),full);
  env.records.set("state", state);
  const previous = text;
  const next = JSON.stringify({...JSON.parse(text), resume_wave_index:2});
  env.files.set(path, previous);
  for (const change of [{quest_initial_seed:"3"}, {party_revision:2}, {wave_plans:[]},
      {drop_results:[], drop_slot_count:0}, {drop_evaluated_enemies:[]}]) {
    const altered = JSON.stringify({...JSON.parse(next), ...change});
    assert.equal((await storage.saveCheckpoint(altered, async () => ({ok:true}))).ok, false);
    assert.equal(env.files.get(path), previous);
  }
  let confirmed = 0;
  const wave = {
    encode_checkpoint(digest) { assert.equal(digest, hash); return next; },
    confirm_checkpoint(digest, committed) {
      assert.equal(digest, hash);
      assert.equal(committed, next);
      assert.equal(env.files.get(path), next);
      confirmed++;
    },
  };
  let validations = 0;
  const rejected = await storage.savePreparedWave(wave, hash, async () => {
    await Promise.resolve();
    const ok = ++validations !== 2;
    return {ok};
  });
  assert.equal(rejected.ok, false);
  assert.equal(confirmed, 0);
  assert.equal(env.files.get(path), previous);
  const pendingPath = ".cache/quest.pending.json";
  env.readbacks.set(pendingPath, "\uFEFF" + next);
  validations = 0;
  const changedBytes = await storage.savePreparedWave(wave, hash, async () => {
    validations++;
    return {ok:true};
  });
  assert.equal(changedBytes.ok, false);
  assert.equal(validations, 1);
  assert.equal(confirmed, 0);
  assert.equal(env.files.get(path), previous);
  env.readbacks.delete(pendingPath);
  env.readbacks.set(path, () => env.files.get(path) === next ? "truncated" : env.files.get(path));
  const invalidCommit = await storage.savePreparedWave(wave, hash, async () => ({ok:true}));
  assert.equal(invalidCommit.ok,false);
  assert.equal(confirmed,0);
  assert.equal(await new Blob([env.files.get(path)]).text(),previous);
  assert.equal(env.files.has(".cache/quest.previous.json"),false);
  env.files.set(path,previous);
  env.readbacks.set(path, () => {
    if (env.files.get(path) !== next) return env.files.get(path);
    env.failures.add(path);
    return "truncated";
  });
  const restoreFailure = await storage.savePreparedWave(wave, hash, async () => ({ok:true}));
  assert.equal(restoreFailure.code,"QUEST_CHECKPOINT_RECOVERY_REQUIRED");
  assert.equal(restoreFailure.backupPath,"./.cache/quest.previous.json");
  assert.equal(restoreFailure.path,"./.cache/quest.json");
  assert.equal(restoreFailure.logContext.stage,"restore_checkpoint");
  assert.match(restoreFailure.exception.message, /synthetic write failure/);
  assert.deepEqual(Buffer.from(env.files.get(".cache/quest.previous.json")),Buffer.from(previous));
  assert.equal(confirmed,0);
  env.failures.delete(path);
  env.readbacks.delete(path);
  env.files.set(path,"unknown checkpoint bytes");
  const unidentified = await storage.recoveryState();
  assert.equal(unidentified.kind,"corrupt");
  assert.equal(env.files.get(path),"unknown checkpoint bytes");
  assert.equal(env.files.has(".cache/quest.write.json"),true);
  const unavailableJournal = new DOMException("Journal became unavailable after opening", "NotFoundError");
  env.readbacks.set(".cache/quest.write.json", () => { throw unavailableJournal; });
  const journalRecovery = await storage.recoveryState();
  assert.equal(journalRecovery.code,"QUEST_CHECKPOINT_RECOVERY_REQUIRED");
  assert.equal(journalRecovery.path,"./.cache/quest.write.json");
  assert.equal(journalRecovery.exception,unavailableJournal);
  assert.equal(env.files.has(".cache/quest.write.json"),true);
  env.readbacks.delete(".cache/quest.write.json");
  env.files.delete(path);
  assert.equal(await questBlocksDataSwitch(),true);
  const interrupted = await storage.recoveryState();
  assert.equal(interrupted.value.kind,"resume_confirmation");
  assert.equal(interrupted.value.wave_index,1);
  assert.equal(interrupted.value.checkpoint,previous);
  assert.equal(env.files.has(".cache/quest.write.json"),false);
  assert.equal(env.files.has(".cache/quest.previous.json"),false);
  const unreadable = new DOMException("File became unavailable after opening", "NotFoundError");
  env.readbacks.set(path, () => { throw unreadable; });
  const unavailable = await storage.recoveryState();
  assert.equal(unavailable.code,"QUEST_CHECKPOINT_RECOVERY_REQUIRED");
  assert.equal(unavailable.logContext.stage,"read_checkpoint");
  assert.equal(unavailable.exception,unreadable);
  env.readbacks.delete(path);
  env.failures.add(path);
  const uncertainWrite = await storage.savePreparedWave(wave, hash, async () => ({ok:true}));
  assert.equal(uncertainWrite.code,"QUEST_CHECKPOINT_RECOVERY_REQUIRED");
  assert.equal(confirmed,0);
  env.failures.delete(path);
  assert.equal((await storage.recoveryState()).value.checkpoint,previous);
  let currentStart = true;
  env.beforeWrites.set(".cache/quest.write.json", () => { currentStart = false; });
  const cancelledBeforeWrite = await storage.savePreparedWave(wave, hash, async () => ({ok:true}), () => currentStart);
  assert.equal(cancelledBeforeWrite.ok,false);
  assert.equal(env.files.has(".cache/quest.write.json"),false);
  assert.equal((await storage.recoveryState()).value.checkpoint,previous);
  assert.equal(confirmed,0);
  env.beforeWrites.delete(".cache/quest.write.json");
  currentStart = true;
  env.beforeWrites.set(path, () => { currentStart = false; });
  const cancelledBeforeClose = await storage.savePreparedWave(wave, hash, async () => ({ok:true}), () => currentStart);
  env.beforeWrites.delete(path);
  assert.equal(cancelledBeforeClose.ok,false);
  assert.equal(await new Blob([env.files.get(path)]).text(),previous);
  assert.equal(env.files.has(".cache/quest.write.json"),false);
  assert.equal(confirmed,0);
  validations = 0;
  currentStart = true;
  env.readbacks.set(path, () => {
    const committed = env.files.get(path);
    if (committed === next) currentStart = false;
    return committed;
  });
  const saved = await storage.savePreparedWave(wave, hash, async read => {
    await Promise.resolve();
    validations++;
    assert.equal(read, next);
    return {ok:true};
  }, () => currentStart);
  env.readbacks.delete(path);
  assert.equal(currentStart,false);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(validations, 2);
  assert.equal(confirmed, 1);
  assert.equal(env.files.get(path), next);
  assert.equal((await storage.saveCheckpoint(previous, async () => ({ok:true}))).ok, false);
  const anotherRun = JSON.stringify({...JSON.parse(previous), quest_run_id:2});
  assert.equal((await storage.saveCheckpoint(anotherRun, async () => ({ok:true}))).ok, false);
  assert.equal(env.files.get(path), next);
  const identity = {quest_id:1, quest_run_id:1, wave_index:2};
  const capacity = {item_amounts:{}, episode_pt_by_character_id:{"1":100}};
  const validate = async () => ({ok:true});
  assert.equal((await storage.finalizeDefeat(identity, () => ({ok:true}))).ok,true);
  assert.equal((await storage.retryCheckpoint(identity, capacity,
    () => assert.fail("Expired retry must not validate the old checkpoint"), () => false)).ok,false);
  let currentRetry = true;
  assert.equal((await storage.retryCheckpoint(identity, capacity, async () => {
    currentRetry = false;
    return {ok:true};
  }, () => currentRetry)).ok,false);
  assert.equal(env.files.has(".cache/quest.write.json"),false);
  assert.equal(env.files.get(path),next);
  assert.equal(env.records.get("state").balances[1],1);
  env.failures.add(path);
  const paidContinue = await storage.retryCheckpoint(identity, capacity, validate);
  assert.equal(paidContinue.ok, false);
  assert.equal(paidContinue.paidContinuePending, true);
  assert.equal(env.files.get(path), next);
  assert.equal(env.records.get("state").balances[1],0);
  assert.ok(env.records.get("state").quest_entry_pending);
  const digest = createHash("sha256").update(next).digest("hex");
  const pending = await storage.recoveryState({continueFromDigest:digest});
  assert.equal(pending.value.kind, "paid_continue");
  assert.equal(pending.checkpointDigest, digest);
  env.failures.delete(path);
  assert.equal((await storage.retryCheckpoint(identity,
    () => assert.fail("A paid continue must not calculate a new charge"), validate)).ok, true);
  assert.equal((await storage.recoveryState()).value.kind, "resume_confirmation");
  const retried = await storage.readCheckpoint();
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.deepEqual(JSON.parse(retried.value), {...JSON.parse(next), quest_run_id:3});
  assert.equal(env.records.get("state").quest_entry_pending,null);
  assert.equal(env.records.get("state").balances[1],0);
  assert.equal((await storage.deleteCheckpoint(1, true, identity)).ok, false);
  const retriedIdentity = {...identity, quest_run_id:3};
  assert.equal((await storage.deleteCheckpoint(3, true, {...retriedIdentity, wave_index:1})).ok, false);
  assert.equal(env.files.get(path), retried.value);
  assert.equal((await storage.deleteCheckpoint(3, false, retriedIdentity)).ok, false);
  await storage.release();
  assert.match((await assets.startQuestWave(1, readStartInputs)).error, /検証済み/);
  assert.equal(env.held.size, 0);
  const awaitingResume = await readQuestRecovery();
  assert.equal(awaitingResume.value.kind, "resume_confirmation");
  const staleDigest = createHash("sha256").update(next).digest("hex");
  assert.equal((await resumeQuestCheckpoint(staleDigest, () => assert.fail("Obsolete Wave must not restore"))).ok, false);
  const {checkpointDigest} = awaitingResume;
  let checks = 0;
  const cancelled = await resumeQuestCheckpoint(checkpointDigest,
    () => assert.fail("Expired Wave must not restore"), () => ++checks < 3);
  assert.equal(cancelled.ok, false);
  assert.equal(env.held.size, 0);
  const lockRequest = navigator.locks.request;
  navigator.locks.request = async function(name, ...args) {
    const result = await lockRequest.call(this, name, ...args);
    if (name === "reorsg-quest-run") throw new Error("synthetic release failure");
    return result;
  };
  try {
    const unconfirmed = await resumeQuestCheckpoint(checkpointDigest, () => ({ok:false, error:"Unavailable"}));
    assert.equal(unconfirmed.error, "Unavailable");
    assert.match(unconfirmed.questCleanupError, /synthetic release failure/);
  } finally {
    navigator.locks.request = lockRequest;
  }
  assert.equal((await resumeQuestCheckpoint(checkpointDigest, () => ({ok:false, error:"Unavailable"}))).ok, false);
  const resumed = await resumeQuestCheckpoint(checkpointDigest, checkpoint => ({ok:true, value:JSON.parse(checkpoint)}));
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  try {
    assert.deepEqual(resumed.value.wave, JSON.parse(retried.value));
    assert.equal((await acquireQuestLease()).code, "STORAGE_BUSY");
    assert.equal((await resumed.value.storage.deleteCheckpoint(retriedIdentity.quest_run_id, true, retriedIdentity)).ok, true);
  } finally {
    await resumed.value.storage.release();
  }
  assert.equal(env.files.has(path), false);
});

test("Quest recovery preserves unacknowledged results and clears only the received Run checkpoint", async () => {
  const env = browser();
  const path = ".cache/quest.json";
  const result = {quest_run_id:1,quest_id:9,result_finalized:true,reward_applied:false,
    reward_receipt_acknowledged:false,fixed_rewards:[],drops:[],gold_reward:{item_id:2,count:30}};
  const state = {initialized:true,story_read_flags:{},quest_clear_flags:{},balances:{2:Number.MAX_SAFE_INTEGER - 20},applied_runs:[],offline_balance_revision:0,
    next_run_id:3,results:{1:result}};
  try {
    const concurrentRecovery = await Promise.all([readQuestRecovery(), readQuestRecovery()]);
    for (const recovery of concurrentRecovery) assert.deepEqual(recovery.value,{kind:"home"});
    env.files.set(path,'{"quest_run_id":1,"quest_id":9,"schema_version":5}');
    assert.equal((await readQuestRecovery()).ok,false);
    assert.equal(env.files.has(path),true);
    assert.equal(env.held.size,0);
    env.records.set("state",state);
    assert.deepEqual((await readQuestRecovery()).value,{kind:"reward",result});
    assert.equal(env.files.has(path),true);
    assert.equal((await updateQuestReward(2,false)).ok,false);
    const capped = {...state, offline_balance_revision:Number.MAX_SAFE_INTEGER};
    env.records.set("state",capped);
    assert.equal((await updateQuestReward(1,false)).kind,"read_only_recovery");
    assert.deepEqual(env.records.get("state"),capped);
    assert.equal(env.files.has(path),true);
    env.records.set("state",state);
    const blocked = await updateQuestReward(1,false);
    assert.equal(blocked.kind,"capacity");
    assert.deepEqual(blocked.plan.items,[{item_id:2,before:Number.MAX_SAFE_INTEGER - 20,reduction:10}]);
    assert.deepEqual(env.records.get("state"),state);
    const changed = {...state, offline_balance_revision:state.offline_balance_revision + 1};
    env.records.set("state",changed);
    assert.equal((await updateQuestReward(1,false,blocked.plan)).code,"QUEST_REWARD_PLAN_CHANGED");
    assert.deepEqual(env.records.get("state"),changed);
    assert.equal(env.files.has(path),true);
    env.records.set("state",capped);
    assert.equal((await updateQuestReward(1,false,blocked.plan)).kind,"read_only_recovery");
    assert.deepEqual(env.records.get("state"),capped);
    env.records.set("state",state);
    let viewChecks = 0;
    const staleReceipt = await updateQuestReward(1,false,blocked.plan, () => ++viewChecks < 3);
    assert.equal(staleReceipt.code,"QUEST_REWARD_ACTION_EXPIRED");
    assert.deepEqual(env.records.get("state"),state);
    assert.equal(env.files.has(path),true);
    assert.equal((await updateQuestReward(1,false,blocked.plan)).value.reward_applied,true);
    assert.equal(env.files.has(path),false);
    env.files.set(path,'{"quest_run_id":1,"schema_version":5}');
    assert.ok((await readQuestRecovery()).value.result.checkpointCleanupError);
    assert.equal(env.files.has(path),true);
    env.files.set(path,'{"quest_run_id":1,"quest_id":9,"schema_version":5}');
    const appliedState = env.records.get("state");
    env.records.set("state", {...appliedState, applied_runs:[]});
    const inconsistent = await readQuestRecovery();
    assert.equal(inconsistent.kind,"reward_recovery_required");
    assert.equal(inconsistent.code,"QUEST_REWARD_RECOVERY_REQUIRED");
    assert.equal(env.files.has(path),true);
    env.records.set("state",appliedState);
    assert.equal((await readQuestRecovery()).value.result.reward_applied,true);
    assert.equal((await updateQuestReward(1,false)).value.reward_applied,true);
    assert.equal(env.records.get("state").balances[2],Number.MAX_SAFE_INTEGER);
    assert.equal((await updateQuestReward(1,true)).value.reward_receipt_acknowledged,true);
    const acknowledged = structuredClone(env.records.get("state"));
    const displayReceipt = {...acknowledged.results["1"], episode_level_ups:[]};
    assert.deepEqual((await updateQuestReward(1,false)).value, displayReceipt);
    assert.deepEqual((await updateQuestReward(1,true)).value, displayReceipt);
    assert.deepEqual(env.records.get("state"), acknowledged);
    env.records.set("state", {...acknowledged, applied_runs:[]});
    assert.equal((await updateQuestReward(1,false)).ok,false);
    env.records.set("state", acknowledged);
    const invalidUtf8 = Buffer.from('{"quest_run_id":1,"quest_id":9,"schema_version":5,"note":"\u00ff"}', "latin1");
    env.files.set(path,invalidUtf8);
    const invalidEncoding = await readQuestRecovery();
    assert.equal(invalidEncoding.kind,"corrupt");
    assert.match(invalidEncoding.error,/UTF-8/);
    assert.equal(invalidEncoding.checkpointDigest,createHash("sha256").update(invalidUtf8).digest("hex"));
    assert.equal(env.files.get(path),invalidUtf8);
    assert.equal((await discardUnavailableCheckpoint(invalidEncoding.checkpointDigest)).ok,true);
    env.files.set(path,'{"quest_run_id":2,"schema_version":5}');
    const corrupt = await readQuestRecovery();
    assert.equal(corrupt.kind,"corrupt");
    assert.equal(env.files.has(path),true);
    env.files.set(path,'{"quest_run_id":2,"schema_version":3}');
    assert.equal((await discardUnavailableCheckpoint(corrupt.checkpointDigest)).ok,false);
    assert.equal(env.files.has(path),true);
    const replacement = await readQuestRecovery();
    env.records.get("state").results["2"] = {...result, quest_run_id:2};
    assert.equal((await discardUnavailableCheckpoint(replacement.checkpointDigest)).ok,false);
    assert.equal(env.files.has(path),true);
    delete env.records.get("state").results["2"];
    assert.equal((await discardUnavailableCheckpoint(replacement.checkpointDigest)).ok,true);
    assert.equal(env.files.has(path),false);
    env.files.set(path,'{"quest_run_id":1,"quest_id":9,"schema_version":5}');
    env.failures.add(path);
    const cleanup = await readQuestRecovery();
    assert.equal(cleanup.kind,"checkpoint_cleanup_pending");
    assert.equal(cleanup.code,"QUEST_REWARD_CHECKPOINT_CLEANUP_FAILED");
    assert.equal(env.records.get("state").balances[2],Number.MAX_SAFE_INTEGER);
    assert.equal(env.files.has(path),true);
    env.failures.delete(path);
    assert.deepEqual((await readQuestRecovery()).value,{kind:"home"});
    assert.equal(env.files.has(path),false);
    const lease = (await acquireQuestLease()).value;
    const rewards = {fixed_rewards:[],drops:[],episode_pt_by_character_id:{},gold_reward:null,
      gold_breakdown:{enemy:0,fixed:0,drop:0}};
    const finalize = checkpoint => lease.finalize(2, 1, rewards, checkpoint);
    try {
      const before = structuredClone(env.records.get("state"));
      assert.equal((await finalize(() => assert.fail("Missing snapshot reached validation"))).ok, false);
      env.files.set(path, '{"quest_run_id":2,"resume_wave_index":1}');
      assert.equal((await finalize(() => ({ok:false, error:"Old Wave"}))).ok, false);
      assert.deepEqual(env.records.get("state"), before);
      const journal = ".cache/quest.write.json";
      env.files.set(journal, "invalid journal");
      const blocked = await finalize(() => assert.fail("Unrecovered checkpoint reached validation"));
      assert.equal(blocked.code, "QUEST_CHECKPOINT_RECOVERY_REQUIRED");
      assert.deepEqual(env.records.get("state"), before);
      assert.equal(env.files.get(journal), "invalid journal");
      env.files.delete(journal);
      const finalized = await finalize(async text => ({ok:JSON.parse(text).quest_run_id === 2}));
      assert.equal(finalized.ok, true);
      assert.deepEqual(finalized.value.gold_breakdown,rewards.gold_breakdown);
      env.files.delete(path);
      assert.deepEqual(await finalize(() => assert.fail("Finalized result should be replayed")), finalized);
      assert.equal(env.records.get("state").balances[2], Number.MAX_SAFE_INTEGER);
    } finally {
      await lease.release();
    }
  } finally { env.restore(); }
});

test("enemy display selection saves preserve the previous settings on a failed staged write", async () => {
  const env = browser();
  const path = "settings/enemy_display_selections.json";
  const entry = {quest_id:10,enemy_id:9,orientation:"left",structure_ref:123,armature_name:"EnemyA",
    structure_sha256:"a".repeat(64)};
  const initial = {schema_version:1,selections:[entry]};
  const replacement = {...entry,armature_name:"EnemyB"};
  const gameAssets = {updateEnemyDisplay(raw,selection) {
    assert.deepEqual(JSON.parse(raw),initial);
    return {ok:true,value:{schema_version:1,selections:[selection]}};
  }};
  try {
    env.files.set(path,JSON.stringify(initial));
    env.failures.add("settings/enemy_display_selections.pending.json");
    assert.equal((await saveEnemyDisplaySelection(gameAssets,replacement,0)).ok,false);
    assert.deepEqual(await readEnemyDisplaySettings(),initial);
    env.failures.clear();
    assert.equal((await saveEnemyDisplaySelection(gameAssets,replacement,0)).ok,true);
    assert.deepEqual((await readEnemyDisplaySettings()).selections,[replacement]);
  } finally { env.restore(); }
});

test("Display model settings list available Armatures and allow removal of stale selections", async t => {
  const env = browser();
  t.after(() => env.restore());
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => previous ? Object.defineProperty(globalThis, "document", previous) : delete globalThis.document);
  Object.defineProperty(globalThis, "document", {configurable:true,value:{createElement:() => ({})}});
  const controls = new Map();
  const panel = {open:true, querySelector(selector) {
    const control = {value:"", replaceChildren(...options) {
      this.options = options;
      this.value = options[0]?.value ?? "";
    }};
    controls.set(selector, control);
    return control;
  }};
  const source = {
    characterChoices:async () => [{character_id:1001,label:"Actor"}],
    enemyDisplayChoices:() => [[1,2]],
    activeDisplayModels:() => ({3:{structure_sha256:"a".repeat(64),armatures:["actor"]}}),
  };
  const assets = new SceneAssets();
  assets.paths = async () => assert.fail("Model selection must not enumerate source files");
  env.files.set("settings/character_display_selections.json",JSON.stringify({schema_version:2,selections:[{
    character_id:1002,orientation:"left",structure_ref:3,armature_name:"actor",structure_sha256:"a".repeat(64),
  }]}));
  const settings = installDisplayModelSettings(panel, {gameAssets:() => source, assets,current:() => true});
  t.after(() => settings.dispose());
  const opening = panel.ontoggle();
  assert.equal(settings.busy,true);
  await opening;
  assert.equal(settings.busy,false);
  assert.equal(controls.has("[data-model-load]"),false);
  assert.equal(controls.has("[data-model-file]"),false);
  assert.equal(controls.get("[data-model-save]").disabled,true);
  const target = controls.get("[data-model-target]");
  target.value = "[1001]";
  target.onchange();
  assert.equal(controls.get("[data-model-save]").disabled,true);
  const armature = controls.get("[data-model-armature]");
  assert.deepEqual(armature.options.map(option => option.value),["",'["3","actor"]']);
  armature.value = '["3","actor"]';
  armature.onchange();
  assert.equal(controls.get("[data-model-save]").disabled,false);
  target.value = "[1002]";
  controls.get("[data-model-orientation]").value = "left";
  target.onchange();
  assert.equal(controls.get("[data-model-save]").disabled,true);
  assert.equal(controls.get("[data-model-remove]").disabled,false);
});

test("unsupported Quest party re-edit checks the confirmed file before saving revision one", async t => {
  const env = browser();
  t.after(() => env.restore());
  const path = "settings/quest_party.json";
  const original = '{"schema_version":2,"revision":8}';
  env.files.set(path, original);
  const editor = new QuestPartyStorage(text => {
    const value = JSON.parse(text);
    return value.schema_version === 3 ? {ok:true,value} :
      {ok:false,code:"QUEST_PARTY_SCHEMA_UNSUPPORTED"};
  });
  const edited = {formation_id:1,members:[{character_id:2,position_no:1,ability_ids:[0,0]}]};
  const first = await editor.beginUnsupportedPartyEdit();
  assert.equal(first.ok,true);
  const changed = original.replace("8","9");
  env.files.set(path, changed);
  assert.equal((await editor.saveUnsupportedPartyEdit(edited, first.value)).ok,false);
  assert.equal(env.files.get(path),changed);
  const second = await editor.beginUnsupportedPartyEdit();
  env.failures.add(path);
  assert.equal((await editor.saveUnsupportedPartyEdit(edited, second.value)).ok,false);
  assert.equal(env.files.get(path),changed);
  env.failures.delete(path);
  const saved = await editor.saveUnsupportedPartyEdit(edited, second.value);
  assert.equal(saved.ok,true);
  assert.deepEqual(saved.value,{...edited,schema_version:3,revision:1});
  assert.equal((await editor.saveUnsupportedPartyEdit(edited, second.value)).ok,false);
  const next = await editor.save(edited, second.value);
  assert.deepEqual(next.value,{...edited,schema_version:3,revision:2});
  const changedParty = {...edited,formation_id:2};
  const unavailableReadback = new Blob();
  unavailableReadback.text = async () => { throw new Error("synthetic OPFS readback failure"); };
  env.beforeWrites.set(path, () => env.readbacks.set(path, unavailableReadback));
  assert.equal((await editor.save(changedParty, second.value)).kind,"recovery_required");
  assert.equal(JSON.parse(await new Blob([env.files.get(path)]).text()).revision,2);
  env.beforeWrites.delete(path);
  env.readbacks.delete(path);
  assert.match((await editor.save(edited, second.value)).error,/読み直して/);
  const reopened = await editor.beginEdit();
  assert.deepEqual(reopened.value.party,{...edited,schema_version:3,revision:2});
});
