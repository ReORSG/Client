import "../support/wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {createErrorEvent} from "../../web/shared/error-log-event.js";
import {QuestPresentation} from "../../web/quest/battle/presentation/quest-presentation.js";
import {buildQuestFieldNodes} from "../../web/quest/battle/field/quest-field-drawing.js";
import {presentNormalAction} from "../../web/quest/battle/actions/quest-normal-motion.js";
import {presentQuestSkill} from "../../web/quest/battle/actions/quest-skill-motion.js";
import {prepareNormalEffect, prepareQuestNormalEffects, startNormalEffect} from "../../web/quest/battle/actions/quest-effect.js";
import {SceneAssets} from "../../web/scene/assets/scene-assets.js";
import {presentQuestRetirement} from "../../web/quest/battle/quest-retirement.js";
import {QuestBattleController} from "../../web/quest/battle/quest-battle-controller.js";
import {installQuestResults} from "../../web/quest/results/quest-results.js";
import {QuestDefeatView} from "../../web/quest/results/quest-defeat-view.js";
import {QuestRewardView} from "../../web/quest/results/quest-reward-view.js";
import {QuestPartyView} from "../../web/quest/party/quest-party-view.js";
import {QuestSelectionView} from "../../web/quest/admission/quest-selection-view.js";
import {QuestBattleHud} from "../../web/quest/battle/presentation/quest-battle-hud.js";
import {QuestFieldVisuals} from "../../web/quest/battle/field/quest-field-visuals.js";
import {prepareQuestDisplayModels} from "../../web/quest/battle/presentation/quest-display-preparation.js";
import {enterQuestSession, questBattleEntry} from "../../web/quest/admission/quest-entry.js";
import {questAdmissionLoading, waitForQuestAdmissionStage} from "../../web/quest/admission/quest-admission-loading.js";
import {installOfflineQuestEntry} from "../../web/quest/admission/offline-quest-entry.js";
import {questWeekday} from "../../web/quest/storage/quest-storage.js";
import {installQuestBattleLifecycle} from "../../web/quest/battle/quest-battle-lifecycle.js";
import {createQuestRecovery} from "../../web/quest/results/quest-recovery.js";
import {createQuestRecoveryUI, installQuestRecoveryActions} from "../../web/quest/results/quest-recovery-ui.js";
import {QuestVoiceController} from "../../web/quest/battle/voice/quest-voice.js";
import {prepareQuestVoices} from "../../web/quest/battle/voice/quest-voice-preparation.js";
import {fieldPosition, fieldPointer, characterOffsets, armatureAnchor, localZOrder,
  bodyHit, nearestFace, attackDestination, hitDelay, attackEffect} from "../../web/quest/battle/field/quest-geometry.js";

const origin = {x: 0, y: 0};

test("Quest field blends opacity without changing the browser image or unfaded tint", () => {
  const matrix = [1, 0, 0, 1, 0, 0];
  const image = {};
  const tint = [0.25, 1, 0, 0.1 + 0.2];
  const alpha = 0.7;
  const actors = [{instance_id:4, matrix, alpha}, {instance_id:9, matrix, alpha:1}];
  const nodes = buildQuestFieldNodes(actors, () => [{image, matrix, tint}, {image, matrix}]);
  assert.deepEqual(nodes.map(node => node.ref), ["quest.4.0", "quest.4.1", "quest.9.0", "quest.9.1"]);
  assert.equal(nodes[0].image, image);
  assert.deepEqual(nodes[0].tint, [0.25, 1, 0, tint[3] * alpha]);
  assert.deepEqual(nodes[1].tint, [1, 1, 1, alpha]);
  assert.equal(nodes[2].tint, tint);
  assert.equal(nodes[3].tint, undefined);
});

test("admitted Quest Voice reuses prepared audio and stays silent for missing or invalidated inputs", async () => {
  const reads = [];
  const played = [];
  let released = 0;
  let assetCurrent = true;
  const {signal} = new AbortController();
  const resource = {isCurrentAsset:() => assetCurrent, dispose() { released++; }};
  const assets = {async voice(reference, options) {
    reads.push([reference, options]);
    if (reference === "missing") throw new DOMException("Missing Voice", "NotFoundError");
    return resource;
  }};
  const prepared = await prepareQuestVoices({quest_id:() => 7}, {
    assets, current:() => true, signal,
    gameAssets:{questVoiceReferences:() => ({ok:true,value:["normal", "missing"]})},
  });
  assert.equal(prepared.ok, true);
  const voice = new QuestVoiceController({}, {async play(audio) {
    played.push(audio);
    return {ok:true};
  }}, assets);
  voice.setPreparedVoices(prepared.value.voices);
  voice.request({reference:"normal"});
  await new Promise(resolve => setImmediate(resolve));
  voice.request({reference:"missing"});
  await new Promise(resolve => setImmediate(resolve));
  voice.setForeground(false);
  voice.request({reference:"normal"});
  await new Promise(resolve => setImmediate(resolve));
  assetCurrent = false;
  voice.setForeground(true);
  await new Promise(resolve => setImmediate(resolve));
  voice.request({reference:"normal"});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(played, [resource]);
  assert.deepEqual(reads, [["normal",{persistKey:false,signal}], ["missing",{persistKey:false,signal}]]);
  const pendingDecodes = [];
  assets.voice = (_reference, {signal}) => new Promise((_resolve, reject) => {
    pendingDecodes.push(signal);
    signal.addEventListener("abort", () => reject(signal.reason), {once:true});
  });
  voice.request({explicitName:"previous"});
  voice.request({explicitName:"replacement"});
  assert.equal(pendingDecodes[0].aborted, true);
  voice.retireWave();
  assert.equal(pendingDecodes[1].aborted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(played, [resource]);
  voice.destroy();
  prepared.value.dispose();
  assert.equal(released, 1);
});

test("expired Quest admission does not start another all-Wave resource scan", async () => {
  const unexpected = () => assert.fail("Expired admission must not inspect the next resource plan");
  const wave = {display_resource_ids:unexpected};
  const options = {current:() => false, gameAssets:{questNormalEffects:unexpected, questVoiceReferences:unexpected}};
  for (const prepare of [prepareQuestDisplayModels, prepareQuestNormalEffects, prepareQuestVoices]) {
    assert.equal((await prepare(wave, options)).ok, false);
  }
});

test("wrapped missing attack movement uses zero delays while a missing dictionary blocks playback", async () => {
  const missing = {ok:false, error:"No movement",
    exception:Object.assign(new Error("No movement"), {name:"MissingMovementError"})};
  const prepared = await prepareNormalEffect(() => missing, 1);
  assert.deepEqual(prepared, {ok:true, effectMissing:true, value:{type:1, attackEffect:{effect:null}}});
  const dictionary = {...missing, kind:"missing", code:"ASSET_DICTIONARY_MISSING"};
  assert.equal(await prepareNormalEffect(() => dictionary, 1), dictionary);
});

test("normal attack borrows the backup when an admitted primary cannot start", async () => {
  const events = [];
  const prepared = await prepareQuestNormalEffects({}, {
    current:() => true,
    gameAssets:{questNormalEffects:() => ({ok:true, value:{primary:["primary"], fallback:"backup"}})},
    assets:{attackEffect(name) {
      events.push("load " + name);
      return {images:[], hitTiming:() => ({start:1, span:2, spanFlip:3}), dispose() {}};
    }},
  });
  assert.equal(prepared.ok, true);
  try {
    const result = await startNormalEffect({
      selection:{ok:true, value:{effect:"primary", fallback:"backup"}},
      load:name => prepared.value.borrow(name),
      current:() => true,
      start(_effect, name) {
        events.push("start " + name);
        return name === "primary" ? {ok:false, kind:"missing", error:"Movement unavailable"} : {ok:true};
      },
    });
    assert.equal(result.value.attackEffect.effect, "backup");
    assert.deepEqual(events, ["load primary", "load backup", "start primary", "start backup"]);
  } finally { prepared.value.dispose(); }
});

test("normal attack playback borrows the admitted effect and fallback without further reads", async () => {
  const events = [];
  const loaded = await prepareQuestNormalEffects({}, {
    current:() => true,
    gameAssets:{questNormalEffects:() => ({ok:true,value:{primary:["normal", "boss"],fallback:"default"}})},
    assets:{async attackEffect(name) {
      events.push(name);
      if (name === "boss") throw new Error("Invalid ExportJson");
      return {
        images:[name],
        hitTiming:() => ({start:1,span:2,spanFlip:3}),
        dispose:() => events.push("dispose " + name),
      };
    }},
  });
  assert.equal(loaded.ok, true);
  assert.deepEqual(events, ["normal","boss","default"]);
  const borrowed = loaded.value;
  const played = await startNormalEffect({
    selection:{ok:true,value:{effect:"boss",fallback:"default"}},
    load:name => borrowed.borrow(name),
    current:() => true,
    start(effect, name) {
      assert.equal(name, "default");
      effect.dispose();
      return {ok:true};
    },
  });
  assert.equal(played.value.attackEffect.effect, "default");
  assert.deepEqual(events, ["normal","boss","default"]);
  borrowed.dispose(image => events.push("release " + image));
  assert.deepEqual(events, ["normal","boss","default","release normal","dispose normal",
    "release default","dispose default"]);
});

test("Quest admission verifies selected models for future Waves and shares inspection of the same file", async () => {
  const calls = [];
  let settingsCheck;
  let characterSettings = {selections:[]};
  const model = {file:"./assets/shared.ExportJson", fingerprint:"a".repeat(64), structureSha256:"b".repeat(64),
    armatureName:"model", structureRef:7};
  const result = await prepareQuestDisplayModels({
    quest_id:() => 18,
    display_resource_ids:() => JSON.stringify({characters:[11], enemies:[30, 42]}),
  }, {
    assets:{trackAssetReads:() => ({paths:new Set(["./assets/atlas.png"]), finish() {}})},
    allyOrientation:"right", current:() => true,
    readCharacters:async () => characterSettings, readEnemies:async () => ({selections:[]}),
    registerAssetCheck:check => { settingsCheck = check; },
    describe:async file => {
      calls.push(file);
      return {...model, armatures:["model"], images:["bitmap"],
        movement:(armature, key) => ({armature, key}), dispose:() => calls.push("model disposed")};
    },
    gameAssets:{
      characterMovementModel(_saved, id, side) {
        calls.push([id, side]);
        return {ok:true, value:model};
      },
      enemyMovementModel(_saved, questId, id, side) {
        calls.push([questId, id, side]);
        return {ok:true, value:id === 30 ? {...model, armatureName:"unavailable"} : model};
      },
      invalidateDisplayModel:() => assert.fail("One invalid Armature selection must not invalidate the shared model"),
      async readCharacterFallbackImage() {
        return {ok:true, value:{close:() => calls.push("fallback decoded and released")}};
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal((await settingsCheck()).ok, true);
  characterSettings = {selections:[{structure_ref:8}]};
  assert.equal((await settingsCheck()).code, "QUEST_ADMISSION_ASSETS_CHANGED");
  const future = result.value.modelFor({ally:false,id:42});
  assert.equal(result.value.modelFor({ally:false,id:30}),undefined);
  assert.equal(result.value.modelFor({ally:true,id:11}),model);
  const movement = result.value.movement({...future,key:"wait"});
  assert.deepEqual([movement.armature,movement.key,movement.isCurrentAsset()], ["model","wait",true]);
  assert.equal(result.value.movement({...future,key:"wait",structureSha256:"c".repeat(64)}), null);
  result.value.invalidate("./assets/other.png");
  assert.equal(movement.isCurrentAsset(), true);
  result.value.invalidate("./assets/atlas.png");
  assert.equal(movement.isCurrentAsset(), false);
  result.value.dispose(image => { if (typeof image === "string") calls.push(image); });
  result.value.dispose();
  assert.deepEqual(calls, [[11, "right"], model.file, [18, 30, "left"], [18, 42, "left"],
    "bitmap", "model disposed", "fallback decoded and released"]);
});

test("Quest admission waits for the loading Scene and invalidates late prepared resources", async () => {
  for (const late of [false, true]) {
    const source = {scene:"quest/quest_select"};
    const runtime = {active:source};
    const events = [];
    let now = 0;
    const run = questAdmissionLoading({
      runtime, now:() => now,
      schedule(callback, delay) {
        if (delay === 60_000) return 1;
        now += delay;
        callback();
        return 2;
      },
      cancel() {}, setStatus() {}, reportTimeout:({code, timeoutDetail}) => {
        const event = createErrorEvent(code, {component:"quest", operation:"admission", detail:timeoutDetail});
        assert.deepEqual(event.context, {
          stage:"battle_scene_validation", elapsed_ms:60_000, timeout_ms:60_000,
          origin_scene:"quest/quest_select", support_code:"QUEST_LOADING_TIMEOUT",
        });
        events.push("timeout");
      },
      enterScene(scene) {
        events.push(scene);
        runtime.active = {scene};
        return {ok:true, value:runtime.active};
      },
    });
    const result = await run({origin:source, current:() => true, async prepare(admission) {
      assert.equal(runtime.active.scene, "loading");
      events.push("prepare");
      admission.signal.addEventListener("abort", () => events.push("abort"), {once:true});
      const stage = waitForQuestAdmissionStage(async () => {
        if (late) now = 60_000;
        return {ok:true, value:{dispose:() => events.push("dispose")}};
      }, admission);
      const ready = await stage({}, () => true);
      if (!ready.ok) return {...ready, savedWaveIndex:1};
      assert.equal(now, 1000);
      assert.equal(ready.canCommit(), true);
      runtime.active = {scene:"quest/quest_battle"};
      return {ok:true, value:runtime.active};
    }});
    if (late) {
      assert.equal(result.code, "QUEST_LOADING_TIMEOUT");
      assert.equal(result.savedWaveIndex, 1);
      assert.equal(result.sceneRestored, true);
      assert.deepEqual(events, ["loading", "prepare", "abort", "timeout", "dispose", "quest/quest_select"]);
    } else {
      assert.equal(result.ok, true);
      assert.deepEqual(events, ["loading", "prepare"]);
      assert.equal(runtime.active.scene, "quest/quest_battle");
    }
  }
});

test("Quest admission preserves checkpoint recovery when the attempt expires", async () => {
  const origin = {scene:"quest/quest_select"};
  const runtime = {active:origin};
  let now = 0;
  const reports = [];
  const run = questAdmissionLoading({
    runtime, now:() => now, schedule:() => 1, cancel() {}, setStatus() {},
    reportTimeout:failure => reports.push(failure.code),
    enterScene(scene) {
      runtime.active = {scene};
      return {ok:true, value:runtime.active};
    },
  });
  const result = await run({origin, current:() => true, prepare(admission) {
    now = 60_000;
    assert.equal(admission.valid(), false);
    return {ok:false, code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED", error:"Unconfirmed checkpoint",
      backupPath:"./.cache/quest.previous.json"};
  }});
  assert.deepEqual(reports, ["QUEST_LOADING_TIMEOUT"]);
  assert.equal(result.code, "QUEST_CHECKPOINT_RECOVERY_REQUIRED");
  assert.equal(result.backupPath, "./.cache/quest.previous.json");
  assert.equal(result.timeoutDetail.elapsed_ms, 60_000);
  assert.equal(result.sceneRestored, true);
});

test("Quest admission measures its deadline from the first drawn loading frame", async () => {
  const origin = {scene:"quest/quest_select"};
  const runtime = {active:origin};
  let now = 0;
  const delays = [];
  const reports = [];
  const run = questAdmissionLoading({
    runtime, now:() => now, firstFrameTime:() => 10,
    schedule(_callback, remaining) { delays.push(remaining); return delays.length; },
    cancel() {}, setStatus() {}, reportTimeout:failure => reports.push(failure),
    enterScene(scene) {
      runtime.active = {scene};
      if (scene === "loading") now = 60_010;
      return {ok:true, value:runtime.active};
    },
  });
  const expired = await run({origin, current:() => true,
    prepare:() => assert.fail("The deadline has passed since the first drawing")});
  assert.equal(expired.code, "QUEST_LOADING_TIMEOUT");
  assert.equal(expired.timeoutDetail.elapsed_ms, 60_000);
  assert.equal(expired.sceneRestored, true);
  assert.equal(runtime.active.scene, origin.scene);
  assert.deepEqual(delays, [60_000, 0]);
  assert.equal(reports.length, 1);
});

test("Quest admission abandons a prepared battle if its distribution identity changes", async () => {
  const origin = {scene:"quest/quest_select"};
  const runtime = {active:origin};
  let revision = 1;
  let now = 0;
  const run = questAdmissionLoading({
    runtime, now:() => now, setStatus() {}, schedule() {}, cancel() {},
    reportTimeout:() => assert.fail("A stale distribution is not a timeout"),
    captureIdentity() {
      const captured = revision;
      return () => revision === captured;
    },
    enterScene(scene) { return {ok:true, value:runtime.active = {scene}}; },
  });
  const result = await run({origin, current:() => true, prepare(admission) {
    now = 1000;
    assert.equal(admission.valid(), true);
    runtime.active = {scene:"quest/quest_battle"};
    admission.trackBattle(runtime.active);
    revision++;
    assert.equal(admission.stillCurrent(), false);
    return {ok:false, error:"Distribution changed"};
  }});
  assert.deepEqual(result, {ok:false, error:"Distribution changed", sceneRestored:true});
  assert.equal(runtime.active.scene, origin.scene);
});
test("Quest admission restores the origin if the selection expires as loading is shown", async () => {
  const origin = {scene:"quest/quest_select"};
  const runtime = {active:origin};
  let now = 0;
  let selected = true;
  const run = questAdmissionLoading({
    runtime, now:() => now, setStatus() {}, cancel() {},
    schedule(callback, delay) { if (delay === 1000) { now += delay; callback(); } },
    reportTimeout:() => assert.fail("A stale selection is not a timeout"),
    enterScene(scene) {
      if (scene === "loading") selected = false;
      return {ok:true, value:runtime.active = {scene}};
    },
  });
  const result = await run({origin,current:() => true,requestCurrent:() => selected,
    prepare:() => assert.fail("Stale selections cannot prepare a battle")});
  assert.equal(result.ok,false);
  assert.equal(result.sceneRestored,true);
  assert.equal(runtime.active.scene,origin.scene);
});

test("Quest preparation expires on foreground return before a delayed timer runs", async () => {
  const origin = {scene:"quest/quest_select"};
  const runtime = {active:origin};
  const visibility = new EventTarget();
  const page = new EventTarget();
  let now = 0;
  const timeouts = [];
  const run = questAdmissionLoading({
    runtime, visibility, page, now:() => now, schedule:() => 1, cancel() {}, setStatus() {},
    reportTimeout:failure => timeouts.push(failure.code),
    enterScene(scene) { return {ok:true, value:runtime.active = {scene}}; },
  });
  const result = await run({origin, current:() => true, prepare(admission) {
    now = 60_000;
    visibility.dispatchEvent(new Event("visibilitychange"));
    page.dispatchEvent(new Event("pageshow"));
    assert.equal(admission.signal.aborted, true);
    assert.deepEqual(timeouts, ["QUEST_LOADING_TIMEOUT"]);
    return {ok:false, error:"Stopped after resuming"};
  }});
  assert.equal(result.code, "QUEST_LOADING_TIMEOUT");
  assert.equal(result.sceneRestored, true);
});

test("slow Quest recovery preserves a preparation failure that happened before the deadline", async () => {
  const origin = {scene:"quest/quest_select"};
  const runtime = {active:origin};
  let now = 0;
  let deadline;
  const failure = {ok:false, code:"SCENE_DATA_MISSING", error:"Missing battle Scene"};
  const run = questAdmissionLoading({
    runtime, now:() => now, setStatus() {},
    schedule(callback) { deadline = callback; return 1; },
    cancel() { deadline = undefined; },
    reportTimeout:() => assert.fail("Recovery time is outside the admission deadline"),
    enterScene(scene) {
      if (scene === origin.scene) {
        now = 60_000;
        deadline?.();
      }
      runtime.active = {scene};
      return {ok:true, value:runtime.active};
    },
  });
  const result = await run({origin, current:() => true, prepare() {
    now = 59_999;
    return failure;
  }});
  assert.deepEqual(result, {...failure, sceneRestored:true});
});

test("authored Quest retry carries the admission deadline into the battle Scene transition", async () => {
  const runtime = {active:{scene:"loading"}};
  const authorization = {};
  const controller = new AbortController();
  let valid = true;
  let disposed = false;
  installQuestResults(runtime, {questSceneTransition:authorization});
  const failed = await runtime.questResults.retryScene(async (name, token, stage) => {
    assert.equal(name, "quest/quest_battle");
    assert.equal(token, authorization);
    assert.equal(stage.signal, controller.signal);
    return stage({}, () => true);
  }, () => ({ok:true, value:{dispose() { disposed = true; }}}), {
    signal:controller.signal, valid:() => valid,
    waitMinimum() { valid = false; },
  });
  assert.equal(failed.ok, false);
  assert.equal(disposed, true);
  assert.equal(runtime.active.scene, "loading");
});
const size = {width: 1280, height: 720};
const fieldLayout = {parent_matrix:[1,0,0,-1,0,720], origin:{x:0,y:0}, size, layer:1};
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("Quest HUD draws prepared ally portraits and tracks one enemy row per instance", () => {
  const drawn = [];
  let closed = 0;
  let portraitReads = 0;
  const bitmap = {width:64,height:128,close() { closed++; }};
  const document = {createElement: () => ({
    ownerDocument:document, children:[], setAttribute() {},
    getContext: () => ({drawImage: (...args) => drawn.push(args)}),
    replaceChildren(...children) { this.children = children; },
    append(...children) {
      for (const child of children) {
        child.remove = () => { this.children = this.children.filter(node => node !== child); };
        this.children.push(child);
      }
    },
  })};
  const controls = new Map();
  const panel = {querySelector(selector) {
    const control = document.createElement();
    controls.set(selector, control);
    return control;
  }};
  const inputs = [];
  const hud = new QuestBattleHud(panel, option => inputs.push(option), kind => inputs.push(kind), () => {
    portraitReads++;
    return bitmap;
  });
  const first = {instance_id:2,id:7,hp:6,max_hp:10,statuses:[0],
    remaining_wait_seconds:1.25,remaining_wait_max_seconds:2,wait_number:1};
  const second = {...first,instance_id:3,statuses:[]};
  let quest_run_id = 1;
  const render = (wave_index, enemies, inputAvailable = true) => hud.render(JSON.stringify({
    quest_run_id,wave_index,wave_count:2,speed_multiplier:1,accepts_input:true,drop_count:2,
    panels:[{type:5,actor:{id:7,ally:false}}, ...[0,1,6,0].map(type => ({type,actor:null}))],
    skill_queue:[{instance_id:1,skill_id:2,uf:false},{instance_id:5,skill_id:3,uf:true}],
    allies:[{...first,instance_id:wave_index === 2 ? 5 : 1,normal_ready:true,
      skill_ready:wave_index === 1,skill_gauge:wave_index === 1 ? 100 : 0,
      skill_gauge_max:wave_index === 1 ? 100 : 0}],enemies,
  }), inputAvailable);
  render(1,[first,second]);
  const [skill,attack] = controls.get("#quest-battle-allies").children[0].children;
  assert.equal(attack.children[1].textContent,"Character #7");
  assert.equal(attack.children[0].hidden,false);
  assert.deepEqual(drawn,[[bitmap,24,0,48,96]]);
  const auto = controls.get("#quest-battle-auto");
  attack.onclick();
  render(1,[first,second],false);
  assert.equal(attack.disabled,true);
  assert.equal(skill.disabled,true);
  attack.onclick();
  auto.onclick();
  render(1,[first,second]);
  auto.onclick();
  assert.deepEqual(inputs,["normal","auto"]);
  const heldPointers = new Set();
  skill.setPointerCapture = id => heldPointers.add(id);
  skill.hasPointerCapture = id => heldPointers.has(id);
  skill.releasePointerCapture = id => heldPointers.delete(id);
  skill.getBoundingClientRect = () => ({left:100});
  const pointer = (pointerId, clientX) => ({pointerId, clientX, button:0});
  skill.onpointerdown(pointer(7,110));
  skill.onpointerdown(pointer(8,110));
  skill.onpointermove({...pointer(7,90), getCoalescedEvents:() => [pointer(7,76)]});
  skill.onpointercancel(pointer(8,70));
  skill.onpointerup(pointer(7,70));
  skill.onpointerup(pointer(8,70));
  assert.deepEqual(inputs,["normal","auto","skill"]);
  skill.onpointerdown(pointer(9,110));
  skill.onpointerup(pointer(9,76));
  assert.deepEqual(inputs,["normal","auto","skill","skill"]);
  assert.equal(heldPointers.size,0);
  const list = controls.get("#quest-battle-enemies");
  const panels = controls.get("#quest-battle-panels");
  assert.equal(panels.children.length,5);
  assert.equal(panels.children[0].textContent,"攻撃×1.5 · Enemy #7");
  assert.deepEqual(controls.get("#quest-battle-skill-queue").children.map(item => item.textContent),
    ["Skill ID 2","UF ID 3"]);
  assert.equal(list.children.length,2);
  assert.equal(controls.get("#quest-battle-drops").textContent, "ドロップ 2");
  const [row] = list.children;
  assert.equal(row.children[2].textContent,"毒");
  assert.equal(row.children[3].hidden,true);
  render(1,[{...first,hp:2,statuses:[],remaining_wait_seconds:0,wait_number:null},second]);
  assert.equal(list.children[0],row);
  assert.equal(row.children[1].value,2);
  assert.equal(row.children[2].textContent,"");
  assert.equal(row.children[3].hidden,true);
  hud.deferRevivalHp({instance_id:2,previous_hp:0});
  render(1,[{...first,hp:3,statuses:[]},second]);
  assert.equal(row.children[1].value,0);
  hud.presentRevivalEvents([{instance_id:2,events:[
    {kind:"hpUpdate",hp:3},{kind:"recoveryNumber",value:3},
  ]}]);
  assert.equal(row.children[1].value,3);
  hud.deferRevivalHp({instance_id:2,previous_hp:0});
  quest_run_id++;
  render(1,[first,second]);
  assert.equal(row.children[1].value,first.hp);
  render(2,[{...second,instance_id:4}]);
  const skillless = controls.get("#quest-battle-allies").children[0].children;
  assert.ok(skillless.every(control => !control.onpointerdown));
  assert.equal(skillless[1].value,0);
  assert.equal(skillless[1].max,1);
  skillless[0].onclick();
  assert.equal(inputs.at(-1),"normal");
  assert.equal(list.children.length,1);
  assert.notEqual(list.children[0],row);
  assert.equal(portraitReads,2);
  assert.deepEqual(drawn, [[bitmap,24,0,48,96], [bitmap,24,0,48,96]]);
  hud.destroy();
  assert.equal(closed,0);
});

test("Quest retirement retries the same confirmed objects after display failure", async () => {
  const pending = new WeakMap();
  let retirements = 0;
  const wave = {retire_remaining_objects(finalWave) {
    assert.equal(finalWave,true);
    retirements++;
    return JSON.stringify({ok:true,value:[3,7]});
  }};
  const failed = {ok:false,error:"retirement display failed"};
  assert.deepEqual(await presentQuestRetirement(pending,wave,true,async ids => {
    assert.deepEqual(ids,[3,7]);
    ids.pop();
    return failed;
  }),failed);
  assert.equal((await presentQuestRetirement(pending,wave,true,async ids => {
    assert.deepEqual(ids,[3,7]);
    return {ok:true};
  })).ok,true);
  assert.equal(retirements,1);
  assert.equal(pending.has(wave),false);
});

test("Quest Skill schedules confirmed hits after its effect is prepared", async () => {
  const seen = [];
  let current = true;
  const cast = {hits:[{target_instance:2}]};
  const movements = [{name:"blank",sourceDuration:30}];
  const callbacks = {
    current:() => current,
    prepareEffect: async () => ({ok:true,value:movements}),
    scheduleHits: (skill, timing) => { seen.push([skill,timing]); return {ok:true}; },
    finish: async () => { seen.push("finish"); return {ok:true}; },
  };
  assert.equal((await presentQuestSkill(cast,callbacks)).ok,true);
  assert.deepEqual(seen,[[cast,movements],"finish"]);
  seen.length = 0;
  const decoded = {hitMovements:movements};
  assert.equal((await presentQuestSkill(cast,{...callbacks,
    prepareEffect:async () => ({ok:true,value:decoded}),
    finish:async (_skill, {effect}) => { assert.equal(effect,decoded); return {ok:true}; },
  })).ok,true);
  assert.deepEqual(seen,[[cast,movements]]);
  seen.length = 0;
  function hideSkill() {
    let entered;
    let resume;
    const waiting = new Promise(resolve => { entered = resolve; });
    const foreground = new Promise(resolve => { resume = resolve; });
    const presented = presentQuestSkill(cast,{...callbacks,waitForForeground:() => {
      entered();
      return foreground;
    }});
    return {waiting,resume,presented};
  }
  const hiddenSkill = hideSkill();
  await hiddenSkill.waiting;
  assert.deepEqual(seen,[]);
  hiddenSkill.resume();
  assert.equal((await hiddenSkill.presented).ok,true);
  assert.deepEqual(seen,[[cast,movements],"finish"]);
  seen.length = 0;
  const replacedWhileHidden = hideSkill();
  await replacedWhileHidden.waiting;
  current = false;
  replacedWhileHidden.resume();
  assert.equal((await replacedWhileHidden.presented).ok,false);
  assert.deepEqual(seen,[]);
  current = true;
  assert.equal((await presentQuestSkill(cast,{...callbacks,prepareEffect:async () => {
    current = false;
    return {ok:true,value:movements};
  }})).ok,false);
  assert.deepEqual(seen,[]);
  current = true;
  const absent = await presentQuestSkill(cast,{
    ...callbacks,
    prepareEffect:async () => { throw Object.assign(new Error("No movement"),{name:"MissingMovementError"}); },
    finish:async (_skill, {effectMissing}) => { seen.push(effectMissing); return {ok:true}; },
  });
  assert.equal(absent.ok,true);
  assert.deepEqual(seen,[[cast,[]],true]);
  seen.length = 0;
  const damaged = {ok:false,kind:"invalid_published_data",error:"Broken movement"};
  assert.equal(await presentQuestSkill(cast,{...callbacks,prepareEffect:async () => damaged}),damaged);
  assert.deepEqual(seen,[]);
});

test("Quest selection disables unavailable entries and starts only the selected ready Quest", async () => {
  const controls = new Map();
  const panel = {querySelector(selector) {
    const control = {dataset:{}, ownerDocument:{createElement:() => ({})}, replaceChildren(...children) {
      this.children = children;
      this.selectedIndex = children.length ? 0 : -1;
    }};
    controls.set(selector, control);
    return control;
  }};
  const started = [];
  let checks = 0;
  let downloads = 0;
  let failOnStart = true;
  let failOnDownload = false;
  let delayedStart = null;
  const view = new QuestSelectionView(panel, async (id, catalogRevision) => {
    started.push([id,catalogRevision]);
    if (delayedStart) return delayedStart;
    if (failOnStart) return {ok:false,dataType:"game_assets",kind:"corrupt",
      path:"./assets/quest/9.json",error:"SHA-256 不一致"};
    return {ok:true};
  }, async () => { checks++; return {ok:true}; },
  async () => { downloads++; return {ok:!failOnDownload}; });
  view.show([{quest_id:7,readiness:{ok:false,kind:"missing",error:"データ不足"}},
    {quest_id:9,wave_count:2,readiness:{ok:true}}],true,"first");
  const list = controls.get("select");
  const start = controls.get("#offline-quest-start");
  const revision = controls.get("#offline-quest-check-revision");
  assert.equal(list.selectedIndex, 0);
  assert.equal(list.children[1].disabled, true);
  assert.equal(list.children[1].textContent, "Quest 7 | データ不足");
  assert.equal(list.children[2].textContent, "Quest 9 | 2 Wave");
  assert.equal(start.disabled,true);
  assert.equal(controls.get("[role=status]").textContent,"データ不足");
  await start.onclick();
  assert.deepEqual(started,[]);
  assert.equal(revision.textContent,"再ダウンロード");
  await revision.onclick();
  assert.equal(downloads,1);
  assert.equal(checks,0);
  list.selectedIndex = 2;
  list.onchange();
  assert.equal(start.disabled,false);
  view.refresh([{quest_id:7,readiness:{ok:true}},
    {quest_id:9,readiness:{ok:false,kind:"invalid_published_data",error:"再検証が必要"}}],true,"first");
  assert.equal(list.selectedIndex,0);
  assert.equal(start.disabled,true);
  assert.equal(revision.hidden,false);
  assert.equal(revision.textContent,"修正版を確認");
  await revision.onclick();
  assert.equal(checks,1);
  assert.equal(downloads,1);
  assert.equal(panel.hidden,false);
  assert.equal(controls.get("[role=status]").textContent,"再検証が必要");
  await start.onclick();
  assert.deepEqual(started,[]);
  const ready = [{quest_id:7,readiness:{ok:true}},{quest_id:9,wave_count:2,readiness:{ok:true}}];
  view.refresh(ready,true,"first");
  assert.equal(list.selectedIndex,0);
  list.selectedIndex = 2;
  list.onchange();
  view.refresh(ready,true,"first");
  assert.equal(list.selectedIndex,2);
  view.refresh(ready,true,"second");
  assert.equal(list.selectedIndex,0);
  list.selectedIndex = 2;
  list.onchange();
  await start.onclick();
  assert.equal(panel.hidden,false);
  assert.equal(start.disabled,true);
  assert.equal(revision.textContent,"再ダウンロード");
  assert.equal(revision.hidden,false);
  assert.equal(controls.get("[role=status]").textContent,"SHA-256 不一致");
  assert.equal(list.children[2].textContent, "Quest 9 | SHA-256 不一致");
  failOnDownload = true;
  await revision.onclick();
  assert.equal(downloads,2);
  assert.equal(revision.hidden,false);
  assert.equal(start.disabled,true);
  assert.match(controls.get("[role=status]").textContent,/SHA-256 不一致\n.*再ダウンロードできません/);
  let finishStart;
  delayedStart = new Promise(resolve => { finishStart = resolve; });
  view.refresh(ready,true,"second");
  list.selectedIndex = 2;
  const obsoleteStart = start.onclick();
  view.refresh(ready,true,"third");
  finishStart({ok:false,dataType:"game_assets",kind:"corrupt",error:"旧世代の検証エラー"});
  await obsoleteStart;
  assert.equal(list.selectedIndex,0);
  assert.equal(list.children[2].disabled,false);
  assert.equal(revision.hidden,true);
  assert.equal(controls.get("[role=status]").textContent,"");
  delayedStart = null;
  failOnStart = false;
  view.refresh(ready,true,"third");
  list.selectedIndex = 2;
  list.onchange();
  await start.onclick();
  assert.deepEqual(started,[[9,"second"],[9,"second"],[9,"third"]]);
  assert.equal(panel.hidden,true);
  view.show([{quest_id:7,readiness:{ok:false,kind:"missing",error:"配布データ不足",path:"./assets/quest/7.json"}},
    {quest_id:9,readiness:{ok:false,kind:"invalid_published_data"}}],true,"third");
  assert.match(controls.get("[role=status]").textContent,/利用できるクエスト.*\n配布データ不足\n.\/assets\/quest\/7\.json/);
  const alternative = controls.get("#offline-quest-repair-alternative");
  assert.equal(revision.textContent,"再ダウンロード");
  assert.equal(alternative.hidden,false);
  assert.equal(alternative.textContent,"修正版を確認");
  await alternative.onclick();
  assert.equal(checks,2);
});

test("Quest party editor loads a saved Formation and preserves the second Ability slot", async () => {
  const document = {createElement: () => ({
    ownerDocument:document, children:[], selectedIndex:0,
    addEventListener() {},
    setAttribute() {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
  })};
  const controls = new Map();
  const panel = {querySelector(selector) {
    const control = document.createElement();
    controls.set(selector, control);
    return control;
  }};
  const schema = {formation_id:1,members:[{character_id:7,position_no:3,ability_ids:[0,5]}]};
  const token = Symbol();
  let shouldConflict = true;
  let readbackUnconfirmed = false;
  let saveCalls = 0;
  let savingPaused;
  const storage = {
    beginEdit:async () => ({ok:true,value:{party:schema,token}}),
    async save(edited, issued) {
      saveCalls++;
      assert.equal(issued,token);
      assert.deepEqual(edited,schema);
      if (shouldConflict) return {ok:false,code:"QUEST_PARTY_CONFLICT",error:"保存済み編成が更新されました"};
      if (readbackUnconfirmed) return {ok:false,kind:"recovery_required",error:"編成の読戻し確認が必要です。"};
      await savingPaused;
      return {ok:true,value:{...edited,revision:2}};
    },
  };
  let saved;
  let catalogRevision = "first";
  let recoveryReadOnly = false;
  const party = new QuestPartyView(panel,storage,() => ({ok:true,value:{
    formations:[{formation_id:1,name:"Fixture",positions:[3,4]},
      {formation_id:2,name:"Other",positions:[4]}],
    characters:[{character_id:7,attribute:1},{character_id:9,attribute:0}],
    abilities:[{ability_id:5,name:"Compatible",allowed_attributes:[1]}],
  }}), result => { saved = result; }, () => catalogRevision, () => recoveryReadOnly);
  const opening = party.open();
  catalogRevision = "second";
  assert.equal((await opening).code,"QUEST_PARTY_CONFLICT");
  const reload = controls.get("[data-party-reload]");
  assert.equal(reload.hidden,false);
  assert.equal((await reload.onclick()).ok,true);
  const rows = controls.get("[data-party-members]").children;
  const actor = rows[1].children[1].children[0];
  assert.deepEqual(actor.children.map(option => option.value),["","7","9"]);
  const formation = controls.get("select");
  formation.value = "2";
  formation.onchange();
  assert.equal(formation.value, "2");
  const relocatedRow = controls.get("[data-party-members]").children[0];
  assert.equal(relocatedRow.children[0].textContent, "位置 4");
  assert.equal(relocatedRow.children[4].children[0].value, "5");
  assert.equal(controls.get("[data-party-save]").disabled, false);
  formation.value = "1";
  formation.onchange();
  const keptRow = controls.get("[data-party-members]").children[1];
  assert.equal(keptRow.children[4].children[0].value, "5");
  controls.get("[data-party-discard]").onclick();
  const currentRows = controls.get("[data-party-members]").children;
  const add = currentRows[1].children[1].children[0];
  add.value = "9";
  add.onchange();
  const movement = controls.get("[data-party-members]").children[0].children[5].children[0];
  movement.value = "4";
  movement.onchange();
  assert.equal(party.requestClose().ok, false);
  assert.equal(controls.get("[data-party-discard]").hidden, false);
  const movedRow = controls.get("[data-party-members]").children[1];
  assert.equal(movedRow.children[4].children[0].value, "5");
  controls.get("[data-party-discard]").onclick();
  assert.equal(panel.hidden, false);
  assert.equal(party.requestClose().ok, true);
  assert.equal(controls.get("[data-party-members]").children[0].children[4].children[0].value, "5");
  const addAgain = controls.get("[data-party-members]").children[1].children[1].children[0];
  addAgain.value = "9";
  addAgain.onchange();
  const moveAgain = controls.get("[data-party-members]").children[0].children[5].children[0];
  moveAgain.value = "4";
  moveAgain.onchange();
  const movedAgain = controls.get("[data-party-members]").children[1];
  const moveBack = movedAgain.children[5].children[0];
  moveBack.value = "3";
  moveBack.onchange();
  controls.get("[data-party-members]").children[1].children.at(-1).onclick();
  assert.equal((await controls.get("[data-party-save]").onclick()).code,"QUEST_PARTY_CONFLICT");
  assert.equal(reload.hidden,false);
  assert.equal(controls.get("[data-party-save]").disabled,true);
  assert.equal(panel.hidden,false);
  shouldConflict = false;
  assert.equal((await reload.onclick()).ok,true);
  catalogRevision = "third";
  formation.value = "2";
  formation.onchange();
  assert.equal(formation.value,"1");
  assert.equal(reload.hidden,false);
  assert.equal((await reload.onclick()).ok,true);
  recoveryReadOnly = true;
  assert.match((await controls.get("[data-party-save]").onclick()).error, /安全な停止/);
  assert.equal(saved,undefined);
  recoveryReadOnly = false;
  let finishSave;
  savingPaused = new Promise(resolve => { finishSave = resolve; });
  const saving = controls.get("[data-party-save]").onclick();
  assert.match(party.requestClose().error, /編成を保存中/);
  assert.equal(panel.hidden,false);
  finishSave();
  await saving;
  assert.equal(saved.value.revision,2);
  assert.equal(panel.hidden,false);
  assert.equal(party.requestClose().ok,true);
  assert.equal(controls.get("[data-party-discard]").hidden,true);
  readbackUnconfirmed = true;
  assert.equal((await controls.get("[data-party-save]").onclick()).kind,"recovery_required");
  assert.equal(reload.hidden,false);
  assert.match(controls.get("[role=status]").textContent,/読戻し確認が必要.*読み直して/);
  const callsBeforeRetry = saveCalls;
  assert.equal((await controls.get("[data-party-save]").onclick()).ok,false);
  assert.equal(saveCalls,callsBeforeRetry);
  assert.equal(party.requestClose().ok,true);
  assert.equal(panel.hidden,false);
  party.close();
  assert.equal(panel.hidden,true);
  formation.parentElement = {};
  storage.beginEdit = async () => ({ok:true,value:{token,collection:{revision:1,parties:[
    {...schema,party_id:1,party_name:""},
    {...schema,party_id:2,party_name:"第二編成"},
  ]}}});
  assert.equal((await party.open()).ok,true);
  assert.equal(party.displayedPartyName,"パーティ1");
  party.switchParty(1);
  assert.equal(party.displayedPartyName,"第二編成");
  party.close();
  assert.equal(party.displayedPartyName,null);
});

test("Quest battle handoff resolves hits once and retries only the failed Wave save", async () => {
  const calls = [];
  const success = value => ({ok:true,value});
  const decisions = ["continue", "begin_preparation", {broke_poor_boxes:[8]}, "next_wave"];
  const wave = {
    evaluate_wave_end: () => JSON.stringify(success(decisions.shift())),
    take_turn_heals: () => JSON.stringify([{target_instance_id:2,hp:8}]),
    take_action_heal_display: () => JSON.stringify([{target_instance_id:2,hp:7}]),
    complete_normal_action: () => {
      calls.push("complete");
      return JSON.stringify(success({reactions:[],cover_knockout:2}));
    },
  };
  const storage = {};
  let saves = 0;
  let resumes = 0;
  const assets = {
    questForeground:true,
    selectQuestAction: () => { calls.push("select"); return success(null); },
    beginQuestStep: () => success({kind:"normal",instance_id:1}),
    prepareQuestNormalTargets: () => success({targets:[{target_instance:2}]}),
    applyQuestNormalHit: (_wave,index) => { calls.push(`hit ${index}`); return success(null); },
    detachQuestClock: () => { calls.push("pause"); },
    activateQuestClock: () => {
      calls.push("resume");
      return ++resumes === 1 ? {ok:false,error:"clock unavailable"} : success(null);
    },
    advanceQuestWave: async (active,owner) => {
      assert.equal(active,wave);
      assert.equal(owner,storage);
      calls.push("save");
      if (++saves === 1) return {ok:false,error:"storage unavailable"};
      return success(null);
    },
  };
  let lateHit;
  let restarted = 0;
  const display = {
    readiness:() => ({}),
    normal: async (_,plan,hit) => {
      assert.equal(plan.targets[0].target_instance,2);
      assert.equal(hit(0).ok,true);
      lateHit = hit;
    },
    waitForForeground: async () => {},
    waveState: decision => { calls.push(decision); },
    poorBoxes: ids => { calls.push(`boxes ${ids}`); },
    clear: decision => { calls.push(`clear ${decision}`); },
    restart: current => {
      assert.equal(current,wave);
      calls.push("restart");
      return ++restarted === 1 ? {ok:false,error:"display unavailable"} : success(null);
    },
  };
  const battle = new QuestBattleController(assets,{wave,storage},display,{
    coverKnockout: id => { calls.push(`cover KO ${id}`); return success(null); },
    heal: event => { calls.push(`heal ${event.target_instance_id} to ${event.hp}`); return success(null); },
    waveTransition: pending => { calls.push(pending ? "wave pending" : "wave ready"); },
    retiredWave: () => { calls.push("retire notifications"); },
  });
  assert.equal((await battle.update()).value,"normal");
  assert.equal(lateHit(0).ok,false);
  await battle.update();
  await battle.update();
  assert.equal((await battle.update()).ok,false);
  assert.equal(battle.canRetryWaveEnd,true);
  assert.equal(battle.acceptsInput,false);
  assert.equal(battle.waveAwaitingDisplay,true);
  assert.equal((await battle.update()).ok,false);
  assert.equal(battle.canRetryWaveEnd,true);
  assert.equal((await battle.update()).error,"clock unavailable");
  assert.equal(battle.waveTransitionPending,true);
  assert.equal((await battle.update()).value,"next_wave");
  assert.equal(battle.canRetryWaveEnd,false);
  assert.equal(battle.acceptsInput,true);
  assert.deepEqual(calls,["select","hit 0","complete","cover KO 2","heal 2 to 7","heal 2 to 8","begin_preparation","boxes 8",
    "pause","wave pending","clear next_wave","retire notifications","save","save","restart",
    "restart","resume","resume","wave ready"]);
});

test("Stopping Quest presentation during a Wave save prevents stale display updates", async () => {
  let enterSave;
  let finishSave;
  const saving = new Promise(resolve => { enterSave = resolve; });
  const saved = new Promise(resolve => { finishSave = resolve; });
  let waveIndex = 1;
  let freed = false;
  let restarted = false;
  const wave = {
    evaluate_wave_end: () => JSON.stringify({ok:true,value:"next_wave"}),
    wave_index: () => waveIndex,
    free: () => { freed = true; },
  };
  const assets = {
    questForeground:true,
    detachQuestClock() {},
    advanceQuestWave(_wave, _storage, _retire, current) {
      enterSave(current);
      return saved;
    },
  };
  const display = {readiness:() => ({}), clear() {}, async waitForForeground() {},
    restart() { restarted = true; }};
  const battle = new QuestBattleController(assets,{wave,storage:{}},display);
  const transition = battle.update();
  const current = await Promise.race([saving, transition.then(() => null)]);
  assert.equal(typeof current,"function");
  assert.equal(current(),true);
  battle.stopPresentation();
  assert.equal(current(),false);
  assert.equal(freed,false);
  // A write that already crossed the commit boundary still reports its durable Wave index.
  waveIndex = 2;
  finishSave({ok:true,value:null});
  assert.equal((await transition).ok,false);
  assert.equal(battle.savedWaveIndex,2);
  assert.equal(restarted,false);
  assert.equal(freed,true);
});

test("Quest defers the defeat display when graphics become unavailable during the save", async () => {
  const ok = value => ({ok:true,value});
  const calls = [];
  let resume;
  let notifyWaiting;
  const waiting = new Promise(resolve => { notifyWaiting = resolve; });
  const wave = {evaluate_wave_end:() => JSON.stringify(ok("defeat"))};
  const assets = {
    questForeground:true,
    async finalizeQuestDefeat() {
      calls.push("save");
      this.questForeground = false;
      return ok(null);
    },
  };
  const display = {
    readiness:() => ({}),
    waitForForeground() {
      return new Promise(resolve => {
        resume = resolve;
        notifyWaiting(true);
      });
    },
    defeat() { calls.push("display"); },
  };
  const battle = new QuestBattleController(assets,{wave,storage:{}},display);
  const update = battle.update();
  assert.equal(await Promise.race([waiting,update.then(() => false)]),true);
  assert.deepEqual(calls,["save"]);
  assets.questForeground = true;
  resume();
  assert.deepEqual(await update,ok("defeat"));
  assert.deepEqual(calls,["save","display"]);
});

test("Quest can finish Wave preparation without a display notification handler", async () => {
  const decisions = ["begin_preparation", "wait", "resume_battle"];
  let stopped = 0;
  const wave = {
    evaluate_wave_end: () => JSON.stringify({ok:true,value:decisions.shift()}),
  };
  const battle = new QuestBattleController({questForeground:true}, {wave,storage:{}},
    {readiness:() => ({})}, {stopWaveInput:() => stopped++});
  assert.equal((await battle.update()).ok, true);
  assert.equal(battle.acceptsInput, false);
  assert.equal((await battle.update()).ok, true);
  assert.equal(battle.acceptsInput, false);
  assert.equal((await battle.update()).ok, true);
  assert.equal(battle.acceptsInput, true);
  assert.equal(stopped, 1);
});

test("Quest stops before action completion if normal presentation reports a failure", async () => {
  const ok = value => ({ok:true,value});
  const failed = {ok:false,error:"normal display failed"};
  const wave = {
    evaluate_wave_end: () => JSON.stringify(ok("continue")),
    complete_normal_action: () => assert.fail("Failed presentation must not close the action"),
  };
  const controller = new QuestBattleController({
    questForeground:true, beginQuestStep:() => ok({kind:"normal",instance_id:1}),
    prepareQuestNormalTargets:() => ok({targets:[]}),
  }, {wave}, {readiness:() => ({}), normal:async () => failed});
  assert.deepEqual(await controller.update({select:false}), failed);
});

test("Quest resolves poison before wake reactions without a Scene handler", async () => {
  const ok = value => ({ok:true,value});
  const processed = [];
  const reactions = [
    {instance_id:1,wake:true,released_statuses:[1]},
    {instance_id:2,poison:true,released_statuses:[2]},
    {instance_id:8,poison:true,wake:true},
  ];
  const wave = {
    evaluate_wave_end: () => JSON.stringify(ok("continue")),
    battle_view: () => JSON.stringify({turn_reactions_pending:processed.length < 4}),
    resolve_turn_poison: id => {
      processed.push(["poison",id]);
      return JSON.stringify(ok(null));
    },
    resolve_turn_wake: id => processed.push(["wake",id]),
  };
  const assets = {questForeground:true,
    beginQuestStep: () => ok({kind:"forced_turn",reactions})};
  const controller = new QuestBattleController(assets,{wave},{
    readiness:() => ({}),
    async waitForForeground() {
      if (!assets.questForeground) processed.push(["foreground"]);
      assets.questForeground = true;
    },
  },{
    async statusRelease(id) {
      assert.equal(assets.questForeground,true);
      processed.push(["release",id]);
      if (id === 1) assets.questForeground = false;
      return ok(null);
    },
  });
  assert.equal((await controller.update({select:false})).value,"forced_turn");
  assert.deepEqual(processed,[
    ["poison",2],["poison",8],["wake",1],["wake",8],
    ["release",1],["foreground"],["release",2],
  ]);
});

test("Quest defeat and retry keep their durable saves through Scene failures", async () => {
  const ok = value => ({ok:true,value});
  let choices;
  let saved = 0;
  let restarted = 0;
  let freed = 0;
  let defeatDisplays = 0;
  let defeatedSaves = 0;
  let resultEntries = 0;
  let retryEntries = 0;
  const wave = {
    evaluate_wave_end: () => JSON.stringify(ok("defeat")),
    free: () => { freed++; },
  };
  const restored = {evaluate_wave_end: () => JSON.stringify(ok("continue"))};
  const storage = {};
  const assets = {
    questForeground:true,
    finalizeQuestDefeat: () => { defeatedSaves++; return ok(null); },
    async retryQuestWave(source, lease) {
      assert.equal(source,wave);
      assert.equal(lease,storage);
      saved++;
      return ok(restored);
    },
    abandonDefeatedQuest: () => assert.fail("A saved retry must not be discarded as the old defeat"),
    activateQuestClock: current => { assert.equal(current,restored); return ok(null); },
    beginQuestStep: () => ok(null),
  };
  const display = {
    readiness:() => ({}),
    defeat: () => {
      if (++defeatDisplays === 1) return {ok:false,error:"defeat display unavailable"};
    },
    waitForForeground: async () => {},
    stageRetry: acquire => async () => {
      assert.equal((await acquire(() => true)).value, restored);
      return ok(null);
    },
    restart: (current, prepared) => {
      assert.equal(current,restored);
      assert.equal(prepared,true);
      if (++restarted === 1) return {ok:false,error:"display unavailable"};
    },
  };
  const controller = new QuestBattleController(assets,{wave,storage},display,{
    defeat(actions) {
      if (++resultEntries === 1) return {ok:false,error:"result Scene unavailable"};
      choices = actions;
      return ok(null);
    },
    retryScene: async (continuation, stage) => {
      assert.equal(typeof stage,"function");
      if (continuation) return continuation("quest/quest_battle");
      if (++retryEntries === 1) return {ok:false,error:"battle Scene unavailable"};
      if (retryEntries !== 2) return ok(null);
      assert.equal((await stage()).ok, true);
      return {...ok({scene:"quest/quest_battle"}),fieldPrepared:true};
    },
    wave: () => assert.fail("A staged retry must keep its prepared field"),
  });
  assert.equal((await controller.update()).error,"defeat display unavailable");
  assert.equal(controller.canRetryWaveEnd,true);
  assert.equal(choices,undefined);
  const resultFailure = await controller.update();
  assert.equal(resultFailure.error,"result Scene unavailable");
  assert.equal(resultFailure.kind,"defeat_scene_pending");
  assert.equal(choices,undefined);
  assert.equal((await controller.update()).value,"defeat");
  assert.equal(defeatDisplays,2);
  assert.equal(controller.canRetryWaveEnd,false);
  const deferred = await choices.retry(async scene => {
    assert.equal(scene,"quest/quest_battle");
    return ok(null);
  });
  assert.equal(deferred.noRoute,true);
  assert.equal(restarted,0);
  assert.equal(saved,1);
  assert.equal((await choices.retry()).error,"battle Scene unavailable");
  assert.equal((await choices.decline()).ok,false);
  assert.equal((await choices.retry()).error,"display unavailable");
  assert.equal((await choices.retry()).ok,true);
  assert.equal((await controller.update({select:false})).ok,true);
  assert.deepEqual([defeatedSaves,saved,freed,restarted],[1,1,1,2]);
});

test("Quest retry keeps the restored Wave when its admission expires during display setup", async () => {
  const ok = value => ({ok:true,value});
  const origin = {scene:"quest/quest_result"};
  const runtime = {active:origin};
  let now = 0;
  let saves = 0;
  let clocks = 0;
  let sceneUnavailable = true;
  let expireAtRestart = true;
  const events = [];
  let choices;
  const runAdmission = questAdmissionLoading({
    runtime, now:() => now,
    schedule(callback, delay) {
      if (delay === 1000) { now += delay; callback(); }
      return 1;
    },
    cancel() {}, setStatus() {}, reportTimeout() {},
    enterScene:scene => ok(runtime.active = {scene}),
  });
  const wave = {evaluate_wave_end:() => JSON.stringify(ok("defeat")), free() {}};
  const controller = new QuestBattleController({
    questForeground:true, finalizeQuestDefeat:() => ok(null),
    async retryQuestWave(previous, _storage, current, beforeAllocation) {
      const prepared = await beforeAllocation(undefined, current, previous);
      if (!prepared.ok) return prepared;
      events.push("allocate and save");
      saves++;
      return ok({});
    },
    activateQuestClock:() => { clocks++; return ok(null); },
  }, {wave, storage:{}}, {
    readiness:() => ({}), defeat() {},
    stageRetry:acquire => () => acquire(() => true, (_plan, current, previous) => {
      assert.equal(previous, wave);
      assert.equal(current(), true);
      events.push("prepare resources");
      return ok(null);
    }),
    restart:() => {
      if (!expireAtRestart) return;
      expireAtRestart = false;
      now += 60_000;
    },
  }, {
    defeat:actions => { choices = actions; return ok(null); },
    retryAdmission:(_transition, current, prepare) =>
      runAdmission({origin:runtime.active, current, prepare}),
    retryScene:async (_transition, stage, admission) => {
      if (sceneUnavailable) return {ok:false, error:"Battle Scene unavailable"};
      assert.equal((await stage()).ok, true);
      now += 1000;
      runtime.active = {scene:"quest/quest_battle"};
      admission.trackBattle(runtime.active);
      return {...ok(runtime.active), fieldPrepared:true};
    },
  });
  assert.equal((await controller.update()).value, "defeat");
  assert.equal((await choices.retry()).error, "Battle Scene unavailable");
  assert.deepEqual(events, []);
  assert.deepEqual([runtime.active.scene, saves, clocks], ["quest/quest_result", 0, 0]);
  sceneUnavailable = false;
  assert.equal((await choices.retry()).code, "QUEST_LOADING_TIMEOUT");
  assert.deepEqual([runtime.active.scene, saves, clocks], ["quest/quest_result", 1, 0]);
  assert.equal((await choices.retry()).ok, true);
  assert.deepEqual([runtime.active.scene, saves, clocks], ["quest/quest_battle", 1, 1]);
  assert.deepEqual(events, ["prepare resources", "allocate and save"]);
});

test("a finalized Quest clear retries only the result Scene and preserves the diagnostic", async () => {
  const runtime = {};
  const resultFailure = {ok:false,error:"result Scene unavailable",code:"SCENE_DATA_MISSING",retryScene:"quest/quest_result"};
  const reward = {quest_id:10, quest_run_id:1, reward_applied:false};
  const receipt = {...reward, reward_applied:true};
  let receives = 0;
  let saves = 0;
  let transitions = 0;
  let finalPresentations = 0;
  let stopped = 0;
  const displayed = [];
  installQuestResults(runtime, {
    async enterQuestScene(name, stage) {
      assert.equal(name,"quest/quest_result");
      assert.equal(stage().canCommit(),true);
      return ++transitions === 1 ? resultFailure : {ok:true};
    },
    rewardView:{
      apply(run, acknowledge, current) {
        assert.equal(run, 1);
        assert.equal(acknowledge, false);
        assert.equal(current(), true);
        assert.equal(transitions, 0);
        receives++;
        return {ok:true, value:receipt};
      },
      show:result => displayed.push(result),
    },
  });
  const controller = new QuestBattleController({
    questForeground:true,
    detachQuestClock() { stopped++; },
    finalizeQuest() { saves++; return {ok:true,value:reward}; },
  }, {wave:{evaluate_wave_end:() => JSON.stringify({ok:true,value:"quest_clear"})}}, {
    readiness:() => ({}),
    clear(outcome) { assert.equal(outcome,"quest_clear"); finalPresentations++; },
    waitForForeground:async () => {},
  }, runtime.questResults);
  runtime.questBattle = controller;
  assert.deepEqual(await controller.update(), {...resultFailure,kind:"reward_scene_pending"});
  assert.equal(controller.canRetryWaveEnd,true);
  assert.deepEqual(displayed,[]);
  assert.deepEqual((await controller.update()).value,{kind:"quest_clear",reward:receipt});
  assert.equal(controller.canRetryWaveEnd,false);
  assert.equal((await controller.update()).value,null);
  assert.deepEqual([saves,receives,transitions,finalPresentations],[1,1,2,1]);
  assert.equal(stopped,1);
  assert.deepEqual(displayed,[receipt]);
});

test("Quest defeat retries home navigation without deleting the checkpoint again", async () => {
  const controls = new Map();
  const panel = {querySelector(selector) {
    const control = {};
    controls.set(selector, control);
    return control;
  }};
  let deletes = 0;
  let transitions = 0;
  const display = new QuestDefeatView(panel, async () =>
    ++transitions === 1 ? {ok:false,error:"home unavailable"} : {ok:true});
  display.show({
    retry: () => assert.fail("Only the decline action was selected"),
    decline: async () => { deletes++; return {ok:true}; },
  });
  const retry = controls.get("#offline-quest-defeat-retry");
  const decline = controls.get("#offline-quest-defeat-decline");
  const alone = await display.close(async allowed => {
    assert.deepEqual(allowed,["quest/quest_select"]);
    assert.equal(deletes,1);
    return {ok:true,value:null};
  });
  assert.equal(alone.ok,true);
  assert.equal(panel.hidden,false);
  await decline.onclick();
  assert.equal(panel.hidden,false);
  assert.equal(retry.disabled,true);
  await decline.onclick();
  assert.equal(panel.hidden,true);
  assert.deepEqual([deletes,transitions],[1,2]);
});

test("Quest reward receipt retries navigation without acknowledging twice", async () => {
  const controls = new Map();
  const panel = {querySelector(selector) {
    const control = {ownerDocument:{createElement:() => ({})},
      replaceChildren(...children) { this.children = children; }};
    controls.set(selector, control);
    return control;
  }};
  let acknowledged = 0;
  let visits = 0;
  const view = new QuestRewardView(panel, id => String(id), async () => ++visits === 1
    ? {ok:false,error:"home unavailable"} : {ok:true},
  async () => [{character_id:13,label:"Fixture / ID 13"}]);
  view.apply = async (run, received) => {
    assert.equal(run,5);
    assert.equal(received,true);
    acknowledged++;
    return {ok:true,value:{reward_receipt_acknowledged:true}};
  };
  view.show({quest_run_id:5,quest_id:9,quest_name:"Fixture Quest",reward_applied:true,episode_summary:{13:{points:125,level:0},14:{points:100,level:0}},recovery_reductions:{
    items:[{item_id:2,reduction:7}],episode:[{character_id:13,reduction:2}],
  }});
  assert.equal(controls.get("#offline-quest-reward-title").textContent,"Fixture Quest");
  assert.equal(controls.get("#offline-quest-reward-reductions").hidden,false);
  assert.deepEqual(controls.get("#offline-quest-reward-reductions-list").children.map(item => item.textContent),
    ["2 −7","Character ID 13 の Episode Pt −2"]);
  const rewardLines = () => controls.get("#offline-quest-reward-items").children.map(item => item.textContent);
  assert.deepEqual(rewardLines(),["Character ID 13 の Episode Pt 125 ／ EpLv 0","Character ID 14 の Episode Pt 100 ／ EpLv 0"]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rewardLines(),["Fixture / ID 13 の Episode Pt 125 ／ EpLv 0","Character ID 14 の Episode Pt 100 ／ EpLv 0"]);
  const button = controls.get("#offline-quest-reward-action");
  const deferred = await view.close(async allowed => {
    assert.deepEqual(allowed,["quest/quest_select"]);
    assert.equal(acknowledged,1);
    return {ok:true,value:null};
  });
  assert.equal(deferred.ok,true);
  assert.equal(panel.hidden,false);
  assert.equal(visits,0);
  await button.onclick();
  assert.equal(panel.hidden,false);
  assert.equal(button.textContent,"クエスト選択へ戻る");
  await button.onclick();
  assert.equal(panel.hidden,true);
  assert.deepEqual([acknowledged,visits],[1,2]);
});

test("Quest battle entry mounts the confirmed Quest on entry and each Wave restart", async () => {
  const calls = [];
  let active = {scene:"user/home"};
  let replaceSceneDuringMount = false;
  const ok = value => ({ok:true,value});
  const prepare = questBattleEntry({
    scene:"fixture_battle",
    enterScene: async name => { active = {scene:name}; calls.push(name); return ok(null); },
    currentScene: () => active,
    mount: async (quest, wave) => {
      calls.push([quest,wave.wave_index()]);
      if (replaceSceneDuringMount) active = {...active};
      return ok(null);
    },
    display:{restart: wave => { calls.push(wave.wave_index()); return ok(null); },
      readiness:() => ({action_idle:true,effects_idle:true,living_units_idle:true})},
    fieldReadiness: () => ({action_idle:true,effects_idle:false,living_units_idle:true}),
  });
  const first = {quest_id:() => 9, wave_index:() => 1};
  const next = {...first,wave_index:() => 2};
  const entered = await prepare({wave:first},() => true);
  assert.equal(entered.ok,true);
  assert.equal(entered.value.readiness().effects_idle,false);
  assert.equal((await entered.value.restart(next)).ok,true);
  active = {scene:"user/home"};
  assert.equal((await entered.value.restart(next)).ok,false);
  assert.deepEqual(calls,["fixture_battle",[9,1],[9,2],2]);
  replaceSceneDuringMount = true;
  assert.equal((await prepare({wave:first},() => true)).ok,false);
});

test("Quest entry checks the battle Scene and leaves result Scene failures to result recovery", async () => {
  const visited = [];
  const runtime = {active:{scene:"user/home"}};
  let battleReady = true;
  const enter = installOfflineQuestEntry(runtime, {
    current:() => true, getHomeVisit:() => 1, getGeneration:() => 7,
    getBattleEntry:() => () => assert.fail("Battle preparation must wait for acquisition"),
    checkReady:async (name, generation) => {
      visited.push([name, generation]);
      return battleReady && name === "quest/quest_battle" ? {ok:true} : {ok:false,error:"Scene unavailable"};
    },
  });
  const acquisitionFailure = {ok:false,error:"No resumable Quest"};
  assert.equal(await enter(async () => acquisitionFailure, 1), acquisitionFailure);
  assert.deepEqual(visited, [["quest/quest_battle", 7]]);
  battleReady = false;
  const blocked = await enter(() => assert.fail("An unavailable battle Scene must not acquire a run"), 1);
  assert.equal(blocked.error, "quest_battle — Scene unavailable");
});

test("Quest entry releases its lease if scene preparation fails", async () => {
  const ok = value => ({ok:true,value});
  const calls = [];
  const session = {
    wave:{free: () => calls.push("free")},
    storage:{release: async () => calls.push("release")},
  };
  const entry = {
    acquire: async () => ok(session),
    prepare: async (_session, current, onFailure) => {
      assert.equal(current(),true);
      onFailure(async () => { calls.push("restore scene"); return ok(null); });
      return {ok:false,error:"Scene unavailable"};
    },
    canEnter: () => true,
    current: () => true,
    activateClock: () => { calls.push("activate"); return ok(null); },
    attach: () => { calls.push("attach"); return "controller"; },
    detachClock: () => calls.push("detach"),
  };
  const stale = await enterQuestSession({...entry, canEnter: () => false,
    acquire: () => assert.fail("Obsolete Quest entry must not acquire a run")});
  assert.equal(stale.ok,false);
  const unconfigured = await enterQuestSession({...entry, prepare:null,
    acquire:() => assert.fail("Missing battle configuration must not acquire a run")});
  assert.equal(unconfigured.code,"QUEST_BATTLE_SCENE_NOT_CONFIGURED");
  assert.deepEqual(calls,[]);
  assert.equal((await enterQuestSession(entry)).ok,false);
  assert.deepEqual(calls,["detach","free","release","restore scene"]);
  calls.length = 0;
  const release = session.storage.release;
  session.storage.release = async () => { await release(); throw new Error("lease release failed"); };
  const failed = await enterQuestSession(entry);
  assert.equal(failed.error,"Scene unavailable");
  assert.match(failed.questCleanupError,/lease release failed/);
  assert.deepEqual(calls,["detach","free","release"]);
  session.storage.release = release;
  calls.length = 0;
  const deferred = await enterQuestSession({...entry,
    prepare:async () => ({...ok(null),noRoute:true})});
  assert.deepEqual(deferred,ok(null));
  assert.deepEqual(calls,["detach","free","release"]);
  calls.length = 0;
  entry.prepare = async () => ok({});
  assert.equal((await enterQuestSession(entry)).value,"controller");
  assert.deepEqual(calls,["activate","attach"]);
});

test("a Quest admission accepts only one acquisition even while it is pending", async () => {
  const session = {wave:{},storage:{}};
  const prepare = async acquire => {
    const pending = acquire();
    assert.equal((await acquire()).ok,false);
    assert.deepEqual(await pending,{ok:true,value:session});
    return {ok:true,value:{}};
  };
  prepare.supportsDeferredAcquisition = true;
  let acquisitions = 0;
  const result = await enterQuestSession({prepare,deferAcquisition:true,
    acquire:async () => { acquisitions++; return {ok:true,value:session}; },
    current:() => true,canEnter:() => true,activateClock:() => ({ok:true}),
    attach:() => "controller"});
  assert.equal(result.value,"controller");
  assert.equal(acquisitions,1);
});

test("Quest returns from the committed battle Scene when admission fails before combat", async () => {
  for (const failure of ["clock", "expired", "publish"]) await checkCommittedQuestEntry(failure);
});

async function checkCommittedQuestEntry(failure) {
  const ok = value => ({ok:true,value});
  const origin = {scene:"quest/quest_select"};
  let active = origin;
  let now = 0;
  const calls = [];
  const enterScene = async (scene, _authorization, stage) => {
    const target = {scene};
    if (stage) {
      const staged = await stage(target, () => true);
      if (!staged.ok) return staged;
      assert.equal(staged.canCommit?.() ?? stage.beforeDrawDeadline?.(), true);
    }
    active = target;
    calls.push(scene);
    if (scene === "quest/quest_select" || (failure === "expired" && scene === "quest/quest_battle")) now = 60_000;
    if (failure === "publish" && scene === "quest/quest_battle")
      return {ok:false,error:"Field publication failed"};
    return ok(target);
  };
  const session = {
    wave:{wave_index:() => 1, free:() => calls.push("free")},
    storage:{release:() => calls.push("release")},
  };
  const run = questAdmissionLoading({runtime:{get active() { return active; }},
    enterScene:(name, stage) => enterScene(name, undefined, stage),
    now:() => now, schedule(callback, delay) { if (delay === 1000) { now += delay; callback(); } },
    cancel() {}, setStatus() {}, reportTimeout() {},
  });
  const result = await run({origin, current:() => true, prepare:admission => enterQuestSession({
    acquire:() => ok(session), current:() => true, canEnter:() => true, deferAcquisition:true,
    prepare:questBattleEntry({scene:"quest/quest_battle", enterScene, currentScene:() => active,
      stageField:() => ok(null)}),
    admission,
    activateClock:() => {
      assert.equal(failure, "clock", "Failed admission must not start the clock");
      return {ok:false,error:"Clock unavailable"};
    },
    detachClock() {},
    attach:() => assert.fail("Battle must not start"),
  })});
  if (failure === "expired") assert.equal(result.code, "QUEST_LOADING_TIMEOUT");
  else assert.equal(result.error, {clock:"Clock unavailable", publish:"Field publication failed"}[failure]);
  assert.equal(result.savedWaveIndex, 1);
  assert.equal(result.sceneRestored, true);
  assert.equal(active.scene, origin.scene);
  assert.deepEqual(calls, ["loading", "quest/quest_battle", "free", "release", "quest/quest_select"]);
}

test("new Quest acquires its Run only after battle Scene preparation and keeps a saved Wave on display failure", async () => {
  const calls = [];
  const success = value => ({ok:true,value});
  let rejectScene = true;
  let rejectField = true;
  let active = {scene:"quest/quest_select"};
  const plan = {questId:1};
  const resources = {dispose:() => calls.push("dispose resources")};
  const prepare = questBattleEntry({
    scene:"quest/quest_battle", currentScene:() => active, display:{},
    async enterScene(name, _authorization, stage) {
      calls.push("prepare scene");
      if (rejectScene) return {ok:false,error:"BGM preparation failed"};
      const staged = await stage({}, () => true);
      if (!staged.ok) return staged;
      active = {scene:name};
      calls.push("commit scene");
      return success(active);
    },
    prepareResources(wave, current, _admission, candidates) {
      assert.equal(wave, null);
      assert.equal(current(), true);
      assert.equal(candidates, plan);
      calls.push("prepare resources");
      return success(resources);
    },
    stageField(_wave, _target, _current, candidate) {
      assert.equal(candidate, resources);
      calls.push("prepare field");
      return rejectField ? {ok:false,error:"field failed"} : success(null);
    },
  });
  const attempt = () => enterQuestSession({
    deferAcquisition:true, prepare, canEnter:() => active.scene === "quest/quest_select", current:() => true,
    admission:{origin:active, valid:() => true, setStage() {}, waitMinimum:async () => {}},
    acquire:async (current, _admission, beforeAllocation) => {
      const prepared = await beforeAllocation(plan, current);
      assert.equal(prepared.ok, true);
      calls.push("allocate and save Wave");
      return success({wave:{wave_index:() => 1, free:() => calls.push("free")},
        storage:{release:async () => calls.push("release")}});
    },
    detachClock:() => calls.push("detach"), activateClock:() => success(null), attach:() => "attached",
  });
  assert.equal((await attempt()).error,"BGM preparation failed");
  assert.deepEqual(calls,["prepare scene"]);
  calls.length = 0;
  rejectScene = false;
  assert.equal((await attempt()).savedWaveIndex,1);
  assert.deepEqual(calls,["prepare scene","prepare resources","allocate and save Wave","prepare field",
    "dispose resources","detach","free","release"]);
  calls.length = 0;
  rejectField = false;
  assert.equal((await attempt()).value,"attached");
  assert.deepEqual(calls,["prepare scene","prepare resources","allocate and save Wave","prepare field","commit scene"]);
});

test("staged Quest admission leaves critical asset validation to the committing Scene", async () => {
  const origin = {scene:"quest/quest_select"};
  const runtime = {active:origin};
  const failed = {ok:false, error:"Battle Scene BGM unavailable"};
  const prepare = Object.assign(acquire => {
    assert.equal(typeof acquire, "function");
    return failed;
  }, {supportsDeferredAcquisition:true});
  const enter = installOfflineQuestEntry(runtime, {
    partyView:{editing:false}, current:() => true, getHomeVisit:() => 1,
    getGeneration:() => 1, getBattleEntry:() => prepare,
    checkReady:() => assert.fail("Staged entry must not decode a second copy before the transition"),
    runAdmission:({prepare}) => prepare({origin,valid:() => true}),
  });
  assert.deepEqual(await enter(() => assert.fail("Scene failure must precede acquisition"), 1), failed);
});

test("Quest admission rejects a selection if the catalog changes during Scene readiness", async () => {
  const gameAssets = {questCatalogRevision:"chosen"};
  const runtime = {gameAssets, active:{scene:"quest/quest_select"}};
  let party = {ok:true, value:{}};
  runtime.questParty = {snapshot:() => party};
  const reports = [];
  let readinessChecks = 0;
  const prepare = Object.assign(() => assert.fail("Obsolete selection must not prepare a battle"), {
    supportsDeferredAcquisition:true,
  });
  installOfflineQuestEntry(runtime, {
    partyView:{editing:false}, current:() => true, getHomeVisit:() => null,
    getGeneration:() => 1, getBattleEntry:() => prepare, questPartyMessages:{}, sceneErrors:{},
    checkReady:async () => {
      readinessChecks++;
      gameAssets.questCatalogRevision = "current";
      return {ok:true};
    },
    showError:detail => reports.push(detail),
  });
  const result = await runtime.startOfflineQuest(9, "chosen");
  assert.equal(result.ok,false);
  assert.match(result.error,/開始操作が更新されました/);
  assert.deepEqual(reports,[result.error]);
  party = {ok:false, code:"QUEST_PARTY_NOT_CONFIGURED", error:"Save the Quest party first"};
  const missing = await runtime.startOfflineQuest(9, "current", () => assert.fail("Missing party must not open loading"));
  assert.equal(missing.code, "QUEST_PARTY_NOT_CONFIGURED");
  assert.equal(readinessChecks, 1);

  const summerMidnight = new Date("2026-07-06T04:00:00Z");
  assert.equal(questWeekday(summerMidnight, () => "America/New_York"), 1);
  assert.equal(questWeekday(new Date(summerMidnight.getTime() - 1), () => "America/New_York"), 0);
  const tokyoMidnight = new Date("2026-07-05T15:00:00Z");
  assert.equal(questWeekday(tokyoMidnight, () => "invalid/timezone"), 1);
  assert.equal(questWeekday(new Date(tokyoMidnight.getTime() - 1), () => undefined), 0);
  assert.equal(questWeekday(tokyoMidnight, () => "UTC"), 0);
  const validParty = {party_id:4,party_name:"Fixture",formation_id:3,members:[]};
  const sortieParties = [{...validParty,eligible:true}, {party_id:9,eligible:false}];
  const select = {scene:"quest/quest_select"};
  runtime.active = select;
  const events = [];
  let weekdayAvailable = true;
  let storyUnlocked = true;
  const saveGeneration = 11;
  const storage = {saveGeneration,recoveryState:async () => ({ok:true,value:{kind:"home"}}),
    checkNewAdmission:async (_questId, _partyId, checkProgress) => {
      const progress = checkProgress?.({storyUnlocked});
      if (progress && !progress.ok) return progress;
      return weekdayAvailable ? {ok:true,value:4}
        : {ok:false,code:"QUEST_DAILY_UNAVAILABLE",error:"Wrong weekday"};
    },
    release:async () => { events.push("released"); }};
  const revision = 7;
  const settingsRevision = 3;
  let currentSettingsRevision = settingsRevision;
  runtime.questParty.readPlacementForSortie = async (generation, id, expected, options) => {
    assert.equal(generation,saveGeneration);
    if (id === undefined) {
      assert.equal(options?.questId,options === undefined ? undefined : 9);
      events.push(options === undefined ? "return checked with held lease" : "collection checked");
      return {ok:true,value:{collection:{revision,parties:[validParty,{party_id:9}]},available_ids:[4,9],eligible_ids:[4],
        owned_unit_settings_revision:settingsRevision,sortie_parties:sortieParties}};
    }
    assert.equal(options.questId,9);
    events.push(options.assetStorageLocked ? "party rechecked with asset lock" : "party rechecked");
    assert.equal(id,4);
    assert.deepEqual(expected,{party_revision:revision,owned_unit_settings_revision:settingsRevision});
    if (currentSettingsRevision !== expected.owned_unit_settings_revision)
      return {ok:false,error:"Equipment changed"};
    return {ok:true,value:{formation_id:3,members:[],revision}};
  };
  gameAssets.questRoutes = () => ({ok:true,value:{"exact route":9}});
  gameAssets.checkStoryQuestProgress = state => state.storyUnlocked ? {ok:true}
    : {ok:false,code:"QUEST_STORY_PREDECESSOR_UNCLEARED",error:"Predecessor is uncleared"};
  gameAssets.questReady = id => { assert.equal(id,9); return {ok:true}; };
  gameAssets.startQuestWave = async (id, read, options) => {
    assert.equal(id,9);
    assert.equal(options.selectionStorage,storage);
    assert.deepEqual(await read(),{ok:true,value:{party_snapshot:{formation_id:3,members:[]},party_revision:7,partyId:4,settings:{}}});
    assert.equal((await options.verifyParty(revision)).ok,true);
    events.push("battle got lease");
    return {ok:true,value:{wave:{},storage}};
  };
  gameAssets.activateQuestClock = () => ({ok:true});
  runtime.questPresentation = {ensureWave:() => ({ok:true})};
  runtime.attachQuestBattle = session => session;
  let homeReady = false;
  installOfflineQuestEntry(runtime, {
    partyView:{editing:false}, current:() => true, getHomeVisit:() => null, getGeneration:() => 1,
    readStartSettings:async () => ({}), acquireSelection:async () => { events.push("leased"); return {ok:true,value:storage}; },
    getBattleEntry:() => Object.assign(async acquire => {
      const result = await acquire();
      return result.ok ? {ok:true,value:{}} : result;
    }, {supportsDeferredAcquisition:true}),
    runAdmission:({origin,prepare}) => prepare({origin,valid:() => true}),
    returnSortieHome:async () => {
      if (!homeReady) return {ok:false,error:"Home unavailable"};
      runtime.active = {scene:"user/home"};
      return {ok:true,value:runtime.active};
    },
    openQuestStartupRecovery:() => { events.push("startup recovery"); return {ok:true,value:null}; },
    questPartyMessages:{}, sceneErrors:{}, showError:() => {},
  });
  const open = async context => {
    assert.deepEqual(context,{questId:9,selectedPartyId:4,parties:sortieParties});
    runtime.active = {scene:"select_party"};
    events.push("selection opened");
    return {ok:true};
  };
  assert.equal((await runtime.prepareOfflineQuestSortie("exact",open)).ok,false);
  assert.equal((await runtime.prepareOfflineQuestSortie("exact route", async () => ({ok:false,error:"Scene unavailable"}))).ok,false);
  const cancelled = await runtime.prepareOfflineQuestSortie("exact route",open);
  assert.equal(cancelled.ok,true);
  assert.equal((await cancelled.value.cancel(async () => {
    assert.equal((await runtime.readSortieReturnPlacement()).ok,true);
    assert.equal(events.includes("released",3),false);
    return {ok:false,error:"Return failed"};
  })).ok,false);
  assert.equal(runtime.readSortieReturnPlacement,undefined);
  assert.equal((await cancelled.value.cancel(async () => {
    assert.equal((await runtime.readSortieReturnPlacement()).ok,true);
    runtime.active = select;
    return {ok:true,value:{}};
  })).ok,true);
  assert.equal(runtime.readSortieReturnPlacement,undefined);
  const fallbackEventStart = events.length;
  storyUnlocked = false;
  assert.equal((await runtime.prepareOfflineQuestSortie("exact route",open)).code,"QUEST_STORY_PREDECESSOR_UNCLEARED");
  assert.deepEqual(events.splice(fallbackEventStart),["leased","released"]);
  storyUnlocked = true;
  const invalidFrame = await runtime.prepareOfflineQuestSortie("exact route",open);
  assert.equal((await invalidFrame.value.returnHome()).ok,false);
  const expired = await invalidFrame.value.cancel(async () => ({ok:false,code:"SCENE_RETURN_FRAME_EXPIRED"}));
  assert.equal(expired.canReturnHome,true);
  assert.equal((await invalidFrame.value.start(4)).ok,false);
  assert.equal((await invalidFrame.value.returnHome()).canUseStartupRecovery,true);
  assert.deepEqual(events.slice(fallbackEventStart),["leased","collection checked","selection opened"]);
  homeReady = true;
  assert.equal((await invalidFrame.value.returnHome()).ok,true);
  assert.deepEqual(events.splice(fallbackEventStart),["leased","collection checked","selection opened","released"]);
  runtime.active = select;
  homeReady = false;
  const startupFallback = await runtime.prepareOfflineQuestSortie("exact route",open);
  assert.equal((await startupFallback.value.openStartupRecovery()).ok,false);
  await startupFallback.value.cancel(async () => ({ok:false,code:"QUEST_ROUTE_DICTIONARY_UNAVAILABLE"}));
  assert.equal((await startupFallback.value.returnHome()).canUseStartupRecovery,true);
  assert.equal((await startupFallback.value.openStartupRecovery()).ok,true);
  assert.deepEqual(events.splice(fallbackEventStart),["leased","collection checked","selection opened","released","startup recovery"]);
  runtime.active = select;
  const expiredDay = await runtime.prepareOfflineQuestSortie("exact route",open);
  weekdayAvailable = false;
  const blockedDay = await expiredDay.value.start(4);
  assert.equal(blockedDay.code,"QUEST_DAILY_UNAVAILABLE");
  assert.ok(blockedDay.userMessage.includes(blockedDay.error));
  weekdayAvailable = true;
  assert.deepEqual(await expiredDay.value.start(4),blockedDay);
  assert.equal((await expiredDay.value.cancel(async () => {
    runtime.active = select;
    return {ok:true,value:{}};
  })).ok,true);
  assert.deepEqual(events.splice(fallbackEventStart),["leased","collection checked","selection opened","released"]);
  const candidate = {character_id:1001, player_name:"Fixture helper", skill_allowed:false};
  const assist = await runtime.prepareOfflineAssistSortie("exact route", async context => {
    assert.deepEqual(context,{questId:9,selectedPartyId:4,parties:sortieParties});
    assert.deepEqual(events.slice(fallbackEventStart),["leased","collection checked"]);
    runtime.active = {scene:"quest/assist_select"};
    return {ok:true,value:{candidates:[candidate]}};
  });
  assert.equal(assist.ok,true);
  assert.equal((await assist.value.startSelected()).ok,false);
  assert.equal((await assist.value.chooseHelper(1, () => assert.fail("Invalid helper must not open party selection"))).ok,false);
  assert.equal((await assist.value.chooseHelper(0, async () => ({ok:false,error:"Party Scene unavailable"}))).ok,false);
  assert.equal(assist.value.helper,null);
  assert.equal((await assist.value.chooseHelper(0, async () => {
    runtime.active = {scene:"select_party"};
    return {ok:true,value:{}};
  })).ok,true);
  assert.deepEqual(assist.value.helper,candidate);
  assert.equal((await assist.value.startSelected()).code,"QUEST_HELPER_BLOCKED_SPEC");
  assert.equal((await assist.value.cancel(async () => {
    runtime.active = select;
    return {ok:true,value:{}};
  })).ok,true);
  assert.deepEqual(events.splice(fallbackEventStart),["leased","collection checked","released"]);
  const selected = await runtime.prepareOfflineQuestSortie("exact route",open);
  assert.equal(selected.ok,true);
  assert.equal((await selected.value.start(9)).ok,false);
  storyUnlocked = false;
  assert.equal((await selected.value.start(4)).code,"QUEST_STORY_PREDECESSOR_UNCLEARED");
  storyUnlocked = true;
  currentSettingsRevision++;
  assert.equal((await selected.value.start(4)).ok,false);
  currentSettingsRevision = settingsRevision;
  assert.equal((await selected.value.start(4)).ok,true);
  assert.equal((await selected.value.start(4)).ok,false);
  await runtime.disposeOfflineQuestSortie();
  assert.deepEqual(events,["leased","collection checked","released","leased","collection checked","selection opened",
    "return checked with held lease","return checked with held lease","released","leased","collection checked",
    "selection opened","party rechecked","party rechecked","party rechecked with asset lock","battle got lease"]);
});

test("Quest recovery returns through the title only after the saved state can be checked", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => previous ? Object.defineProperty(globalThis, "document", previous) : delete globalThis.document);
  const controls = new Map(["#quest-wave-retry", "#quest-wave-recover", "#quest-wave-status", "#error"]
    .map(selector => [selector, {hidden:true}]));
  Object.defineProperty(globalThis, "document", {configurable:true,
    value:{querySelector:selector => controls.get(selector)}});
  const events = [];
  const recoveryFailures = [];
  let readable = false;
  let homeReady = false;
  let savedState = {kind:"resume_confirmation",wave_index:3};
  const runtime = {active:{scene:"quest/quest_battle"}, async returnForQuestRecovery(name) {
    events.push(name);
    return {ok:homeReady};
  }};
  const failure = {ok:false, error:"Storage unavailable", exception:new Error("Storage unavailable"),
    path:"./.cache/quest.json"};
  const lifecycle = installQuestBattleLifecycle(runtime, (_detail, _message, _code, resolved) => {
    events.push("error");
    recoveryFailures.push(resolved);
  }, {
    async readRecovery() { events.push("read"); return readable ? {ok:true,value:savedState} : failure; },
  });
  const enter = installOfflineQuestEntry(runtime, {});
  const attemptEntry = () => enter(() => assert.fail("Unverified recovery must block Quest admission"), 1);
  const recover = controls.get("#quest-wave-recover");
  runtime.offerQuestEntryRecovery({savedWaveIndex:1, questCleanupError:"lease unconfirmed"});
  assert.equal(recover.hidden,true);
  assert.equal(runtime.questRecoveryReadOnly(),true);
  await recover.onclick();
  assert.deepEqual(events,[]);
  runtime.offerQuestEntryRecovery({code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED"});
  assert.equal(recover.hidden,false);
  assert.equal(runtime.questRecoveryReadOnly(),false);
  assert.match((await attemptEntry()).userMessage, /復旧案内/);
  assert.match(controls.get("#quest-wave-status").textContent, /確定結果を確認できません/);
  await recover.onclick();
  assert.deepEqual(events,["read","error"]);
  assert.equal(recoveryFailures[0], failure);
  assert.equal((await attemptEntry()).ok,false);
  readable = true;
  await recover.onclick();
  assert.deepEqual(events,["read","error","read","title","error"]);
  assert.match(controls.get("#quest-wave-status").textContent, /Wave 3 の再開データを確認しました/);
  homeReady = true;
  await recover.onclick();
  assert.equal(recover.hidden,true);
  assert.equal(runtime.questEntryRecoveryPending(),false);
  runtime.gameAssets = {questForeground:true, detachQuestClock() { events.push("detach"); }};
  assert.equal(lifecycle.stopForPresentationFailure(), false);
  runtime.attachQuestBattle({wave:{wave_index:() => 2, free() { events.push("free"); }},
    storage:{async release() { events.push("release"); }}}, {});
  events.length = 0;
  assert.equal(lifecycle.stopForPresentationFailure(), true);
  lifecycle.advance();
  assert.equal(lifecycle.questInputAvailable(), false);
  assert.equal(recover.hidden, false);
  assert.match(controls.get("#quest-wave-status").textContent, /Wave 2/);
  assert.deepEqual(events, ["detach","free"]);
  await recover.onclick();
  assert.deepEqual(events, ["detach","free","release","read","title"]);
  savedState = {kind:"reward"};
  runtime.offerQuestEntryRecovery({savedWaveIndex:3});
  await recover.onclick();
  assert.deepEqual(events.slice(-2), ["read","user/home"]);
  savedState = {kind:"resume_confirmation",wave_index:3};
  runtime.attachQuestBattle({wave:{wave_index:() => 2, free() {}},
    storage:{async release() { events.push("release failed"); throw new Error("lease unconfirmed"); }}}, {});
  assert.equal(lifecycle.stopForPresentationFailure(), true);
  events.length = 0;
  await recover.onclick();
  await recover.onclick();
  assert.deepEqual(events, ["release failed", "error"]);
  assert.equal(recover.hidden, true);
  assert.equal(runtime.questRecoveryReadOnly(),true);
  assert.match(controls.get("#quest-wave-status").textContent, /実行権の解放を確認できません/);
  runtime.attachQuestBattle({wave:{wave_index:() => 1, free() {}},
    storage:{async release() { events.push("release"); }}}, {});
  assert.equal(runtime.questRecoveryReadOnly(),false);
  assert.equal(controls.get("#quest-wave-status").hidden,true);
  assert.equal(lifecycle.stopForPresentationFailure(),true);
  let markTransition;
  const transitioning = new Promise(resolve => { markTransition = resolve; });
  let failTransition;
  runtime.returnForQuestRecovery = () => {
    markTransition();
    return new Promise(resolve => { failTransition = resolve; });
  };
  events.length = 0;
  const recovery = recover.onclick();
  await transitioning;
  runtime.active = {scene:"title"};
  failTransition({ok:false,error:"Obsolete transition"});
  await recovery;
  assert.deepEqual(events,["release","read"]);
  lifecycle.disposeRetry();
});

test("Home Quest recovery ignores obsolete checkpoint verification", async () => {
  const reports = [];
  const checks = [];
  const runtime = {gameAssets:{verifyQuestCheckpoint:() => new Promise(resolve => checks.push(resolve))}};
  const recovery = createQuestRecovery(runtime, {
    current:() => true, getHomeVisit:() => 1, showQuestRecovery:result => reports.push(result),
    readRecovery:async () => ({ok:true,value:{kind:"resume_confirmation",checkpoint:"saved"},checkpointDigest:"digest"}),
  });
  assert.equal(await recovery.restoreQuest(),true);
  const older = recovery.verifyQuestResume();
  const latest = recovery.verifyQuestResume();
  checks.pop()({ok:true,value:{wave_index:3}});
  await latest;
  checks.pop()({ok:false,kind:"corrupt"});
  await older;
  assert.deepEqual(reports,[null,{kind:"resume_verified",waveIndex:3,checkpointDigest:"digest"}]);
});

test("Home Quest recovery retries a busy lease without offering deletion", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => previous ? Object.defineProperty(globalThis, "document", previous) : delete globalThis.document);
  Object.defineProperty(globalThis, "document", {configurable:true, value:{querySelector:() => ({})}});
  const runtime = {};
  const options = {current:() => true, getHomeVisit:() => 1, getBattleEntry:() => null,
    questRecoveryPanel:{}, questRecoveryStatus:{}, questRecoveryRetry:{},
    questRecoveryDelete:{}, questResume:{}, isBusy:() => false};
  const showQuestRecovery = createQuestRecoveryUI(runtime, options);
  let busy = true;
  const preparations = [];
  const recovery = createQuestRecovery(runtime, {...options, showQuestRecovery,
    showError:() => assert.fail("Lease contention should show the recovery action"),
    readRecovery:async () => busy ? {ok:false, code:"STORAGE_BUSY"} : {ok:true,value:{kind:"home"}},
  });
  installQuestRecoveryActions(runtime, {...options, ...recovery, showQuestRecovery,
    prepareGameData:async redownload => { preparations.push(redownload); }});
  assert.equal(await recovery.restoreQuest(), false);
  assert.equal(options.questRecoveryPanel.hidden, false);
  assert.equal(options.questRecoveryRetry.hidden, false);
  assert.equal(options.questRecoveryDelete.hidden, true);
  assert.match(options.questRecoveryStatus.textContent, /ほかのタブ/);
  busy = false;
  await options.questRecoveryRetry.onclick();
  assert.equal(options.questRecoveryPanel.hidden, true);
  assert.deepEqual(preparations, [false]);
});

test("Home Quest recovery repairs a missing result Scene before reopening a saved reward", async () => {
  const pending = {kind:"reward_scene_pending", retryScene:"quest/quest_result"};
  const runtime = {questRecovery:pending};
  const retry = {};
  const calls = [];
  let visit = 1;
  let repaired = {ok:true};
  installQuestRecoveryActions(runtime, {
    current:() => true, getHomeVisit:() => visit, getBattleEntry:() => null,
    questRecoveryRetry:retry, questRecoveryDelete:{}, questResume:{}, questRecoveryStatus:{},
    repairResultScene:async () => { calls.push("repair"); return repaired; },
    showQuestRecovery:result => { runtime.questRecovery = result; },
    restoreQuest:async () => { calls.push("restore"); return true; },
    prepareGameData:async (...args) => { calls.push(args); },
  });
  await retry.onclick();
  assert.deepEqual(calls, ["repair", "restore"]);
  repaired = {ok:false, kind:"invalid_published_data", error:"Invalid result Scene",
    path:"assets/scene/quest/quest_result.json", diagnostic:"scene version or name mismatch"};
  await retry.onclick();
  await retry.onclick();
  assert.deepEqual(calls, ["repair", "restore", "repair"]);
  assert.equal(runtime.questRecovery.resultDownloadInvalid, true);
  assert.equal(runtime.questRecovery.resultDownloadFailure,repaired);
  visit = 0;
  await retry.onclick();
  assert.equal(calls.length, 3);
  visit = 2;
  runtime.questRecovery = {kind:"missing",path:"./assets/quest/7.json"};
  await retry.onclick();
  assert.deepEqual(calls.slice(-2), ["restore", [true,undefined,["quest_json"]]]);
});

test("Home Quest resume keeps the admission timeout reason after returning to Home", async () => {
  const runtime = {questRecovery:{kind:"resume_verified", checkpointDigest:"checkpoint"}};
  const resume = {};
  const errors = [];
  const timeoutDetail = {stage:"character_resources", elapsed_ms:60_000, timeout_ms:60_000, origin_scene:"user/home"};
  const userMessage = "クエストの準備が時間内に終わりませんでした。";
  installQuestRecoveryActions(runtime, {
    current:() => true, getHomeVisit:() => 1, getBattleEntry:() => ({}),
    questRecoveryRetry:{}, questRecoveryDelete:{}, questResume:resume, questRecoveryStatus:{},
    enterQuest:async () => ({ok:false, code:"QUEST_LOADING_TIMEOUT", sceneRestored:true,
      error:userMessage, userMessage, timeoutDetail}),
    showError:(...args) => errors.push(args),
  });
  await resume.onclick();
  assert.deepEqual(errors, [[timeoutDetail, userMessage, "QUEST_LOADING_TIMEOUT"]]);
});

test("Quest Wave setup applies the saved side and primary cell once per individual", () => {
  const view = new QuestPresentation();
  const roster = [
    {instance_id:1, formation_slot:5, occupied_slots:[5], ally:true,
      conditions:{hp:1,maxHp:10,statuses:[],incapacitated:false,defenseWait:false}},
    {instance_id:2, formation_slot:5, occupied_slots:[4,5], ally:false,
      conditions:{hp:0,maxHp:10,statuses:[],incapacitated:true,defenseWait:false}},
  ];
  let index = 1;
  let reads = 0;
  const wave = {wave_index: () => index, presentation_roster: () => {
    reads++;
    return JSON.stringify(roster);
  }};
  assert.equal(view.ensureWave(wave).ok,true);
  assert.equal(view.ensureWave(wave).ok,true);
  assert.equal(reads,1);
  index++;
  assert.equal(view.ensureWave(wave).ok,true);
  view.clear();
  assert.equal(view.ensureWave(wave).ok,true);
  assert.equal(reads,3);
  assert.deepEqual(view.character(1).value.current,{x:100,y:-190});
  assert.equal(view.character(1).value.display.name,"flatline");
  assert.deepEqual(view.character(2).value.current,{x:-288,y:4});
  assert.equal(view.character(2).value.display.visible,false);
  const scene = {};
  const layout = {parent_matrix:[1,0,0,-1,0,720], origin:{x:0,y:0}, size, layer:1};
  const actors = roster.map(actor => ({...actor,state:0}));
  const image = {};
  const localNodes = () => [{image, matrix:[1,0,0,1,0,0]}];
  assert.equal(view.prepareField(actors, layout).ok, true);
  const expectedField = view.fieldNodes(actors, layout, localNodes);
  assert.deepEqual(view.preparedFieldNodes(localNodes), expectedField);
  assert.equal(view.prepareInitialField(JSON.stringify(roster), layout).ok, true);
  assert.deepEqual(view.preparedFieldNodes(localNodes), expectedField);
  const renderer = {setQuestField(active, layer, nodes) {
    assert.equal(active,scene);
    assert.equal(layer,1);
    assert.deepEqual(nodes,[{image,ref:"quest.1.0",matrix:[0.8,0,0,-0.8,748,534],interactive:false}]);
    return {ok:true};
  }};
  assert.equal(view.renderField(renderer,scene,actors,layout,id => {
    assert.equal(id,1);
    return [{image,matrix:[1,0,0,1,10,20]}];
  }).ok,true);
  assert.equal(view.initializeWave({presentation_roster:() => JSON.stringify([roster[0],roster[0]])}).ok,false);
  assert.equal(view.character(2).ok,true);
  const before = view.character(1).value.current;
  view.advance(0);
  assert.equal(view.beginRetirement([1]).ok,true);
  assert.equal(view.retirementPending(),true);
  view.advance(125);
  assert.equal(view.fieldModels(actors,layout).value[0].alpha,0.5);
  assert.deepEqual(view.character(1).value.current,before);
  view.setForeground(false);
  view.advance(1125);
  assert.equal(view.fieldModels(actors,layout).value[0].alpha,0.5);
  view.setForeground(true);
  view.advance(1125);
  view.advance(1250);
  assert.equal(view.retirementPending(),false);
  assert.deepEqual(view.fieldModels(actors,layout).value,[]);
  assert.equal(view.beginRetirement([1]).ok,true);
  assert.equal(view.retirementPending(),false);
});

test("Disposing a Quest rejects late hits and releases its lease before the old animation ends", async () => {
  const ok = value => ({ok:true,value});
  let finishAnimation;
  let lateHit;
  const calls = [];
  const wave = {
    evaluate_wave_end: () => JSON.stringify(ok("continue")),
    complete_normal_action: () => assert.fail("Disposed action must not advance the turn"),
    free: () => calls.push("free"),
  };
  const assets = {
    questForeground:true,
    beginQuestStep: () => ok({kind:"normal"}),
    prepareQuestNormalTargets: () => ok({targets:[]}),
    applyQuestNormalHit: () => assert.fail("Disposed action must not resolve a hit"),
    detachQuestClock: () => calls.push("detach"),
  };
  const storage = {release: async () => calls.push("release")};
  const display = {
    readiness: () => ({}),
    normal: (_step,_targets,hit) => {
      lateHit = hit;
      return new Promise(resolve => { finishAnimation = resolve; });
    },
  };
  const controller = new QuestBattleController(assets,{wave,storage},display);
  const updating = controller.update({select:false});
  await controller.dispose();
  assert.equal(lateHit(0).ok,false);
  assert.deepEqual(calls,["detach","release"]);
  finishAnimation();
  assert.equal((await updating).value,null);
  await controller.dispose();
  assert.deepEqual(calls,["detach","release","free"]);
});

test("resolved attack effects keep nonpositive boss effects side-specific and targeted requests reuse state",async()=>{
  const input={hasTarget:false,animationEffect:5,bossType:2,trayType:5,side:"LEFT"};
  const fallbackName = "effect_xx_xx";
  assert.deepEqual(attackEffect(input).value,{reuse:false,motion:"attack2",effect:"effect_hit_05_b",fallback:fallbackName});
  for(const effect of [-1,0])for(const [side,suffix] of [["LEFT","l"],["RIGHT","r"]]){
    assert.deepEqual(attackEffect({...input,animationEffect:effect,side}).value,
      {reuse:false,motion:"attack2",effect:`effect_hit_11_${suffix}`,fallback:fallbackName});
  }
  assert.deepEqual(attackEffect({...input,trayType:4}).value,{reuse:false,motion:"attack",effect:"effect_hit_05_l",fallback:fallbackName});
  assert.deepEqual(attackEffect({hasTarget:true}).value,{reuse:true});
  const {animationEffect,...unresolved}=input;
  assert.equal(attackEffect(unresolved).ok,false);
  const fallback=[{name:"blank",sourceDuration:15}];
  const primary=[{name:"span",sourceDuration:30}];
  assert.deepEqual(attackEffect(input,{}).value,{
    reuse:false,motion:"attack2",effect:null,timing:{start:0,span:0,spanFlip:0},
  });
  assert.deepEqual(attackEffect(input,{effect_xx_xx:fallback}).value,{
    reuse:false,motion:"attack2",effect:"effect_xx_xx",timing:{start:0.25,span:0,spanFlip:0},
  });
  assert.deepEqual(attackEffect(input,{effect_hit_05_b:primary,effect_xx_xx:fallback}).value,{
    reuse:false,motion:"attack2",effect:"effect_hit_05_b",timing:{start:0,span:0.5,spanFlip:0},
  });
  assert.deepEqual(attackEffect({hasTarget:true},{}).value,{reuse:true});
  const decoded = [];
  let disposed = 0;
  const effect = {hitTiming:() => ({start:0.25,span:0,spanFlip:0}),dispose() { disposed++; }};
  const assets = new SceneAssets({localAssetSource:true,animationDecoder:async request => {
    assert.equal(request.key,"action");
    decoded.push(request.file);
    if (decoded.length === 1) throw Object.assign(new Error("missing action"),{name:"MissingMovementError"});
    return effect;
  }});
  assets.readFile = async () => new Blob([JSON.stringify({
    directories:["./assets/approved"],files:{"effect_hit_05_b.ExportJson":[0],"effect_xx_xx.ExportJson":[0]},hash_groups:{},
  })]);
  const failedStart = await startNormalEffect({selection:attackEffect(input),current:() => true,
    load:name => assets.attackEffect(name),start:async (resource, name) => {
      assert.equal(resource,effect);
      assert.equal(name,fallbackName);
      return {ok:false,error:"effect could not start"};
    }});
  assert.equal(failedStart.error,"effect could not start");
  assert.equal(disposed,1);
  assert.deepEqual(decoded,["./assets/approved/effect_hit_05_b.ExportJson","./assets/approved/effect_xx_xx.ExportJson"]);
});

test("all numbered Voice shares action state while explicit conversation names bypass it",()=>{
  const p=new QuestPresentation(),input={side:"RIGHT",characterId:1001,prologue:false};
  p.addCharacter(1,origin);p.addCharacter(2,origin);
  const voice=(id,n)=>p.voiceEvent("numberedVoice",id,0,input,n).value;
  assert.equal(voice(1,13).voiceNumber,13);
  assert.equal(p.voiceEvent("conversationVoice",1,0,input,true).value,null);
  assert.deepEqual(p.voiceEvent("conversationVoice",1,0,{...input,side:"LEFT",explicitName:"named"},true).value,{explicitName:"named"});
  assert.equal(voice(1,13),null);assert.equal(voice(2,13).voiceNumber,13);
  assert.equal(p.voiceEvent("initializeAction",1,false,"normal").value,false);
  assert.equal(voice(2,13),null);
  assert.equal(p.voiceEvent("initializeAction",2,true,"skill").value,true);
  assert.equal(voice(1,13).voiceNumber,13);assert.equal(voice(2,13).voiceNumber,13);
  const attacker={...input,id:1,request:0,kind:"reflection"};
  p.voiceEvent("recordAttack",attacker);p.voiceEvent("recordAttack",{...attacker,id:2,side:"LEFT"});
  assert.deepEqual(p.voiceEvent("clearSpeaker",null,[]).value,attacker);
  assert.equal(p.voiceEvent("clearSpeaker",{id:"9999"},[{...attacker}]).value,null);
  p.clear();assert.equal(p.voiceEvent("clearSpeaker",null,[]).value,null);
});

test("Voice wait separates fixed time, capped playback wait, skip and foreground clocks",()=>{
  const p=new QuestPresentation();p.addCharacter(1,origin);p.advance(0);
  const speaker={id:1,request:0,side:"RIGHT",characterId:1001,prologue:false};
  p.voiceEvent("beginTalk","start",speaker);
  assert.equal(p.voiceEvent("voiceEvents").value[0].voice.voiceNumber,13);
  p.voiceEvent("voicePlaying",1);p.voiceEvent("skipTalk");
  p.advance(1500);assert.deepEqual(p.voiceEvent("voiceEvents").value,[]);
  p.setForeground(false);p.advance(90000);p.setForeground(true);p.advance(90000);
  p.advance(94999);assert.deepEqual(p.voiceEvent("voiceEvents").value,[]);
  p.advance(95001);assert.equal(p.voiceEvent("voiceEvents").value[0].kind,"conversationComplete");
  p.voiceEvent("beginTalk","clear",speaker);assert.equal(p.voiceEvent("voiceEvents").value[0].kind,"clearPlate");
  p.advance(95501);assert.equal(p.voiceEvent("voiceEvents").value[0].kind,"prepareConversation");
  p.advance(95702);assert.equal(p.voiceEvent("voiceEvents").value[0].voice.voiceNumber,14);
  p.advance(96703);assert.deepEqual(p.voiceEvent("voiceEvents").value,[]);
  p.voiceEvent("skipTalk");p.advance(96704);
  assert.equal(p.voiceEvent("voiceEvents").value[0].kind,"conversationComplete");
});

test("cutin completion is independent of Voice and cancelled asynchronous loads stay silent",async()=>{
  const p=new QuestPresentation();p.addCharacter(1,origin);
  const loaded=[],played=[],errors=[];let complete;
  const controller=new QuestVoiceController(p,{async play(resource){played.push(resource);return {ok:true};}},
    {voice:name=>new Promise(resolve=>loaded.push({name,resolve}))},()=>{},error=>errors.push(error));
  const input={side:"RIGHT",characterId:1001,prologue:false,reaction:false,skill:{category:1,voice:"18"}};
  let plan;
  let cutinReady = false;
  const completion=controller.cutin(1,0,input,{open(value){plan=value;return new Promise(resolve=>complete=resolve);}})
    .then(result => { cutinReady = result.ready; return result; });
  assert.equal(plan.kind,"full");assert.equal(plan.se,82);
  controller.setForeground(false);
  complete();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cutinReady,false);
  controller.setForeground(true);
  assert.equal((await completion).ready,true);
  controller.stop();loaded[0].resolve({hash:"stale"});await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(played,[]);assert.deepEqual(errors,[]);
  assert.equal(p.voiceEvent("beginCutin",1,0,{...input,reaction:true,skill:{code:76,flags:0},maxHp:10,currentHp:10}).value,null);
  assert.equal(p.voiceEvent("beginCutin",1,0,{...input,skill:null}).ok,false);
  controller.setForeground(false);controller.direct("background");loaded[1].resolve({hash:"resumed"});
  await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(played,[]);
  controller.setForeground(true);await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(played,[{hash:"resumed"}]);
  const staleCutin = controller.cutin(1,0,input,{open:() => Promise.resolve()});
  controller.setForeground(false);
  await new Promise(resolve=>setImmediate(resolve));
  controller.destroy();
  assert.deepEqual(await staleCutin,{ready:false});
  for (const entry of loaded.slice(2)) entry.resolve({hash:"cancelled"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(played,[{hash:"resumed"}]);
  const effects=[];
  let effectLoaded;
  const withEffects=new QuestVoiceController(p,{play(resource,kind){effects.push([resource,kind]);return {ok:true};}},
    {soundEffect:reference=>new Promise(resolve=>{effectLoaded=()=>resolve(reference);})},
    ()=>{},error=>errors.push(error),new Map([[82,"registered-effect"]]));
  await withEffects.soundEffect(83);
  const retired = withEffects.soundEffect(82);
  let stopped = false;
  withEffects.voice = {stop() { stopped = true; }};
  withEffects.retireWave();
  effectLoaded();
  await retired;
  assert.deepEqual(effects,[]);
  assert.equal(stopped,false);
  const next = withEffects.soundEffect(82);
  effectLoaded();
  await next;
  assert.deepEqual(effects,[["registered-effect","se"]]);
  withEffects.destroy();
  let finishPlayback;
  let markPlaybackStarted;
  const playbackStarted = new Promise(resolve => { markPlaybackStarted = resolve; });
  const crossingWave = new QuestVoiceController(p,{play() {
    markPlaybackStarted();
    return new Promise(resolve => { finishPlayback = resolve; });
  }},{voice:async () => ({hash:"starts before Wave retirement"})});
  crossingWave.direct("verified_voice");
  await playbackStarted;
  let stoppedWhenStarting = false;
  const playback = {started:true,stop:() => { stoppedWhenStarting = true; }};
  crossingWave.retireWave();
  finishPlayback({ok:true,playback});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stoppedWhenStarting,false);
  crossingWave.destroy();
  assert.equal(stoppedWhenStarting,true);
});

test("normal attack Voice uses pre-hit combo before tray type", () => {
  for (const [comboCount, expected] of [
    [0, [15,15,15,15,15,17,17,17]],
    [1, [15,15,15,15,15,17,17,17]],
    [2, [16,16,16,16,16,16,16,16]],
    [8, [16,16,16,16,16,16,16,16]],
  ]) {
    const view = new QuestPresentation();
    for (let trayType=0;trayType<=7;trayType++) {
      view.addCharacter(trayType, origin);
      view.beginRequest(trayType, trayType+1);
      const result=view.normalAttackVoice(trayType,trayType+1,{side:"RIGHT",characterId:1001,comboCount,trayType,prologue:false});
      assert.deepEqual(result.value,{voiceNumber:expected[trayType],reference:`voice/vo_char_1001_0${expected[trayType]}_hca.hca`});
    }
  }
});

test("character display locks, idle priorities and death callbacks follow resolved Battle state",()=>{
  const view=new QuestPresentation();view.addCharacter(1,origin);view.beginRequest(1,1);
  const call=(operation,input)=>view.motionCommand(1,1,operation,input);
  const conditions={hp:20,maxHp:100,statuses:[],incapacitated:false,defenseWait:false};
  assert.equal(call("conditions",conditions).value.name,"flatline");
  assert.equal(call("ride",true).value.name,"def_wait");
  assert.equal(call("conditions",{...conditions,statuses:[0]}).value.name,"def_wait");
  assert.equal(call("conditions",{...conditions,statuses:[4]}).value.name,"flatline");
  call("conditions",{...conditions,hp:100});call("ride",false);
  assert.equal(call("damage",128).value.name,"wait");
  const hit=call("damage",256).value;
  assert.equal(hit.name,"escape");assert.equal(hit.locked,true);
  assert.deepEqual(call("damage",0).value,hit);
  call("conditions",{...conditions,hp:0,incapacitated:true});call("pendingReaction",1);
  assert.equal(call("complete",{serial:hit.serial,name:"escape",event:0}).value.locked,true);
  assert.equal(call("complete",{serial:hit.serial,name:"escape",event:1}).value.name,"flatline");
  call("pendingReaction",-1);
  const dead=call("checkLife").value;
  assert.equal(dead.name,"dead");assert.equal(dead.visible,true);
  assert.equal(call("missingMovement",{serial:hit.serial,name:"escape"}).ok,false);
  assert.equal(call("missingMovement",{serial:dead.serial,name:"dead"}).ok,true);
  view.setForeground(false);view.advance(0);
  assert.equal(call("pendingReaction",0).value.visible,true);
  view.setForeground(true);view.advance(10);
  assert.equal(call("pendingReaction",0).value.visible,false);
  assert.equal(call("complete",{serial:dead.serial,name:"dead",event:2}).ok,false);
  call("conditions",{...conditions,hp:50});
  const revived=call("revive",{side:"RIGHT",hasFace:true}).value;
  assert.equal(revived.name,"wait");assert.equal(revived.visible,true);assert.equal(revived.occupied,true);
  assert.deepEqual(view.character(1).value.current,origin);
  const skill=call("useSkill").value;
  assert.equal(call("complete",{serial:skill.serial,name:"skill_in",event:1}).ok,false);
  assert.equal(call("endSkill",true).value.name,"skill_in");
  const ending=call("endSkill",false).value;
  assert.equal(ending.name,"skill_out");
  assert.equal(call("complete",{serial:ending.serial,name:"skill_out",event:2}).value.name,"wait");
  const win=call("victory").value;
  assert.equal(win.name,"win");assert.equal(win.loop,false);
  assert.equal(call("missingMovement",{serial:win.serial,name:"win"}).ok,false);
  assert.equal(call("complete",{serial:win.serial,name:"win",event:1}).ok,false);
  view.beginRequest(1,2);assert.equal(call("ride",true).ok,false);
});

test("revival displays Battle HP after foreground delay, truncates numbers and consumes notifications once",()=>{
  const p=new QuestPresentation();p.advance(0);
  const state={hp:42.75,maxHp:100,statuses:[],incapacitated:false,defenseWait:false};
  for(const [id,side,hasFace] of [[1,"RIGHT",true],[2,"LEFT",true],[3,"RIGHT",false]]){
    p.addCharacter(id,{x:10,y:20},{home:origin});p.beginRequest(id,id);
    p.motionCommand(id,id,"conditions",state);
    assert.equal(p.motionCommand(id,id,"revive",{side,hasFace}).ok,true);
    assert.deepEqual(p.character(id).value.current,origin);
    assert.deepEqual(p.motionCommand(id,id,"reviveEvents").value,id===1?[{kind:"faceHeal",effect:true}]:[]);
  }
  p.advance(249);
  assert.deepEqual(p.motionCommand(1,1,"reviveEvents").value,[]);
  p.setForeground(false);p.advance(1000);p.setForeground(true);p.advance(2000);
  assert.deepEqual(p.motionCommand(1,1,"reviveEvents").value,[]);
  p.advance(2001);
  for(const id of [1,2,3]){
    assert.deepEqual(p.motionCommand(id,id,"reviveEvents").value,
      [{kind:"hpUpdate",hp:42.75},{kind:"recoveryNumber",value:42}]);
    assert.deepEqual(p.motionCommand(id,id,"reviveEvents").value,[]);
  }
  p.motionCommand(1,1,"revive",{side:"RIGHT",hasFace:false});p.cancel(1,1);p.advance(3000);
  assert.equal(p.motionCommand(1,1,"reviveEvents").ok,false);
  assert.deepEqual(p.motionCommand(1,0,"reviveEvents").value,[]);
});

test("run completion restores idle while clear exit stays relative and dead actors never run",()=>{
  const view=new QuestPresentation();view.addCharacter(1,origin);view.beginRequest(1,1);
  const alive={hp:100,maxHp:100,statuses:[],incapacitated:false,defenseWait:false};
  view.motionCommand(1,1,"conditions",alive);view.advance(0);
  const run={exiting:false,delaySeconds:0.25,destination:{x:100,y:0}};
  assert.deepEqual(view.run(1,1,run).value,{started:true,se:57});
  assert.equal(view.run(1,1,run).ok,false);
  view.advance(250);assert.deepEqual(view.character(1).value.current,origin);
  view.advance(750);near(view.character(1).value.current.x,100*Math.pow(0.5,1/8));
  view.setForeground(false);view.advance(10000);view.setForeground(true);view.advance(20000);
  view.advance(20500);
  const arrived=view.character(1).value;
  assert.deepEqual(arrived.current,{x:100,y:0});assert.equal(arrived.display.name,"wait");assert.equal(arrived.display.occupied,true);
  view.beginRequest(1,2);assert.equal(view.run(1,2,{exiting:true,delaySeconds:0}).value.se,null);
  view.advance(22500);
  const exited=view.character(1).value;
  assert.deepEqual(exited.current,{x:-1180,y:720});assert.equal(exited.display.name,"run");assert.equal(exited.display.occupied,false);
  view.motionCommand(1,2,"conditions",{...alive,hp:0,incapacitated:true});view.beginRequest(1,3);
  assert.equal(view.run(1,3,{...run,destination:{x:5,y:6}}).value.started,false);
  assert.deepEqual(view.character(1).value.current,{x:5,y:6});assert.equal(view.character(1).value.display.visible,false);
});

test("attack Voice suppression is per character and survives subsequent requests", () => {
  const view=new QuestPresentation();
  const input={side:"RIGHT",characterId:7,comboCount:0,trayType:4,prologue:true};
  assert.equal(view.normalAttackVoice(1,1,input).value,null);
  view.addCharacter(1,origin); view.addCharacter(2,origin);
  view.beginRequest(1,1); view.beginRequest(2,2);
  assert.equal(view.normalAttackVoice(1,1,{...input,side:"LEFT"}).value,null);
  assert.equal(view.normalAttackVoice(1,1,{...input,comboCount:-1}).ok,false);
  assert.equal(view.normalAttackVoice(1,1,input).value.reference,"voice/prologue_char_0007_015_hca.hca");
  // No playback acknowledgement is sent: even a missing sound must suppress the next request.
  view.beginRequest(1,3);
  assert.equal(view.normalAttackVoice(1,1,{...input,comboCount:2}).ok,false);
  assert.equal(view.normalAttackVoice(1,3,input).value,null);
  assert.equal(view.normalAttackVoice(2,2,input).value.voiceNumber,15);
  assert.equal(view.normalAttackVoice(1,3,{...input,comboCount:2}).value.voiceNumber,16);
  assert.equal(view.normalAttackVoice(1,3,input).value.voiceNumber,15);
});

test("field anchor projection and inverse use the same transform", () => {
  const world = {x: -288, y: 4};
  for (const [camera, expected] of [
    [{x: 0, y: 0, scale: 1}, {x: 352, y: 364}],
    [{x: 300, y: -50, scale: 1.5}, {x: 508, y: 316}],
    [{x: -100, y: 50, scale: 1.25}, {x: 180, y: 415}],
  ]) {
    assert.deepEqual(fieldPosition(world, origin, size, camera).value, expected);
    assert.deepEqual(fieldPointer(expected, origin, size, camera).value, world);
  }
  const offset = {x: 17, y: -11};
  const camera = {x: 12, y: 20, scale: 1.25};
  assert.deepEqual(fieldPointer(fieldPosition(world, offset, size, camera).value, offset, size, camera).value, world);
  assert.equal(fieldPointer(origin, origin, size, {x: 0, y: 0, scale: 0}).ok, false);
});

test("bone offsets scale once and body/face boundaries differ", () => {
  const offsets = characterOffsets().value;
  assert.equal(offsets.center.y, 67);
  near(offsets.head.y, 163.2);
  assert.equal(characterOffsets({mid: {x: -2, y: -3}}).value.center.y, -2);
  assert.equal(bodyHit({x: 96, y: 67}, origin, offsets.center).value, 9216);
  assert.equal(bodyHit({x: 96.01, y: 67}, origin, offsets.center).value, -1);
  assert.equal(nearestFace(origin, [{id: 1, position: {x: 120, y: 0}}]).value, null);
  assert.equal(nearestFace(origin, [{id: 1, position: {x: 100, y: 0}}, {id: 2, position: {x: 99, y: 0}}]).value, 2);
  assert.deepEqual(armatureAnchor({x: -10, y: -20, width: 100, height: 200}).value.anchor, {x: 0.1, y: 0.1});
  assert.equal(armatureAnchor({x: 0, y: 0, width: 0, height: 10}).value.anchor, null);
});

test("Z priority uses local position, side flag and explicit boss state", () => {
  const flags = {sideFlag: false, state: 0, bossType: 1};
  assert.equal(localZOrder(origin, flags).value, 2200101);
  assert.equal(localZOrder(origin, {...flags, sideFlag: true}).value, 2200102);
  assert.equal(localZOrder(origin, {...flags, state: 2, bossType: 2}).value, 2380001);
  assert.equal(localZOrder(origin, {...flags, dead: true}).value, null);
  assert.equal(localZOrder({x: -1000, y: 2000}, flags).value, null);
});

test("attack destination uses the supplied first target, not target averaging", () => {
  for (const [axis, expected] of [[0, {x: 10, y: -145}], [1, {x: -94, y: -93}], [2, {x: -198, y: -41}]]) {
    assert.deepEqual(attackDestination({type: 2, hasTarget: true, gridAxis: axis}).value, expected);
    assert.deepEqual(attackDestination({type: 3, followUp: true, hasTarget: true, gridAxis: axis}).value, expected);
  }
  assert.deepEqual(attackDestination({type: 3, hasTarget: true, targetFlags: 0}).value, {x: -42, y: -119});
  assert.deepEqual(attackDestination({type: 3, hasTarget: true, targetFlags: 1}).value, {x: -146, y: -67});
  assert.deepEqual(attackDestination({type: 2, hasTarget: false}).value, {x: -94, y: -93});
  assert.equal(attackDestination({type: 2, hasTarget: true}).ok, false);
});

test("shake replaces only shake and returns to saved zoom target", () => {
  const view = new QuestPresentation();
  view.advance(0);
  view.zoom("LEFT");
  view.advance(100);
  view.shake(36);
  view.advance(130);
  near(view.camera.x, 264); near(view.camera.y, -86); near(view.camera.scale, 1.325);
  view.advance(610);
  assert.deepEqual(view.camera, {x: 300, y: -50, scale: 1.5});
  view.shake(10);
  view.returnCamera();
  view.advance(710);
  near(view.camera.x, 150);
  assert.equal(view.returnCamera().value, false);
  view.advance(810);
  assert.deepEqual(view.camera, {x: 0, y: 0, scale: 1});
  view.shake(36); view.resetCamera(); view.advance(1000);
  assert.deepEqual(view.camera, {x: 0, y: 0, scale: 1});
});

test("zoom and damage shake require the specified display flags", () => {
  const view = new QuestPresentation();
  const flags = {trayType: 5, multipleBosses: false, zoomLeft: true, enemy: false, suppressZoom: false, trickFlags: 0};
  assert.equal(view.attackZoom({...flags, trayType: 4}).value, false);
  assert.equal(view.attackZoom({...flags, multipleBosses: true}).value, false);
  assert.equal(view.attackZoom({...flags, trickFlags: 1}).value, false);
  assert.equal(view.attackZoom({...flags, enemy: true, suppressZoom: true}).value, false);
  assert.equal(view.attackZoom(flags).value, true);
  assert.equal(view.attackZoom(flags).value, false);
  assert.equal(view.damageShake(4, 64).value, false);
  assert.equal(view.damageShake(5, 0).value, false);
  assert.equal(view.damageShake(5, 64).ok, true);
});

test("jump attack waits for MovementEvent, queue progression and landing", () => {
  const view = new QuestPresentation();
  view.addCharacter(1, origin); view.advance(0);
  view.beginAttack(1, 1, {bossType: 1, type: 2, trayType: 5, targetless: true, hasTarget: true, gridAxis: 1});
  view.movementEvent(1, 1, "attack_in", 0);
  assert.equal(view.character(1).value.motion, "attack_in");
  view.movementEvent(1, 1, "attack_in", 1);
  assert.equal(view.movementEvent(1, 1, "attack_in", 1).ok, false);
  view.advance(100);
  near(view.character(1).value.current.y, 73.5);
  view.advance(200);
  assert.equal(view.character(1).value.motion, "await_attack");
  view.continueAttack(1, 1);
  assert.equal(view.character(1).value.motion, "attack");
  view.movementEvent(1, 1, "attack", 2);
  assert.equal(view.continueAttack(1, 1).ok, false);
  view.advance(450); view.continueAttack(1, 1);
  view.setHome(1, {x: 10, y: 20});
  assert.equal(view.movementEvent(1, 1, "attack_out", 2).value.completed, false);
  view.advance(650);
  assert.deepEqual(view.character(1).value.current, {x: 10, y: 20});
  assert.equal(view.character(1).value.motion, "landing");
  assert.equal(view.movementEvent(1, 1, "landing", 1).value.completed, true);
  assert.equal(view.movementEvent(1, 1, "landing", 1).ok, false);
  assert.equal(view.character(1).value.motion, "wait");
});

test("Quest normal motion loads stages once and waits for the action gate", async () => {
  const view = new QuestPresentation();
  view.addCharacter(1, origin);
  view.addCharacter(2, origin);
  let time = 0;
  view.advance(time);
  const phases = [];
  const visuals = {playMovement: async request => {
    phases.push(request.name);
    return view.completeMovement(request,1);
  }};
  let outboundReady = false;
  let confirmed;
  const targets = [{target_instance:2,gx:0,gy:0,side_flag:false},
    {target_instance:2,gx:1,gy:0,side_flag:false}];
  const applied = [];
  const presented = await presentNormalAction(view,visuals,{instance_id:1},{targets}, index => {
    applied.push(index);
    return {ok:true,value:{target_instance:2,damage:index+1,options:8}};
  },
    {bossType:1,type:2,trayType:5,targetless:true,hasTarget:true,gridAxis:1}, {
      signal:new AbortController().signal,
      async nextFrame() {
        time += 100;
        assert.ok(time <= 2_000);
        assert.equal(view.advance(time).ok,true);
      },
      canContinue(phase) {
        if (phase !== "await_attack" || outboundReady) return true;
        outboundReady = true;
        phases.push("waiting");
        return false;
      },
      prepareEffect: () => {
        phases.push("second stage");
        return {ok:true,value:{hitTiming:() => ({start:0,span:0,spanFlip:0})}};
      },
      onConfirmedHits: hits => { confirmed = hits; },
    });
  assert.equal(presented.ok,true,JSON.stringify(presented));
  assert.deepEqual(phases,["attack_in","waiting","second stage","attack","attack_out","landing"]);
  assert.deepEqual(applied,[0,1]);
  assert.equal(confirmed[0].request,confirmed[1].request);
  assert.deepEqual(confirmed.map(({request}) => view.takeDamageRecord(2,request,true).value.hit.damage),[1,2]);
  assert.equal(view.character(1).value.motion,"wait");
});

test("a confirmed counter on a miss uses its own effect and schedules damage once", async () => {
  const view = new QuestPresentation();
  view.addCharacter(1, origin);
  view.addCharacter(2, origin);
  let time = 0;
  view.advance(time);
  const phases = [];
  const attacker = {instance_id:1};
  const reactor = {instance_id:2, ally:false};
  const options = {bossType:1,type:1,trayType:5,targetless:true,hasTarget:false};
  const hit = {attacker_instance:2,target_instance:1,formation_slot:0,gx:0,gy:0,
    side_flag:true,damage:3,remaining_hp:7,knocked_out:false,options:0};
  const pending = {target_instance:2,damage:2,remaining_hp:8,knocked_out:false,options:0};
  assert.equal(view.beginRequest(2,1).ok,true);
  assert.equal(view.scheduleNormalHit(2,1,{
    type:1,gx:0,sideFlag:false,start:0,span:0,spanFlip:0,
  },pending).ok,true);
  const presented = await presentNormalAction(view, {
    actor: id => id === 2 ? reactor : undefined,
    async playMovement(movement) {
      phases.push([movement.id,movement.name]);
      return view.completeMovement(movement,1);
    },
  }, attacker, {targets:[{target_instance:2,gx:0,gy:0,side_flag:false}]},
  () => ({ok:true,value:{missed:true,evaded:false,counter:hit}}), options, {
    signal:new AbortController().signal,
    async nextFrame() {
      time += 100;
      assert.ok(time <= 3_000);
      assert.equal(view.advance(time).ok,true);
    },
    canContinue: () => true,
    prepareEffect: () => ({ok:true,value:{type:1,start:99,span:0,spanFlip:0}}),
    async prepareReaction(actor, plan, selection) {
      assert.equal(actor, reactor);
      assert.equal(plan.targets[0].target_instance, 1);
      assert.deepEqual(selection,{kind:"counter",trayType:0});
      return {ok:true,value:{
        options, canContinue:() => true,
        prepareEffect:() => ({ok:false,kind:"missing",error:"No counter effect"}),
      }};
    },
  });
  assert.equal(presented.ok,true,JSON.stringify(presented));
  assert.deepEqual(phases.filter(([id]) => id === 2), [[2,"attack_in"],[2,"attack"],[2,"attack_out"]]);
  assert.ok(phases.findIndex(([id, phase]) => id === 1 && phase === "attack") <
    phases.findIndex(([id]) => id === 2));
  assert.deepEqual(view.takeBattleDamage().value.map(record => record.hit), [pending,hit]);
  assert.deepEqual(view.takeBattleDamage().value, []);
});

test("nonjump attack2 branch and stale generation remain separate", async () => {
  const view = new QuestPresentation(); view.addCharacter(1, origin);
  view.beginAttack(1, 1, {bossType: 2, type: 1, trayType: 5, targetless: true});
  const unavailable = {async animation(data) {
    assert.deepEqual(data,{file:"fixture.ExportJson",armatureName:"Synthetic",key:"attack_in"});
    throw Object.assign(new Error("missing"),{name:"MissingMovementError"});
  }};
  const image = {close(){assert.fail("current fallback must stay available");}};
  const fallback = await view.loadCharacterVisual(unavailable,{async readCharacterFallbackImage() {
    return {ok:true,value:image};
  }},{id:1,request:1,name:"attack_in",
    model:{file:"fixture.ExportJson",armatureName:"Synthetic"}});
  assert.deepEqual(fallback,{kind:"image",resource:image});
  assert.equal(view.missingAttackMovement(1, 1, "attack_in").ok, true);
  view.setForeground(false);
  view.advance(10);
  assert.equal(view.character(1).value.motion, "attack_in");
  view.setForeground(true);
  view.advance(20);
  assert.equal(view.character(1).value.motion, "attack2");
  view.advance(30);
  assert.equal(view.character(1).value.motion, "attack2");
  assert.equal(await view.loadMovement(unavailable,{id:1,request:1,name:"attack2",model:null}),null);
  view.movementEvent(1, 1, "attack2", 1);
  view.advance(40);
  assert.equal(view.character(1).value.motion, "attack_out");
  assert.equal(view.movementEvent(1, 1, "attack_out", 1).value.completed, true);
  assert.equal(view.character(1).value.motion, "complete");
  view.beginRequest(1, 2);
  assert.equal(view.movementEvent(1, 1, "attack_out", 1).ok, false);
  assert.equal(view.missingAttackMovement(1, 1, "attack_out").ok, false);
});

test("damage delay is independent, pauses hidden, and can defer display", () => {
  const timing = {type: 1, sideFlag: true, gx: 2, start: 0.1, span: 0.2, spanFlip: 0.3, flipped: false, options:0};
  near(hitDelay({...timing, spanFlip:0}).value, 0.5);
  near(hitDelay(timing).value, 0.1);
  near(hitDelay({...timing, flipped: true}).value, 0.1);
  near(hitDelay({...timing, type: 2, gy: 1, flipped: true}).value, 0.4);
  const view = new QuestPresentation(); view.addCharacter(1, origin); view.beginRequest(1, 1);
  view.advance(0); view.scheduleDamage(1, 1, timing);
  view.setForeground(false); view.advance(10000); view.setForeground(true); view.advance(20000);
  assert.equal(view.takeDamage(1, 1, false).value, false);
  view.advance(20500);
  assert.equal(view.takeDamage(1, 1, false).value, false);
  view.setForeground(false);view.advance(20500.5);
  assert.equal(view.takeDamage(1,1,false).value,false);
  view.setForeground(true);
  view.advance(20501);
  assert.equal(view.takeDamage(1, 1, true).value, false);
  assert.equal(view.takeDamage(1, 1, false).value, true);
  assert.equal(view.takeDamage(1, 1, false).value, false);
  view.scheduleDamage(1,1,{...timing,start:0,options:8});view.advance(20502);
  assert.equal(view.takeDamage(1,1,true).value,true);
  let applied = 0;
  const hit = {target_instance:1, damage:7, options:8, missed:false, evaded:false};
  const gameAssets = {
    prepareQuestNormalTargets: () => ({ok:true, value:{targets:[{target_instance:1,gx:1,gy:0,side_flag:false}]}}),
    applyQuestNormalHit: () => { applied++; return {ok:true,value:hit}; },
  };
  assert.equal(view.applyNormalHit(gameAssets, {}, 0, 2, timing).ok, false);
  assert.equal(applied, 0);
  const missingEffect = attackEffect({hasTarget:false,animationEffect:5,bossType:2,trayType:5,side:"LEFT"}, {}).value;
  assert.equal(view.applyNormalHit(gameAssets, {}, 0, 1, {...timing,attackEffect:missingEffect}).ok, true);
  view.advance(20503);
  assert.deepEqual(view.takeDamageRecord(1, 1, true).value, {options:8,hit});
  assert.equal(applied, 1);
  const skillHit = {target_instance:1, damage:9, options:0,
    timing:{timingGate:0,range:"other",gx:0,gy:0,representativeGx:0,representativeGy:0,
      sideFlag:true,recordIndex:0,hitGroupIndex:0,repeatCount:1}};
  assert.equal(view.scheduleSkillHit(1, [], skillHit).ok, true);
  view.advance(20504);
  assert.deepEqual(view.takeDamageRecord(1, 1, true).value, {options:8,hit:skillHit});
  assert.equal(view.applyNormalHit(gameAssets, {}, 0, 1, {...timing,start:0,spanFlip:0}).ok, true);
  view.advance(20703);
  assert.equal(view.takeDamageRecord(1, 1, true).value, null);
  view.advance(20705);
  assert.equal(view.takeDamageRecord(1, 1, true).value, null);
  view.advance(20706);
  assert.deepEqual(view.takeDamageRecord(1, 1, true).value, {options:8,hit});
});

test("speed scales presentation only and cancelled/cleared requests cannot restart", () => {
  const view = new QuestPresentation();
  view.addCharacter(1, origin); view.advance(0); view.changeSpeed(0, 2);
  view.beginRequest(1, 1); view.jump(1, 1, {x: 100, y: 0});
  view.advance(50);
  near(view.elapsedSeconds(), 0.1);
  assert.deepEqual(view.character(1).value.current, {x: 50, y: 120});
  view.cancel(1, 1); view.advance(100);
  near(view.elapsedSeconds(), 0.2);
  assert.deepEqual(view.character(1).value.current, {x: 50, y: 120});
  assert.equal(view.jump(1, 1, origin).ok, false);
  view.setForeground(false); view.clear(); view.addCharacter(1, origin);
  assert.equal(view.beginRequest(1, 1).ok, false);
  view.beginRequest(1, 2); view.jump(1, 2, {x: 100, y: 0});
  view.advance(200); view.advance(500);
  near(view.elapsedSeconds(), 0);
  assert.deepEqual(view.character(1).value.current, origin);
  view.setForeground(true); view.advance(1_450); view.advance(1_500);
  near(view.elapsedSeconds(), 0.05);
});

test("Quest field presents each confirmed damage record without a Scene handler", async () => {
  const seen = [];
  const presentation = {presentBattleDamage(record) {
    seen.push(record);
    return {ok:true,value:record === 1 ? null : {id:record,name:"damage"}};
  }};
  const field = new QuestFieldVisuals({}, {}, presentation);
  const played = [];
  field.playMovement = async motion => {
    played.push(motion);
    return {ok:true};
  };
  field.presentDamageBatch([1,2]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen,[1,2]);
  assert.deepEqual(played,[{id:2,name:"damage"}]);
});

test("Quest uses the fallback after a registered model loses a dependency", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => previous ? Object.defineProperty(globalThis, "navigator", previous) : delete globalThis.navigator);
  Object.defineProperty(globalThis, "navigator", {configurable:true,value:{storage:{
    async getDirectory() { throw new DOMException("No settings directory", "NotFoundError"); },
  }}});
  const scene = {};
  const presentation = new QuestPresentation();
  const actor = {instance_id:1,id:1,formation_slot:5,ally:true,
    conditions:{hp:5,maxHp:5,statuses:[],incapacitated:false,defenseWait:false}};
  let rosterReads = 0;
  const wave = {wave_index:() => 1, presentation_roster() {
    rosterReads++;
    return JSON.stringify([actor]);
  }};
  const model = {structureRef:7,fingerprint:"verified-at-registration"};
  const invalidations = [];
  const gameAssets = {
    characterMovementModel:() => ({ok:true,value:model}),
    invalidateDisplayModel:(...args) => invalidations.push(args),
    readCharacterFallbackImage:async () => ({ok:true,value:{close(){}}}),
  };
  const view = {current:scene,renderer:{release() {}},
    assets:{animation:async () => { throw new Error("Referenced atlas is missing"); }}};
  let fallback = 0;
  const field = new QuestFieldVisuals(view,scene,presentation,gameAssets,fieldLayout,() => { fallback++; return {}; }, "right");
  try {
    assert.equal((await field.prepare(7,wave,() => true)).ok,true);
    assert.equal(rosterReads, 1);
    assert.deepEqual(invalidations,[[7,model]]);
    assert.equal(fallback,1);
  } finally {
    field.destroy();
  }
});

test("successive Quest fields borrow the admitted model without reopening its assets", async () => {
  const scene = {};
  const actor = {instance_id:1,id:42,formation_slot:5,ally:false,
    conditions:{hp:5,maxHp:5,statuses:[],incapacitated:false,defenseWait:false}};
  const movements = [];
  const model = {file:"verified model"};
  let assetCurrent = true;
  const fallback = {};
  const original = {};
  const resources = {
    fallback,
    modelFor:() => model,
    movement(input) {
      movements.push(input);
      return {evaluate:() => ({nodes:[original]}), isCurrentAsset:() => assetCurrent};
    },
    dispose:() => assert.fail("The field does not own the admitted visuals"),
  };
  const view = {current:scene, assets:{animation:() => assert.fail("Unexpected animation read")}};
  for (const index of [1, 2]) {
    const presentation = new QuestPresentation();
    let frame;
    presentation.renderPreparedField = (_view,_scene,_layout,nodes) => {
      frame = nodes(actor.instance_id);
      return {ok:true};
    };
    const field = new QuestFieldVisuals(view, scene, presentation, {}, fieldLayout,
      (image, shownActor) => {
        assert.equal(image, fallback);
        assert.equal(shownActor.instance_id, actor.instance_id);
        return fallback;
      }, "right", resources);
    try {
      const wave = {wave_index:() => index, presentation_roster:() => JSON.stringify([actor])};
      assert.equal((await field.prepare(7,wave,() => true)).ok, true);
      assetCurrent = true;
      assert.equal(field.render(0).ok, true);
      assert.deepEqual(frame, [original]);
      assetCurrent = false;
      assert.equal(field.render(1).ok, true);
      assert.deepEqual(frame, [fallback]);
    } finally {
      field.destroy(false);
      presentation.dispose();
    }
  }
  assert.equal(movements.length, 2);
  assert.deepEqual(movements[0], movements[1]);
});

test("Quest fallback completes both missing damage and knockout movements", async () => {
  const presentation = new QuestPresentation();
  const scene = {};
  const actors = [{instance_id:1,id:1,formation_slot:5,ally:true,
    conditions:{hp:5,maxHp:5,statuses:[],incapacitated:false,defenseWait:false}}];
  const wave = {wave_index:() => 1,presentation_roster:() => JSON.stringify(actors)};
  presentation.renderPreparedField = (_view,_scene,_layout,nodes) => {
    nodes(1);
    return {ok:true};
  };
  const gameAssets = {readCharacterFallbackImage:async () => ({ok:true,value:{close(){}}})};
  const field = new QuestFieldVisuals({current:scene},scene,presentation,gameAssets,fieldLayout,() => ({}));
  assert.equal((await field.prepare(7,wave,() => true)).ok,true);
  assert.equal(presentation.beginRequest(1,1).ok,true);
  const damage = {target_instance:1,remaining_hp:0,knocked_out:true};
  assert.equal((await field.presentDamage({hit:damage,request:1,options:0})).ok,true);
  presentation.advance(0);
  assert.equal(presentation.character(1).value.display.name,"dead");
  assert.equal(field.render(0).ok,true);
  await new Promise(resolve => setImmediate(resolve));
  presentation.advance(1);
  assert.equal(presentation.character(1).value.display.visible,false);
  assert.equal(presentation.waveEndReadiness().living_units_idle,true);
  const revived = await field.presentRevival({instance_id:1,previous_hp:0,hp:3,statuses:[]});
  assert.equal(revived.ok,true);
  const body = presentation.character(1).value;
  assert.equal(body.display.visible,true);
  assert.equal(body.display.occupied,true);
  assert.deepEqual(body.current,body.home);
  assert.equal(presentation.waveEndReadiness().effects_idle,false);
  presentation.advance(250);
  assert.deepEqual(presentation.takeRevivalEvents(),[]);
  presentation.advance(251);
  assert.deepEqual(presentation.takeRevivalEvents(),[{instance_id:1,events:[
    {kind:"hpUpdate",hp:3},{kind:"recoveryNumber",value:3},
  ]}]);
  assert.equal(presentation.waveEndReadiness().effects_idle,true);
});

test("Quest damage presentation drains confirmed hits once in scheduling order", () => {
  const view = new QuestPresentation();
  const timing = {type:1,gx:0,sideFlag:true,start:0,span:0,spanFlip:0,options:0};
  const actors = [1,2,3].map(instance_id => ({instance_id, formation_slot:instance_id === 3 ? 6 : 5, ally:instance_id === 1,
    conditions:{hp:10,maxHp:10,statuses:instance_id === 2 ? [4] : instance_id === 3 ? [0,4] : [],
      incapacitated:false,defenseWait:false}}));
  assert.equal(view.initializeWave({presentation_roster:() => JSON.stringify(actors)}).ok,true);
  assert.equal(view.character(2).value.display.name,"flatline");
  assert.equal(view.confirmStatusRelease(2,[4]).value.name,"wait");
  assert.equal(view.confirmStatusRelease(3,[4]).value,null);
  assert.equal(view.character(3).value.display.name,"flatline");
  assert.equal(view.confirmStatusRelease(3,[0]).value.name,"wait");
  view.clear();
  assert.equal(view.initializeWave({presentation_roster:() => JSON.stringify(actors)}).ok,true);
  view.beginRequest(1,3);
  view.beginRequest(2,4);
  const second = {target_instance:2,damage:3,remaining_hp:7,knocked_out:false,options:0};
  const first = {target_instance:1,damage:10,remaining_hp:0,knocked_out:true,options:0};
  assert.equal(view.scheduleNormalHit(2,4,timing,second).ok,true);
  assert.equal(view.scheduleNormalHit(1,3,timing,first).ok,true);
  assert.equal(view.scheduleDamage(1,3,timing).ok,true);
  assert.equal(view.waveEndReadiness().effects_idle,false);
  assert.deepEqual(view.takeBattleDamage().value,[]);
  view.advance(0);
  const records = view.takeBattleDamage().value;
  assert.deepEqual(records,[{order:"0",options:0,request:4,hit:second},{order:"1",options:0,request:3,hit:first}]);
  assert.deepEqual(view.takeBattleDamage().value,[]);
  assert.equal(view.takeDamage(1,3,false).value,true);
  assert.equal(view.waveEndReadiness().effects_idle,true);
  const motion = view.presentBattleDamage(records[1]).value;
  assert.equal(motion.name,"damage");
  assert.equal(view.waveEndReadiness().living_units_idle,false);
  const dead = view.observeDrawnMovement(motion,1).value.next;
  assert.equal(view.observeDrawnMovement(motion,1).value,null);
  assert.equal(dead.name,"dead");
  assert.equal(view.waveEndReadiness().living_units_idle,false);
  assert.equal(view.completeMovement({...motion,name:dead.name,serial:dead.serial},1).value.visible,false);
  assert.equal(view.waveEndReadiness().living_units_idle,true);
  assert.equal(view.presentBattleDamage({...records[0],request:3}).value,null);
  const coverHit = {options:0,request:4,hit:{...second,damage:7,remaining_hp:0}};
  const coverMotion = view.presentBattleDamage(coverHit).value;
  assert.equal(coverMotion.name,"damage");
  assert.equal(view.confirmKnockout(2).value,null);
  assert.equal(view.presentBattleDamage({...coverHit,hit:second}).value,null);
  assert.equal(view.completeMovement(coverMotion,1).value.name,"dead");
  assert.equal(view.presentBattleDamage(coverHit).value,null);
  assert.deepEqual(view.takeBattleDamage().value,[]);
  const poison = {target_instance:3,attacker_instance:null,damage:0.75,display_damage:0,
    remaining_hp:0,knocked_out:true,options:2};
  assert.equal(view.scheduleTurnPoison({...poison,options:66}).ok,false);
  assert.equal(view.scheduleTurnPoison(poison).ok,true);
  view.advance(1);
  const poisoned = view.takeBattleDamage().value;
  assert.equal(poisoned.length,1);
  assert.deepEqual(poisoned[0].hit,poison);
  assert.equal(poisoned[0].options,2);
  const poisonMotion = view.presentBattleDamage(poisoned[0]).value;
  assert.equal(view.completeMovement(poisonMotion,1).value.name,"dead");
  view.clear();
  assert.equal(view.initializeWave({presentation_roster:() => JSON.stringify(actors)}).ok,true);
  assert.equal(view.beginRequest(1,6).ok,true);
  const applyPoison = {...first,damage:1,remaining_hp:9,knocked_out:false,status_applied:0};
  assert.equal(view.scheduleNormalHit(1,6,timing,applyPoison).ok,true);
  assert.equal(view.confirmStatusRelease(1,[0]).ok,true);
  view.advance(2);
  const [oldPoison] = view.takeBattleDamage().value;
  assert.equal(oldPoison.hit.status_applied,0);
  const staleMotion = view.presentBattleDamage(oldPoison).value;
  assert.equal(view.completeMovement(staleMotion,1).value.name,"wait");
  assert.equal(view.scheduleNormalHit(1,6,timing,applyPoison).ok,true);
  view.advance(3);
  const [newPoison] = view.takeBattleDamage().value;
  const newMotion = view.presentBattleDamage(newPoison).value;
  assert.equal(view.completeMovement(newMotion,1).value.name,"flatline");
  assert.equal(view.confirmStatusRelease(1,[0]).value.name,"wait");
  const preHealHit = {...applyPoison,remaining_hp:1,status_applied:null};
  assert.equal(view.scheduleNormalHit(1,6,timing,preHealHit).ok,true);
  assert.equal(view.confirmHeal({target_instance_id:1,hp:8}).ok,true);
  view.advance(4);
  const [preHealDamage] = view.takeBattleDamage().value;
  const preHealMotion = view.presentBattleDamage(preHealDamage).value;
  assert.equal(view.completeMovement(preHealMotion,1).value.name,"wait");
  assert.equal(view.scheduleNormalHit(1,6,timing,preHealHit).ok,true);
  view.advance(5);
  const [postHealDamage] = view.takeBattleDamage().value;
  const postHealMotion = view.presentBattleDamage(postHealDamage).value;
  assert.equal(view.completeMovement(postHealMotion,1).value.name,"flatline");
  const support = {instance_id:1,previous_hp:1,hp:9,statuses:[]};
  assert.equal(view.confirmSupport({...support,statuses:[9]}).ok,false);
  assert.equal(view.confirmSupport({...support,statuses:[2]}).ok,true);
  assert.equal(view.character(1).value.display.name,"flatline");
  assert.equal(view.confirmSupport(support).value.name,"wait");
  const box = view.confirmKnockout(3).value;
  assert.equal(box.name,"dead");
  assert.deepEqual(view.takeBattleDamage().value,[]);
  assert.equal(view.completeMovement(box,1).value.visible,false);
});
