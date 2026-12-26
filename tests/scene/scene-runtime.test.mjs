import core from "../support/wasm-core.mjs";
import {installOfflineSceneActions} from "../../web/quest/navigation/offline-scene-actions.js";
import {questAdmissionLoading, waitForQuestAdmissionStage} from "../../web/quest/admission/quest-admission-loading.js";
import {installOfflineEconomyUI} from "../../web/economy/offline-economy-ui.js";
import {installOfflineItemView} from "../../web/economy/offline-item-view.js";
import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {webcrypto, createHash} from "node:crypto";
import {SceneRuntime} from "../../web/scene/runtime/scene-runtime.js";
import {resolveBindings} from "../../web/scene/runtime/scene-bindings.js";
import {confirmCriticalSceneFiles, SceneView} from "../../web/scene/rendering/scene-view.js";
import {invalidateSceneAudio, playSceneAudio, prepareSceneAudio, switchSceneBgm} from "../../web/scene/media/scene-audio.js";
import {loadSceneModel} from "../../web/scene/assets/scene-resources.js";
import {buildSceneNodes} from "../../web/scene/rendering/scene-drawing.js";
import {disposeSceneLabels, prepareSceneLabels} from "../../web/scene/rendering/scene-text.js";
import {SceneInput} from "../../web/scene/input/scene-input.js";
import {createCharacterListScene, CHARACTER_LIST_SCENE} from "../../web/economy/character-list-scene.js";
import {installQuestForeground} from "../../web/quest/battle/quest-foreground.js";
import {WebGLRenderer} from "../../web/graphics/webgl-renderer.js";
import {installSceneRetry} from "../../web/scene/runtime/scene-retry.js";
import {SceneAssets} from "../../web/scene/assets/scene-assets.js";
import {sceneFileReadQueue} from "../../web/scene/assets/file-read-queue.js";
import {beginPcmRefill, trackPcmStream} from "../../web/audio/pcm-priority.js";
import {checkDistributionRevision, prepareDistribution, readVerifiedScene} from "../../web/distribution/distribution.js";

import {dictionaryText, wireSceneText, fixtureAssets} from "../support/scene-fixtures.mjs";

test("Scene validation checks button and toggle images before loading", () => {
  const idle = {file:"./assets/idle.png", uv:{u0:0,v0:0,u1:1,v1:1}};
  const pressed = {...idle, file:"./assets/pressed.png"};
  const button = {px:0, py:0, sx:1, sy:1, rotate:0, state:{idle, "on push":pressed}};
  const document = {version:2, scene:"user/home", asset_order:["ui.button.start"], critical:[], prefetch:[],
    assets:{bgm:{}, se:{}, background:{}, animation:{},
      ui:{image:{}, window:{}, "toggle button":{}, button:{start:button}}}};
  assert.equal(JSON.parse(core.validate_scene(JSON.stringify(document), "user/home")).ok, false);
  const validate = () => JSON.parse(core.validate_scene(wireSceneText(document), "user/home"));
  assert.equal(validate().ok,true);
  button.state.extra = idle;
  assert.match(validate().error,/ui\.button\.start: expected idle and on push states/);
  delete button.state.extra;
  delete button.state["on push"].uv;
  assert.match(validate().error,/ui\.button\.start: invalid or missing button UV/);

  const toggle = {px:0,py:0,sx:1,sy:1,rotate:0,default:"off",state:{off:idle,on:idle}};
  document.assets.ui.button = {};
  document.assets.ui["toggle button"].switch = toggle;
  document.asset_order = ["ui.toggle button.switch"];
  assert.equal(validate().ok,true);
  toggle.state.extra = idle;
  assert.match(validate().error,/ui\.toggle button\.switch: expected off and on states/);
});

test("Scene preparation rejects malformed and unknown attached effects", () => {
  const view = new core.SceneViewCore();
  const image = {px:0,py:0,sx:1,sy:1,rotate:0,file:"./assets/panel.png"};
  const scene = {version:2,scene:"user/home",asset_order:["ui.image.panel"],critical:[],prefetch:[],
    assets:{bgm:{},se:{tap:{file:"./assets/tap.hca"}},background:{},animation:{},
      ui:{image:{panel:image},button:{},"toggle button":{},window:{}}}};
  try {
    for (const [se, error] of [[undefined,undefined],["tap",undefined],
      ["Tap","Unknown Scene SE"],["","Invalid Scene SE"],[null,"Invalid Scene SE"]]) {
      image.se = se;
      const result = JSON.parse(view.call("initialize", JSON.stringify([scene])));
      assert.equal(result.error,error);
      assert.equal(result.ok,error === undefined);
      if (result.ok) {
        const effect = JSON.parse(view.call("effectReference", JSON.stringify(["ui.image.panel"])));
        assert.deepEqual(effect, {ok:true, value:se === undefined ? null : "se.tap"});
      }
    }
  } finally {
    view.free();
  }
});

test("critical attached effects block Scene entry and toggle commit until prepared", async () => {
  const renderer = {canvas:{addEventListener(){},removeEventListener(){}}, lost:false,
    prepareImages(){}, release(){}, setNodes(nodes){this.nodes=nodes;}, destroy(){}};
  const missing = new Set(["./assets/tap.hca", "./assets/hidden.hca"]);
  const attempts = [];
  const assets = {
    image:async () => ({width:16,height:16,close(){}}),
    audio:async ({file}) => {
      attempts.push(file);
      if (missing.has(file)) throw Object.assign(new Error("SE unavailable"), {assetPath:file});
      return {hash:file, dispose(){}};
    },
  };
  const view = new SceneView(renderer, assets);
  const art = {file:"./assets/button.png",uv:{u0:0,v0:0,u1:1,v1:1}};
  const placement = {px:0,py:0,sx:1,sy:1,rotate:0};
  const button = se => ({...placement,se,state:{idle:art,"on push":art}});
  const scene = {version:2,scene:"user/home",assets:{bgm:{},background:{},animation:{},
    se:{tap:{file:"./assets/tap.hca"},hidden:{file:"./assets/hidden.hca"}},ui:{image:{},window:{},
      button:{start:button("tap")},"toggle button":{show:{...placement,default:"off",state:{off:art,on:art},
        events:[{type:"show",asset:{group:"button",name:"child",layer:2,critical:true,prefetch:false,
          data:button("hidden")}}]}}}},
    asset_order:["ui.button.start","ui.toggle button.show"],critical:["ui.button.start"],prefetch:[]};
  try {
    const failed = await view.prepare(scene, {});
    assert.equal(failed.ok, false);
    assert.equal(failed.reference, "se.tap");
    assert.equal(failed.path, "./assets/tap.hca");
    missing.delete("./assets/tap.hca");
    const prepared = await view.prepare(scene, {});
    assert.equal(prepared.ok, true, prepared.error);
    assert.equal(view.commit(prepared.value).ok, true);
    const toggle = "ui.toggle button.show";
    const rejected = await view.toggle(toggle);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reference, "se.hidden");
    assert.equal(rejected.path, "./assets/hidden.hca");
    assert.equal(view.current.models.get(toggle).on, false);
    missing.delete("./assets/hidden.hca");
    assert.equal((await view.toggle(toggle)).ok, true);
    assert.equal(view.current.models.get(toggle).on, true);
    assert.deepEqual(attempts, ["./assets/tap.hca","./assets/tap.hca","./assets/hidden.hca","./assets/hidden.hca","./assets/hidden.hca"]);
  } finally { view.destroy(); }
});
test("the title hides economy controls and Gacha entry waits for verified receipts", async t => {
  const html = await readFile(new URL("../../web/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /offline-gacha-inventory|offline-unit-order|offline-unit-sale-locks/);
  assert.doesNotMatch(html, /data-draw-action|data-gacha-code|id="offline-item-balances"|data-gacha-balances|data-gacha-fixed-options|offline-draw-result|offline-draw-history|offline-draw-awards|offline-draw-lookup/);
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => saved ? Object.defineProperty(globalThis, "document", saved) : delete globalThis.document);
  const retry = {}, status = {};
  const nodes = new Map([["#offline-inventory-retry", retry]]);
  let displayed = [];
  const inventoryErrors = [];
  const sceneCards = {
    clear() { displayed = []; },
    setOffset() {},
    setRecords(rows) { displayed = rows; },
  };
  const enhancement = {};
  nodes.set("#offline-unit-enhancement-status", enhancement);
  const dataRepair = {}, repairStatus = {}, drawProgress = {};
  const bindingStatus = {};
  const gachaNodes = new Map([["[data-gacha-draw-progress]", drawProgress],
    ["[data-gacha-data-repair]", dataRepair], ["[data-gacha-data-status]", repairStatus],
    ["[data-gacha-binding-status]", bindingStatus], ["[data-gacha-recovery-status]", status]]);
  const gachaControls = {querySelector:selector => gachaNodes.get(selector)};
  nodes.set("#offline-gacha-controls", gachaControls);
  Object.defineProperty(globalThis, "document", {configurable:true, value:{
    querySelector:selector => nodes.get(selector), createElement:tag => tag === "canvas"
      ? {getContext:() => null} : {children:[], append(...children) { this.children.push(...children); }},
  }});
  const runtime = {active:{scene:"title"}, gameAssets:{
    hasVerifiedCharacterMaster:true,
    gachaButtonNames:() => gameAssets.gacha_button_names(),
    gachaButtonDraw:(code, points) => JSON.parse(gameAssets.gacha_button_draw(code, points)),
    gachaReady:() => ({ok:true}),
    characterChoices:async () => [{character_id:1001,label:"Fixture / ID 1001"}],
    readCharacterFallbackImage:async () => ({ok:true,value:{width:40,height:40,close() {}}}),
  }, offlineEconomy:{ok:true, value:{
    latestDraw:{gacha_operation_id:12, awarded:[]}, recoveredDraw:null, inventory:{ok:true}, receiptIds:[12,2],
    owned:[{owned_instance_id:0, character_id:0}], balances:{"1":10,"3":100},
  }}};
  const gameAssets = new core.GameAssetsCore();
  t.after(() => gameAssets.free());
  const repairRequests = [];
  const receiptRequests = new Map();
  let inventorySyncFailed = false;
  const ui = installOfflineEconomyUI(runtime, {current:() => true, sceneCards,
    readOwnedList:async () => ({ok:true,value:[
      {character_id:1001,owned_instance_id:3},{character_id:1001,owned_instance_id:4}]}),
    readDrawReceipt:id => new Promise(resolve => receiptRequests.set(id, resolve)),
    readDrawHistory:async () => inventorySyncFailed
      ? {owned:null, inventory:{ok:false,error:"Cannot synchronize"}} : ({owned:[
      {owned_instance_id:0, character_id:0},{character_id:1001,owned_instance_id:3},{owned_instance_id:0, character_id:0},
      {character_id:1001,owned_instance_id:4}],inventory:{ok:true},receiptIds:[],latestDraw:null,recoveredDraw:null}),
    showError:(error, _message, code) => inventoryErrors.push({error, code}),
    repairGameData:async redownload => {
      repairRequests.push(redownload);
      return {ok:true};
    }});
  ui.setScene("title");
  assert.equal(gachaControls.hidden, true);
  assert.equal((await ui.drawFromScene("rare_gacha_1")).ok, false);
  ui.setScene("gacha/gacha_top");
  assert.equal(gachaControls.hidden, false);
  assert.match(bindingStatus.textContent,/抽選ボタンを利用できません/);
  assert.equal(status.hidden,true);
  runtime.hasSceneAction = (scene, code) => scene === "gacha/gacha_top" && code === "rare_gacha_1";
  ui.setScene("gacha/gacha_top");
  assert.match(bindingStatus.textContent,/一部の抽選ボタン/);
  runtime.gameAssets.gachaReady = () => ({ok:false,kind:"unavailable"});
  ui.setScene("gacha/gacha_top");
  assert.equal(dataRepair.hidden, false);
  const repairing = dataRepair.onclick();
  assert.equal(ui.canLeave().ok, false);
  runtime.active.scene = "gacha/gacha_top";
  const drawDuringRepair = ui.drawFromScene("rare_gacha_1");
  runtime.active.scene = "title";
  assert.equal((await drawDuringRepair).ok, false);
  await repairing;
  assert.equal(ui.canLeave().ok, true);
  runtime.gameAssets.gachaReady = () => ({ok:false,kind:"invalid_published_data"});
  ui.setScene("gacha/gacha_top");
  await dataRepair.onclick();
  assert.deepEqual(repairRequests, [true, false]);
  runtime.active.scene = "gacha/gacha_top";
  let quote;
  runtime.gameAssets.quoteDraw = () => new Promise(resolve => { quote = resolve; });
  const pendingDraw = ui.drawFromScene("rare_gacha_1");
  assert.match(drawProgress.textContent, /抽選条件/);
  assert.equal(ui.canLeave().ok, false);
  quote({ok:false, error:"Quote unavailable"});
  assert.equal((await pendingDraw).ok, false);
  assert.equal(drawProgress.hidden, true);
  runtime.active.scene = "title";
  runtime.offlineEconomy.value = {
    latestDraw:null, recoveredDraw:null, inventory:{ok:true},
    lookupFailure:{ok:false, kind:"receipt_missing", error:"Saved draw not found"},
  };
  ui.setScene("gacha/gacha_top");
  assert.equal(status.hidden,true);
  assert.equal(retry.hidden, true);
  runtime.offlineEconomy.value = {latestDraw:null, inventory:{ok:false,error:"sync failed"}};
  runtime.active.scene = "gacha/gacha_top";
  const blockedDraw = ui.drawFromScene("rare_gacha_1");
  runtime.active.scene = "title";
  assert.equal((await blockedDraw).code,"GACHA_INVENTORY_SYNC_REQUIRED");
  assert.equal(retry.hidden,false);
  assert.match(status.textContent,/GACHA_INVENTORY_SYNC_FAILED/);
  const older = ui.refreshOfflineEconomy(12, true);
  const newer = ui.refreshOfflineEconomy(15, true);
  const receipt = id => ({ok:true,value:{receipt:{gacha_operation_id:id,awarded:[
    {character_id:1001,owned_instance_id:3}, {character_id:11001,owned_instance_id:4},
  ]},receiptIds:[15,12]}});
  receiptRequests.get(12)(receipt(12));
  await older;
  assert.equal(runtime.offlineEconomy.value.latestDraw,null);
  const repeated = ui.refreshOfflineEconomy(15, true);
  receiptRequests.get(15)(receipt(15));
  await Promise.all([newer,repeated]);
  assert.equal(runtime.offlineEconomy.value.latestDraw.gacha_operation_id,15);
  assert.equal(retry.hidden,true);
  assert.equal(status.hidden,true);
  runtime.gameAssets.hasVerifiedCharacterMaster = false;
  const lookupFailure = ui.refreshOfflineEconomy(12, true);
  receiptRequests.get(12)({ok:false,error:"sync failed",kind:"recovery_required",
    exception:new DOMException("sync failed", "QuotaExceededError")});
  await lookupFailure;
  assert.equal(retry.hidden,false);
  assert.match(status.textContent, /空き容量.*\nエラーコード：STORAGE_FULL/);
  assert.equal(runtime.offlineEconomy.value.latestDraw,null);
  const retryLookup = retry.onclick();
  receiptRequests.get(12)(receipt(12));
  await retryLookup;
  assert.equal(runtime.offlineEconomy.value.latestDraw.gacha_operation_id,12);
  const nextReceipt = ui.refreshOfflineEconomy(15, true);
  receiptRequests.get(15)(receipt(15));
  await nextReceipt;
  assert.equal(gachaControls.hidden,false);
  const obsoleteReceipt = ui.refreshOfflineEconomy(16, true);
  ui.setScene("title");
  ui.setScene("gacha/gacha_top");
  receiptRequests.get(16)(receipt(16));
  await obsoleteReceipt;
  assert.equal(runtime.offlineEconomy.value.latestDraw.gacha_operation_id,15);
  ui.setScene("title");
  assert.equal(gachaControls.hidden, true);
  runtime.active = {scene:"user/unit/character_list"};
  ui.setScene("user/unit/character_list");
  await ui.refreshOfflineEconomy(null,true);
  assert.deepEqual(displayed.map(row => row.owned_instance_id), [3,4]);
  inventorySyncFailed = true;
  await ui.refreshOfflineEconomy(null,true);
  assert.match(inventoryErrors.at(-1).error, /GACHA_INVENTORY_SYNC_FAILED/);
  assert.deepEqual(displayed, []);
  inventorySyncFailed = false;
  await ui.refreshOfflineEconomy(null,true);
  assert.deepEqual(displayed.map(row => row.owned_instance_id), [3,4]);
  ui.setScene("unit_enhance");
  assert.deepEqual(displayed, []);
  assert.equal(enhancement.hidden,false);
});

test("Item balances stay off the home screen and ignore obsolete reads", async t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => saved ? Object.defineProperty(globalThis, "document", saved) : delete globalThis.document);
  const createElement = () => ({children:[], append(...nodes) { this.children.push(...nodes); }});
  const progress = {...createElement(), replaceChildren() { this.children = []; }};
  const controls = new Map([["[role=status]", {}], ["[data-item-balances]", progress]]);
  const panel = {hidden:true, querySelector:selector => controls.get(selector)};
  Object.defineProperty(globalThis, "document", {configurable:true, value:{
    querySelector:() => panel, addEventListener(){}, removeEventListener(){}, createElement,
  }});
  const pending = [];
  const gameAssets = {questCatalogRevision:"first", itemInventory() {
    return new Promise(resolve => pending.push(resolve));
  }};
  const runtime = {gameAssets};
  const view = installOfflineItemView(runtime, {
    current:() => true,
  });
  try {
    view.setScene("title");
    assert.equal(panel.hidden,true);
    view.setScene("user/home");
    assert.equal(panel.hidden,true);
    assert.equal(pending.length,0);
    const load = view.setScene("item_list");
    assert.equal(panel.hidden,false);
    gameAssets.questCatalogRevision = "second";
    const data = amount => ({ok:true,value:[{name:"Gold",amount}]});
    pending.shift()(data(1));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(progress.children,[]);
    pending.shift()(data(2));
    await load;
    assert.equal(progress.children[0].textContent,"Gold：2");
    const obsolete = view.refresh();
    const newest = view.refresh();
    pending.pop()(data(4));
    await newest;
    pending.pop()(data(3));
    await obsolete;
    assert.equal(progress.children[0].textContent,"Gold：4");
    const replaced = view.refresh();
    runtime.gameAssets = {...gameAssets};
    pending.shift()(data(5));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(progress.children,[]);
    pending.shift()(data(6));
    await replaced;
    assert.equal(progress.children[0].textContent,"Gold：6");
  } finally { view.dispose(); }
});

test("one Scene draw samples every ready animation at the same instant", () => {
  const clock = new core.SceneViewCore();
  const samples = [];
  const order = ["animation.first", "animation.second"].map(ref => ({
    ref, pending:true, animation:{evaluate(seconds) {
      assert.equal(seconds, 0);
      return {finished:true, nodes:[]};
    }},
  }));
  const visible = new Map(order.map(model => [model.ref, true]));
  const view = {logic(_state, method, ref, now) {
    samples.push(now);
    return JSON.parse(clock.call(method, JSON.stringify([ref, now]))).value;
  }};
  try {
    const result = buildSceneNodes(view, {models:new Map(), order}, visible);
    assert.equal(result.running, false);
    assert.equal(samples.length, 2);
    assert.equal(samples[0], samples[1]);
  } finally {
    clock.free();
  }
});

test("Scene labels reuse a measured fallback raster and release it with the scene", t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => saved ? Object.defineProperty(globalThis, "document", saved) : delete globalThis.document);
  let allocated = 0;
  const drawn = [];
  Object.defineProperty(globalThis, "document", {configurable:true, value:{createElement() {
    allocated++;
    const context = {measureText:() => ({actualBoundingBoxLeft:5,actualBoundingBoxRight:5,actualBoundingBoxAscent:8,actualBoundingBoxDescent:2}),
      fillText:(...args) => drawn.push(args)};
    return {getContext:() => context};
  }}});
  const prepared = [], released = [];
  const renderer = {prepareImages:images => prepared.push(...images), release:image => released.push(image)};
  const view = {renderer, onError:(_message,_code,detail) => { throw detail.exception; }};
  const label = {text:"A",font:"test.ttf",font_size:24,color:"#FFFFFFFF",offset_x:1,offset_y:2};
  const first = {data:{texts:[label]},ref:"ui.image.first"};
  const second = {data:{texts:[{...label,offset_x:8}]},ref:"ui.image.second"};
  const state = {scene:{scene:"test"}};
  prepareSceneLabels(view,state,first);
  prepareSceneLabels(view,state,second);
  assert.equal(allocated,1);
  assert.equal(first.labels[0],second.labels[0]);
  assert.equal(prepared.length,1);
  assert.deepEqual(drawn,[["A",5,8]]);
  disposeSceneLabels(state,renderer);
  assert.deepEqual(released,prepared);
});

test("lazy Scene redraw reports the failed asset without rejecting its load task", async () => {
  const state = {scene:{scene:"user/home"}, ready:new Set(), images:new Set()};
  const model = {kind:"image", ref:"ui.image.lazy", data:{file:"./assets/ui/lazy.png"}};
  const exception = new Error("Redraw failed");
  const errors = [];
  await loadSceneModel({
    current:state, renderer:{prepareImages() {}},
    refresh() { throw exception; },
    onError:(...args) => errors.push(args),
  }, state, model, {image:async () => ({width:10,height:10})});
  assert.equal(state.ready.has(model.ref), true);
  assert.deepEqual(errors, [["Redraw failed", "GRAPHICS_DRAW_FAILED",
    {exception, path:model.data.file, reference:model.ref, scene:"user/home"}]]);
});

test("cancelled battle Scene preparation releases decoded button images without publishing them", async () => {
  const controller = new AbortController();
  const released = [];
  const bitmap = {close() { released.push("closed"); }};
  const state = {signal:controller.signal, ready:new Set()};
  const model = {kind:"button", ref:"ui.button.begin", data:{state:{
    idle:{file:"./assets/ui/idle.png", uv:{u0:0,v0:0,u1:1,v1:1}},
    "on push":{file:"./assets/ui/push.png", uv:{u0:0,v0:0,u1:1,v1:1}},
  }}};
  await loadSceneModel({
    renderer:{release:resource => released.push(resource), prepareImages:() => assert.fail("Cancelled bitmap uploaded")},
  }, state, model, {
    image(source, {signal}) {
      assert.equal(signal, controller.signal);
      assert.equal(source.file, "./assets/ui/idle.png");
      controller.abort();
      return bitmap;
    },
  });
  assert.deepEqual(released, [bitmap, "closed"]);
  assert.equal(state.ready.size, 0);
  assert.equal(model.error, undefined);
});

test("independent button reads start together and release an image arriving after failure", async () => {
  const started = [];
  const released = [];
  let rejectIdle, resolvePressed;
  const bitmap = {width:16,height:16,close(){ released.push("closed"); }};
  const state = {ready:new Set()};
  const model = {kind:"button", ref:"ui.button.begin", data:{state:{
    idle:{file:"./assets/ui/idle.png", uv:{u0:0,v0:0,u1:1,v1:1}},
    "on push":{file:"./assets/ui/push.png", uv:{u0:0,v0:0,u1:1,v1:1}},
  }}};
  const load = loadSceneModel({renderer:{release:image => released.push(image),
    prepareImages:() => assert.fail("Failed button uploaded")}}, state, model, {
    image(source) {
      started.push(source.file);
      return new Promise((resolve, reject) => {
        if (source.file.endsWith("idle.png")) rejectIdle = reject;
        else resolvePressed = resolve;
      });
    },
  });
  assert.deepEqual(started, ["./assets/ui/idle.png", "./assets/ui/push.png"]);
  rejectIdle(new Error("Missing idle image"));
  await load;
  assert.equal(model.loadFailure.path, "./assets/ui/idle.png");
  assert.equal(state.ready.size, 0);
  resolvePressed(bitmap);
  await Promise.resolve();
  assert.deepEqual(released,[bitmap,"closed"]);
});

test("runtime scene reads reject missing and modified entries in the active cache", async () => {
  const source = '{"synthetic":true}';
  const files = [{
    path: "assets/scene/title.json",
    size_bytes: Buffer.byteLength(source),
    sha256: createHash("sha256").update(source).digest("hex"),
  }];
  let cached;
  const cache = {match: async url => {
    assert.equal(url.href, "https://client.invalid/assets/scene/title.json");
    return cached;
  }};
  const read = (name = "title") => readVerifiedScene(cache, files, "https://client.invalid/", "assets/scene/" + name + ".json");
  assert.equal((await read("other")).diagnostic, "unlisted_scene");
  assert.equal((await read()).diagnostic, "missing_file");
  cached = new Response("{}");
  assert.equal((await read()).diagnostic, "size_mismatch");
  cached = new Response(source.replace("true", "null"));
  assert.equal((await read()).diagnostic, "hash_mismatch");
  cached = new Response(source);
  assert.equal(new TextDecoder().decode((await read()).value), source);
});

test("shared Scene file reads track completion and cancellation per binding", async () => {
  const assets = new SceneAssets({localAssetSource:true});
  assets.readFile = async () => new Blob([dictionaryText("images", "Sample.PNG")]);
  await assets.paths("png");
  let finishRead, count = 0;
  assets.readFile = () => {
    count++;
    return new Promise(resolve => { finishRead = resolve; });
  };
  const cancelled = assets.trackAssetReads();
  const live = assets.trackAssetReads();
  const canonical = "./assets/images/Sample.PNG";
  const first = assets.file(canonical, {signal:cancelled.signal});
  const rejected = assert.rejects(first, {name:"AbortError"});
  const second = assets.file("./assets/images/sample.png", {signal:live.signal});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 1);
  assert.deepEqual([...cancelled.paths], [canonical]);
  assert.deepEqual([...live.paths], [canonical]);
  cancelled.cancel();
  finishRead(new Blob(["fixture"]));
  await rejected;
  assert.equal(await (await second).text(), "fixture");
  assert.equal(cancelled.completed.size, 0);
  assert.deepEqual([...live.completed], [canonical]);
  live.finish();
  const older = assets.file(canonical);
  await new Promise(resolve => setImmediate(resolve));
  const finishOlder = finishRead;
  assets.invalidateRuntimeAssets("synthetic revision");
  const current = assets.file(canonical);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 3);
  finishOlder(new Blob(["previous revision"]));
  finishRead(new Blob(["current revision"]));
  await older;
  assert.equal(await (await current).text(), "current revision");
});

test("concurrent Scene file reads start in shared plan order", async t => {
  const assets = new SceneAssets({localAssetSource:true});
  assets.readFile = async () => new Blob([dictionaryText("images", "optional.png", "required.png", "texture.png")]);
  await assets.paths("png");
  const started = [];
  assets.readFile = async parts => {
    started.push(parts.at(-1));
    return new Blob(["fixture"]);
  };
  const schedule = sceneFileReadQueue([
    {path:"images/Required.PNG", required:false}, {path:"images/optional.png", required:false},
    {path:"images/required.png", required:true},
  ], new Set(["animation.critical"]));
  t.after(() => schedule.dispose());
  const bindings = [assets.trackAssetReads(undefined, schedule),
    assets.trackAssetReads(undefined, schedule, "animation.critical")];
  try {
    await Promise.all([
      assets.file("./assets/images/optional.png", {signal:bindings[0].signal}),
      assets.file("./assets/images/texture.png", {signal:bindings[1].signal}),
      assets.file("./assets/images/required.png", {signal:bindings[0].signal}),
    ]);
    assert.deepEqual(started, ["required.png", "texture.png", "optional.png"]);
  } finally {
    for (const binding of bindings) binding.finish();
  }
  started.length = 0;
  assets.image = async ({file}, options) => {
    await assets.file(file, options);
    return {file,width:16,height:16,close(){}};
  };
  const state = {ready:new Set(), images:new Set()};
  const model = {kind:"button", ref:"ui.button.order", data:{state:{
    idle:{file:"./assets/images/optional.png",uv:{u0:0,v0:0,u1:1,v1:1}},
    "on push":{file:"./assets/images/required.png",uv:{u0:0,v0:0,u1:1,v1:1}},
  }}};
  await loadSceneModel({renderer:{prepareImages(){},release(){}}}, state, model, assets, schedule);
  assert.equal(state.ready.has(model.ref), true);
  assert.deepEqual(started, ["required.png", "optional.png"]);
  assert.equal(model.states.get("idle").image.file, "./assets/images/optional.png");
  assert.equal(model.states.get("on push").image.file, "./assets/images/required.png");
  const stopStream = trackPcmStream();
  const finishRefill = beginPcmRefill();
  let waited = false;
  try {
    const reading = schedule("images/required.png", () => { waited = true; });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(waited, false);
    finishRefill();
    await reading;
    assert.equal(waited, true);
  } finally {
    finishRefill();
    stopStream();
  }
  const queued = schedule("images/required.png", () => assert.fail("Disposed read started"));
  schedule.dispose();
  await assert.rejects(queued, {name:"AbortError"});
  await assert.rejects(schedule("images/required.png", () => assert.fail("Disposed read started")), {name:"AbortError"});
});

test("owned Scene cards use game materials and require a continuous one-second touch", async () => {
  let time = 0, sequence = 0;
  const pending = new Map();
  function advance(ms) {
    time += ms;
    for (const [id, timer] of pending) {
      if (timer.due > time) continue;
      pending.delete(id);
      timer.callback();
    }
  }
  const frame = {ref:"ui.image.card_frame", matrix:[1,0,0,1,-500,170],
    geometry:{width:180,height:180}, clip:{x:-640,y:-260,width:1280,height:520}, image:{width:360,height:360}};
  const layout = (count, offset, listFrame = frame) => JSON.parse(core.render_geometry("characterListLayout", JSON.stringify([listFrame,count,offset]))).value;
  const firstRow = [[0,0,0],[1,200,0],[2,400,0],[3,600,0],[4,800,0],[5,1000,0]];
  assert.deepEqual(layout(9999,0).cards.slice(0,7), [...firstRow,[6,0,-180]]);
  assert.deepEqual(layout(8,0,{...frame,clip:{...frame.clip,width:1000}}).cards,
    [...firstRow,[6,0,-180],[7,200,-180]]);
  assert.equal(layout(9999,1e9).cards.at(-1)[0],9998);
  assert.equal(layout(1,1e9).offset,0);

  const sceneCanvas = new EventTarget();
  sceneCanvas.ownerDocument = new EventTarget();
  const sceneState = {scene:{scene:CHARACTER_LIST_SCENE}};
  const marker = {...frame,ref:"ui.image.leader",matrix:[1,0,0,1,-514,219],geometry:{width:20,height:20}};
  const viewport = {scale:1,cx:640,cy:360,left:0,top:0,width:1280,height:720};
  const renderer = {canvas:sceneCanvas,view:viewport,release(){},hit(node,x,y) {
    return JSON.parse(core.render_geometry("hit",JSON.stringify([node,viewport,{left:0,top:0},x,y]))).value;
  }};
  let sceneNodes;
  const view = {renderer,current:sceneState,layers:() => [sceneState],refresh() {
    sceneNodes = [frame,marker]; controller.frame(sceneState,sceneNodes);
  }};
  const sceneSelected = [];
  let imageReads = 0, imageReleases = 0, fallbackReads = 0;
  const sharedPortrait = {width:128,height:128};
  const awakenedPortrait = {width:128,height:128};
  const controller = createCharacterListScene(view, {readCard:async (id, awakenings) => {
    assert.equal(id,1001);
    imageReads++; return {image:awakenings === 0 ? sharedPortrait : awakenedPortrait,release(){ imageReleases++; }};
  }, readFallback:async () => { fallbackReads++; return {ok:true,value:null}; },
    readInitialRecords:async () => ({ok:true,value:[]}), select:selection => sceneSelected.push(selection),
    showError:message => assert.fail(message), now:() => time,
    schedule(callback,delay) { const id = ++sequence; pending.set(id,{callback,due:time+delay}); return id; },
    unschedule:id => pending.delete(id)});
  await controller.prepare(sceneState, [frame]);
  assert.equal(fallbackReads,0);
  assert.equal(imageReads,0);
  controller.disposePreparation(sceneState);
  const rows = Array.from({length:30},(_,index) => ({owned_instance_id:index+1,character_id:1001,limit_break:index % 2,
    card_marks:{leader:index === 1}}));
  controller.setRecords(rows);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(imageReads,2);
  assert.equal(sceneNodes.some(node => node.ref.endsWith("-label")), false);
  const portraits = sceneNodes.filter(node => node.ref.endsWith("-portrait"));
  assert.equal(portraits.length,layout(rows.length,0).cards.length);
  assert.ok(portraits.every(node => node.image === (Number(node.ref.split("-")[2]) % 2 ? sharedPortrait : awakenedPortrait)));
  assert.equal(sceneNodes.filter(node => node.ref === "owned-card-2-leader").length,1);
  assert.deepEqual(sceneNodes.find(node => node.ref === "owned-card-2-leader").matrix,[1,0,0,1,-314,219]);
  assert.equal(sceneNodes.some(node => node.ref === "ui.image.leader"),false);
  function scenePointer(type,x,y) {
    const event = new Event(type,{cancelable:true});
    for (const [key,value] of Object.entries({pointerType:"touch",button:0,pointerId:1,clientX:x,clientY:y}))
      Object.defineProperty(event,key,{value});
    sceneCanvas.dispatchEvent(event);
  }
  try {
    scenePointer("pointerdown",320,190); advance(999); scenePointer("pointerup",320,190);
    assert.deepEqual(sceneSelected,[]);
    scenePointer("pointerdown",320,190); advance(1000); scenePointer("pointerup",320,190);
    assert.deepEqual(sceneSelected,[{owned_instance_id:2,character_id:1001}]);
    for (const cancellation of ["pointercancel", "lostpointercapture"]) {
      scenePointer("pointerdown",320,190); advance(999); scenePointer(cancellation,320,190); advance(1);
      assert.equal(sceneSelected.length,1);
    }
    scenePointer("pointerdown",320,190); advance(500); scenePointer("pointermove",320,90); advance(500);
    scenePointer("pointerup",320,90);
    assert.equal(sceneSelected.length,1);
    assert.equal(controller.offset,100);
  } finally { controller.dispose(); }
  assert.equal(imageReleases,2);
});

test("touch release activates once and releases browser capture", async () => {
  const captures=new Set(),activations=[],effects=[],errors=[],listeners=new Map();
  const canvas={
    addEventListener(type, handler){listeners.set(type, handler);},
    removeEventListener(type){listeners.delete(type);},
    setPointerCapture(id){captures.add(id);},
    hasPointerCapture(id){return captures.has(id);},
    releasePointerCapture(id){captures.delete(id);},
  };
  const state={models:new Map([["ui.button.a",{data:{}}]])};
  const view={renderer:{canvas,nodes:[{interactive:true,ref:"ui.button.a"}],hit:(_node,x)=>x<10},current:state,sequence:0,refresh(){},
    logic(_state, method, ref) {
      assert.deepEqual([method,ref],["effectReference","ui.button.a"]);
      return "se.confirm";
    },
    playAudio(_state, reference, kind) { effects.push([reference,kind]); },
    activate(reference, id, playEffect) {
      activations.push([reference,id]);
      playEffect();
      return {ok:true,value:null};
    },onError:error=>errors.push(error)};
  const input=new SceneInput(view),event={pointerId:1,pointerType:"touch",button:0,clientX:0,clientY:0};
  try {
    const button = view.renderer.nodes[0];
    button.image = {};
    for (const type of ["contextmenu", "dragstart"]) {
      let prevented = false;
      const operation = {...event, preventDefault() { prevented = true; }};
      listeners.get(type)(operation);
      assert.equal(prevented, true);
      prevented = false;
      view.renderer.nodes.push({image:{}, sceneText:true});
      listeners.get(type)(operation);
      assert.equal(prevented, false);
      view.renderer.nodes.pop();
      listeners.get(type)({...operation, clientX:20});
      assert.equal(prevented, false);
    }
    input.press(event);
    view.renderer.pointerLayoutCurrent = () => false;
    input.release(event);
    assert.equal(captures.size,0);
    assert.deepEqual(activations,[]);
    delete view.renderer.pointerLayoutCurrent;
    input.press(event);
    assert.equal(input.pointer.ref,"ui.button.a");
    input.release({...event,pointerId:2,getCoalescedEvents:() => assert.fail("Only the owning Pointer is hit-tested")});
    assert.equal(captures.has(1),true);
    input.release(event);
    input.release(event);
    assert.deepEqual(activations,[["ui.button.a",1]]);
    assert.equal(captures.size,0);
    input.press(event);
    input.move({...event,getCoalescedEvents:() => [{clientX:20,clientY:0},event]});
    assert.equal(input.pointer,null);
    input.release(event);
    assert.deepEqual(activations,[["ui.button.a",1]]);
    input.press(event);
    input.release({...event,getCoalescedEvents:() => [{clientX:20,clientY:0},event]});
    assert.equal(input.pointer,null);
    assert.equal(captures.size,0);
    assert.deepEqual(activations,[["ui.button.a",1]]);
    for (const type of ["pointercancel", "lostpointercapture"]) {
      input.press(event);
      listeners.get(type)({...event, pointerId:2});
      assert.equal(input.pointer?.id, 1);
      listeners.get(type)(event);
      assert.equal(input.pointer, null);
      input.release(event);
      assert.deepEqual(activations,[["ui.button.a",1]]);
    }
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(errors,[]);
    assert.deepEqual(effects,[["se.confirm","se"]]);
    let finish;
    view.activate = () => new Promise(resolve => { finish = resolve; });
    input.press(event);
    input.release(event);
    view.current = {...state};
    finish({ok:false,error:"Obsolete scene failure"});
    await Promise.resolve();
    assert.deepEqual(errors,[]);
    view.playAudio = () => { throw new Error("Audio failed"); };
    view.activate = (_ref, _id, playEffect) => {
      playEffect();
      throw new Error("Current scene failure");
    };
    input.press(event);
    input.release(event);
    assert.deepEqual(errors,["Audio failed","Current scene failure"]);
    view.activate = ref => activations.push([ref,view.sequence]);
    canvas.releasePointerCapture = id => {
      captures.delete(id);
      throw new DOMException("Pointer ended before capture release", "NotFoundError");
    };
    input.press(event);
    input.release(event);
    input.release(event);
    assert.deepEqual(activations,[["ui.button.a",1],["ui.button.a",4]]);
    assert.equal(captures.size,0);
    view.refresh = () => { throw new Error("Pressed redraw failed"); };
    input.press(event);
    assert.equal(input.pointer,null);
    assert.equal(captures.size,0);
    view.refresh = () => {};
    input.press(event);
    view.refresh = () => { throw new Error("Release redraw failed"); };
    input.release(event);
    assert.equal(input.pointer,null);
    assert.equal(captures.size,0);
    assert.deepEqual(activations,[["ui.button.a",1],["ui.button.a",4]]);
    assert.deepEqual(errors.slice(-2), ["Pressed redraw failed", "Release redraw failed"]);
  } finally {input.destroy();}
});

test("HTML game overlays use the visible Scene margins after rotation", t => {
  const stored = new Map();
  let dimensions = {width:360,height:640};
  const descriptors = ["window", "getComputedStyle"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis,key)]);
  Object.defineProperty(globalThis, "window", {configurable:true,value:{devicePixelRatio:1}});
  Object.defineProperty(globalThis, "getComputedStyle", {configurable:true,value:() => ({
    getPropertyValue:side => ["--safe-left", "--safe-right"].includes(side) ? "20px" : "0px",
  })});
  t.after(() => {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis,key,descriptor);
      else delete globalThis[key];
    }
  });
  const renderer = Object.create(WebGLRenderer.prototype);
  renderer.canvas = {getBoundingClientRect:() => dimensions,
    parentElement:{style:{setProperty:(key,value) => stored.set(key,value)}}};
  renderer.layout();
  assert.equal(stored.get("--game-left"), "20px");
  assert.equal(stored.get("--game-right"), "20px");
  assert.equal(stored.get("--game-top"), "230px");
  assert.equal(stored.get("--game-bottom"), "230px");
  const view = renderer.view;
  const revision = renderer.pointerLayoutRevision;
  dimensions = {...dimensions,left:15};
  window.devicePixelRatio = 2;
  renderer.layout();
  assert.equal(renderer.view, view);
  assert.notEqual(renderer.pointerLayoutRevision, revision);
  assert.equal(renderer.canvas.width, 720);
  dimensions = {width:1600,height:720};
  renderer.layout();
  assert.equal(stored.get("--game-left"), "160px");
  assert.equal(stored.get("--game-right"), "160px");
  assert.equal(stored.get("--game-top"), "0px");
  assert.equal(stored.get("--game-bottom"), "0px");
  renderer.maxPixelRatio = 1;
  renderer.layout();
  assert.equal(renderer.canvas.width,1600);
  assert.equal(renderer.canvas.height,720);
  assert.equal(stored.get("--game-left"), "160px");
});

test("the first tap after a canvas resize or safe-area change uses the redrawn button bounds", t => {
  const renderer = Object.create(WebGLRenderer.prototype);
  const drawnRect = {left:10,top:20,width:100,height:60};
  const currentRect = {...drawnRect};
  renderer.rect = drawnRect;
  renderer.canvas = {getBoundingClientRect:() => currentRect, addEventListener(){}, removeEventListener(){}};
  renderer.view = {left:0,top:0,width:100,height:60,cx:50,cy:30,scale:1};
  const node = {ref:"ui.button.resize",interactive:true,matrix:[2,0,0,0.5,0,0],
    geometry:{width:20,height:20}};
  renderer.nodes = [node];
  const activations = [];
  const input = new SceneInput({renderer, current:{models:new Map()}, sequence:0, refresh(){},
    activate(reference){activations.push(reference);}});
  assert.equal(renderer.hit(node,60,50),true);
  assert.equal(renderer.hitViewport(60,50),true);
  const disabled = {...node, ref:"ui.button.disabled", button:true, interactive:false};
  renderer.nodes = [{...node, interactive:false}, disabled, {...node, visible:false}, node];
  assert.deepEqual(renderer.hitButtons(60,50), [disabled, node]);
  renderer.nodes = [node];
  const layout = renderer.layout;
  renderer.layout = () => {};
  renderer.drawSprites = () => {};
  let drawError = 1282;
  renderer.gl = {NO_ERROR:0, viewport(){}, disable(){}, clearColor(){}, clear(){},
    useProgram(){}, bindVertexArray(){}, activeTexture(){}, getError:() => drawError};
  const held = {pointerId:1,button:0,clientX:60,clientY:50};
  input.press(held);
  assert.equal(input.pointer?.ref, node.ref);
  const beforeFailure = renderer.pointerLayoutRevision;
  assert.throws(() => renderer.draw(true), /WebGL draw failed/);
  assert.equal(renderer.hit(node,60,50),false);
  assert.equal(renderer.hitViewport(60,50),false);
  drawError = renderer.gl.NO_ERROR;
  renderer.draw(true);
  assert.notEqual(renderer.pointerLayoutRevision, beforeFailure);
  assert.equal(renderer.hit(node,60,50),true);
  input.release(held);
  assert.deepEqual(activations, []);
  renderer.layout = layout;
  currentRect.width = 60;
  currentRect.height = 100;
  assert.equal(renderer.hit(node,60,50),false);
  assert.equal(renderer.hitViewport(60,50),false);
  renderer.draw = propagate => {
    assert.equal(propagate, true);
    renderer.rect = {...currentRect};
    renderer.view = {left:0,top:0,width:60,height:100,cx:30,cy:50,scale:1};
  };
  try {
    const tap = {pointerId:1,button:0,clientX:58,clientY:70};
    input.press(tap);
    input.release(tap);
    assert.deepEqual(activations, [node.ref]);
    assert.equal(renderer.hit(node,58,76),false);
    assert.equal(renderer.hitViewport(40,70),true);
    const previous = Object.getOwnPropertyDescriptor(globalThis,"getComputedStyle");
    let bottomInset = "0px";
    t.after(() => previous ? Object.defineProperty(globalThis,"getComputedStyle",previous) : delete globalThis.getComputedStyle);
    Object.defineProperty(globalThis,"getComputedStyle",{configurable:true,value:() => ({
      getPropertyValue: key => key === "--safe-bottom" ? bottomInset : "0px",
    })});
    renderer.insets = {left:0,right:0,top:0,bottom:0};
    input.press(tap);
    bottomInset = "20px";
    input.release(tap);
    assert.deepEqual(activations,[node.ref]);
    renderer.draw = () => {
      renderer.insets.bottom = 20;
      renderer.view = {...renderer.view,height:80,cy:40};
    };
    const afterInsetChange = {...tap,clientY:60};
    input.press(afterInsetChange);
    input.release(afterInsetChange);
    assert.deepEqual(activations,[node.ref,node.ref]);
    input.press(afterInsetChange);
    currentRect.left += 2;
    assert.equal(renderer.hit(node,afterInsetChange.clientX,afterInsetChange.clientY),true);
    input.release(afterInsetChange);
    assert.deepEqual(activations,[node.ref,node.ref]);
    renderer.draw = () => { renderer.rect = {...currentRect}; };
    input.press(afterInsetChange);
    input.release(afterInsetChange);
    assert.deepEqual(activations,[node.ref,node.ref,node.ref]);
  } finally { input.destroy(); }
});

test("a redrawn layout cancels the held tap even if the release is inside the new bounds", t => {
  const globals = {window:{devicePixelRatio:1}, getComputedStyle:() => ({getPropertyValue:() => "0px"})};
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  let width = 480;
  const renderer = Object.create(WebGLRenderer.prototype);
  renderer.canvas = {getBoundingClientRect:() => ({left:0,top:0,width,height:300}),
    addEventListener(){}, removeEventListener(){}};
  const node = {ref:"ui.button.start",interactive:true,matrix:[1,0,0,1,0,0],geometry:{width:200,height:100}};
  renderer.nodes = [node];
  renderer.layout();
  let activations = 0;
  const input = new SceneInput({renderer, current:{models:new Map()}, sequence:0, refresh(){},
    activate() {activations++;}});
  try {
    const tap = {pointerId:1, button:0, clientX:240, clientY:150};
    input.press(tap);
    width = 500;
    renderer.layout();
    assert.equal(renderer.hit(node, tap.clientX, tap.clientY),true);
    input.release(tap);
    assert.equal(activations,0);
    input.press(tap);
    input.release(tap);
    assert.equal(activations,1);
  } finally { input.destroy(); }
});

test("page visibility and WebGL availability gate Quest input and progression", async t => {
  const globals = {window:new EventTarget(), document:new EventTarget()};
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(() => previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
  const events = [];
  const questVisibility = [];
  let discarded = 0;
  const renderer = {canvas:new EventTarget(), lost:false};
  const runtime = {
    gameAssets:{setQuestForeground(value) { questVisibility.push(value); }}, questPresentation:{setForeground() {}},
    questVoice:{setForeground() {}}, cancelQuestInput:() => events.push("cancel input"),
  };
  const dispose = installQuestForeground(runtime,{async setForeground(value) { events.push(value); }},
    {showError:() => assert.fail("Visibility change should succeed"), renderer, discardUnconfirmed:() => discarded++});
  t.after(dispose);
  await Promise.resolve();
  globals.document.hidden = true;
  globals.document.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(events,[true,"cancel input",false]);
  assert.equal(discarded,0);
  globals.document.hidden = false;
  globals.document.dispatchEvent(new Event("visibilitychange"));
  renderer.lost = true;
  renderer.canvas.dispatchEvent(new Event("webglcontextlost"));
  assert.deepEqual(events.slice(-2),["cancel input",true]);
  assert.equal(questVisibility.at(-1),false);
  renderer.lost = false;
  renderer.canvas.dispatchEvent(new Event("webglcontextrestored"));
  assert.deepEqual(questVisibility,[true,false,true,false,true]);
  assert.equal(discarded,1);
});

test("a button activates without pointer capture or a working audio device", () => {
  const listeners = new Map();
  const actions = [];
  const failures = [];
  const canvas = {
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const input = new SceneInput({
    renderer:{canvas, nodes:[{interactive:true, ref:"ui.button.title"}], hit:() => true},
    audio:{unlock() { throw new Error("No audio device"); }},
    current:{models:new Map([["ui.button.title", {data:{}}]])},
    logic:() => null,
    sequence:0,
    refresh() {},
    onError:(_message, code) => failures.push(code),
    activate(reference) { actions.push(reference); },
  });
  try {
    const event = {pointerId:1, button:0, clientX:0, clientY:0};
    listeners.get("pointerdown")(event);
    listeners.get("pointerup")(event);
    listeners.get("pointerdown")(event);
    listeners.get("pointerleave")(event);
    listeners.get("pointerup")(event);
    listeners.get("pointerdown")(event);
    listeners.get("webglcontextlost")();
    listeners.get("pointerup")(event);
    assert.deepEqual(actions, ["ui.button.title"]);
    assert.deepEqual(failures, Array(3).fill("AUDIO_PLAYBACK_FAILED"));
  } finally { input.destroy(); }
});

test("title background taps exclude buttons and wait for home entry validation", async () => {
  let ready = false;
  let authoredBackground = false;
  const checked = [];
  const canvas = {addEventListener(){}, removeEventListener(){}};
  const renderer = {canvas, nodes:[{button:true, interactive:false, ref:"ui.button.login"}],
    hit:(_node, x) => x === 20, hitViewport:x => x > 0};
  const view = {renderer, refresh(){}, sequence:0};
  const runtime = new SceneRuntime(core, {assets:fixtureAssets,
    setLoading:value => { view.loading = value; },
    checkEntry:name => {
      checked.push(name);
      return name === "title" || ready ? {ok:true} : {ok:false,error:"fallback unavailable"};
    },
    isCurrent:() => true,
    prepare:async scene => ({ok:true,value:{scene,models:new Map(),ready:new Set()}}),
    commit(state) { view.current = state; return {ok:true}; },
  }, async scene => ({ok:true,value:new TextEncoder().encode(wireSceneText({
    version:2,scene,assets:{bgm:{},se:{},background:authoredBackground && scene === "title" ?
      {main:{file:"./assets/background.png",button:{transition:{mode:"normal",scene:"user/home"}}}} : {},animation:{},
      ui:{image:{},button:{},"toggle button":{},window:{}}},asset_order:[],critical:[],prefetch:[],
  }))}));
  const index = ["user/home","title"].map(scene_name => ({scene_name, path:"./assets/scene/" + scene_name + ".json",
    scene_id:Number.parseInt(createHash("sha256").update(scene_name).digest("hex").slice(0,12),16)}));
  assert.equal(runtime.setIndex({scenes:index}).ok,true);
  assert.equal((await runtime.transition("title","version",1)).ok,true);
  let action;
  view.onError = () => {};
  view.activate = (reference, activationId) =>
    (action = runtime.activate(reference,{activationId,version:"version",generation:1}));
  const input = new SceneInput(view);
  const pointer = x => ({pointerId:1,button:0,clientX:x,clientY:50});
  try {
    for (const x of [0,20]) {
      input.press(pointer(x));
      input.release(pointer(x));
    }
    input.press(pointer(10));
    input.move(pointer(20));
    input.release(pointer(10));
    assert.equal(action,undefined);
    input.press(pointer(10));
    input.release(pointer(10));
    assert.equal((await action).error,"fallback unavailable");
    assert.equal(runtime.active.scene,"title");
    ready = true;
    input.press(pointer(10));
    input.release(pointer(10));
    assert.equal((await action).ok,true);
    assert.equal(runtime.active.scene,"user/home");
    assert.deepEqual(checked,["title","user/home","user/home"]);
    assert.equal((await runtime.transition("title", "version", 1)).ok,true);
    ready = false;
    assert.equal((await runtime.popScene("version",1)).ok,false);
    assert.equal(runtime.active.scene,"title");
    ready = true;
    const restored = await runtime.popScene("version",1);
    assert.equal(restored.value.scene,"user/home");
    assert.equal((await runtime.popScene("version",1)).ok,false);
    authoredBackground = true;
    assert.equal((await runtime.transition("title", "version", 1)).ok,true);
    renderer.nodes.unshift({button:true,interactive:true,ref:"background.main"});
    renderer.hit = (node, x) => node.ref === "background.main" ? x > 0 : x === 20;
    action = undefined;
    input.press(pointer(20));
    input.release(pointer(20));
    assert.equal(action,undefined);
    input.press(pointer(10));
    input.release(pointer(10));
    assert.equal((await action).ok,true);
    assert.equal(runtime.active.scene,"user/home");
  } finally { input.destroy(); }
});

test("Scene repair leaves business actions to a fresh input and ignores obsolete repairs", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis,"document");
  const nodes = new Map();
  const element = selector => {
    if (!nodes.has(selector)) nodes.set(selector,{hidden:true,disabled:false});
    return nodes.get(selector);
  };
  Object.defineProperty(globalThis,"document",{configurable:true,value:{querySelector:element}});
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,"document",previous);
    else delete globalThis.document;
  });
  let repair;
  let rejectDictionaries;
  let activations = 0;
  const repairErrors = [];
  const view = {current:{},onCommit() {}};
  const sceneAssets = {dictionaryGenerationId:null,
    prepareDictionaries:() => new Promise((_resolve, reject) => { rejectDictionaries = reject; })};
  const runRepairableAction = installSceneRetry(view,{
    runtime:{
      async activate() { activations++; return {ok:false,retryScene:"quest/quest_battle"}; },
      transition() { assert.fail("Repair must not enter the battle without its Controller"); },
    },
    distribution:{
      files:[{required_for:"scene",path:"assets/scene/quest/battle/quest_battle.json"}],
      sceneIndex:{scenes:[{scene_name:"quest/quest_battle", path:"./assets/scene/quest/battle/quest_battle.json"}]},
      repairScene:() => new Promise(resolve => { repair = resolve; }),
    },
    sceneAssets,
    current:() => true,
    showError:(...args) => repairErrors.push(args),
  });
  const retry = element("#scene-retry");
  const status = element("#scene-repair-status");
  const obsolete = view.activate("ui.button.begin",1);
  await Promise.resolve();
  view.current = {};
  view.onCommit("user/home");
  rejectDictionaries(new Error("obsolete dictionary failure"));
  assert.equal((await obsolete).ok,true);
  assert.equal(activations,0);
  assert.equal(retry.hidden,true);
  sceneAssets.dictionaryGenerationId = 1;
  const attempted = view.activate("ui.button.begin",2);
  assert.equal(view.activate("ui.button.begin",2),attempted);
  await attempted;
  assert.equal(retry.hidden,false);
  const retryHandler = retry.onclick;
  assert.equal(view.activate("ui.button.begin",2),attempted);
  assert.equal(retry.onclick,retryHandler);
  assert.equal(activations,1);
  const pending = retry.onclick();
  view.current = {};
  view.onCommit("user/home");
  repair({ok:true});
  await pending;
  assert.equal(status.hidden,true);
  assert.equal(retry.hidden,true);
  let actionCalls = 0;
  await runRepairableAction(async () => {
    actionCalls++;
    return {ok:false,retryScene:"quest/quest_battle"};
  });
  assert.equal(retry.hidden,false);
  const failed = retry.onclick();
  const failure = {ok:false, error:"size mismatch", diagnostic:"size_mismatch",
    logContext:{expected_size:10, actual_size:11, http_status:200}};
  repair(failure);
  await failed;
  assert.equal(repairErrors.length, 1);
  assert.equal(repairErrors[0][2], "SCENE_DOWNLOAD_FAILED");
  assert.equal(repairErrors[0][3], failure);
  const next = retry.onclick();
  repair({ok:true});
  await next;
  assert.equal(status.hidden,false);
  assert.equal(retry.hidden,true);
  assert.equal(actionCalls,1);
});

test("Stopping a Scene runtime disposes a late preparation without publishing it", async () => {
  let completePreparation;
  let startPreparation;
  const preparing = new Promise(resolve => { startPreparation = resolve; });
  const prepared = {ready:new Set()};
  const loading = [];
  const disposed = [];
  const scene = {version:2,scene:"title",assets:{bgm:{},se:{},background:{},animation:{},
    ui:{image:{},button:{},"toggle button":{},window:{}}},asset_order:[],critical:[],prefetch:[]};
  const runtime = new SceneRuntime(core, {assets:fixtureAssets,
    setLoading(value) { loading.push(value); },
    checkEntry:() => ({ok:true}),
    isCurrent:() => true,
    prepare(_scene, _ticket, {signal}) {
      return new Promise(resolve => {
        completePreparation = resolve;
        startPreparation(signal);
      });
    },
    commit() { assert.fail("A stopped runtime cannot publish a Scene"); },
    dispose(value) { disposed.push(value); },
  }, () => ({ok:true,value:Buffer.from(wireSceneText(scene))}));
  const scene_id = Number.parseInt(createHash("sha256").update("title").digest("hex").slice(0,12),16);
  assert.equal(runtime.setIndex({scenes:[{scene_name:"title", path:"./assets/scene/title.json", scene_id}]}).ok, true);
  const transition = runtime.transition("title", "version", 1);
  const signal = await preparing;
  assert.equal(signal.aborted, false);
  runtime.release();
  assert.equal(signal.aborted, true);
  completePreparation({ok:true,value:prepared});
  assert.equal((await transition).ok, false);
  assert.deepEqual(disposed, [prepared]);
  assert.deepEqual(loading, [true]);
});

test("Scene preparation can bind only the current transition ticket for its scene", () => {
  const runtime = new core.SceneRuntimeCore();
  const view = new core.SceneViewCore();
  const runtimeCall = (method, ...args) => JSON.parse(runtime.call(method, JSON.stringify(args)));
  const viewCall = (method, ...args) => JSON.parse(view.call(method, JSON.stringify(args)));
  const scene = {version:2, scene:"title", assets:{bgm:{}, se:{}, background:{}, animation:{},
    ui:{image:{}, button:{}, "toggle button":{}, window:{}}}, asset_order:[], critical:["background.main"], prefetch:[]};
  scene.assets.background.main = {file:"./assets/title.png"};
  const scenes = ["title", "user/home"].map(scene_name => ({scene_name, path:"./assets/scene/" + scene_name + ".json",
    scene_id:Number.parseInt(createHash("sha256").update(scene_name).digest("hex").slice(0,12),16)}));
  try {
    assert.equal(runtimeCall("setIndex", {scenes}).ok, true);
    const first = runtimeCall("beginTransition", "title", "build", 3).value;
    assert.equal(runtimeCall("finishTransition", first, false).ok, true);
    const second = runtimeCall("beginTransition", "user/home", "build", 3).value;
    assert.equal(viewCall("initialize", scene).ok, true);
    assert.throws(() => runtime.bind_preparation(view, JSON.stringify(first)));
    assert.throws(() => runtime.bind_preparation(view, JSON.stringify(second)));
    assert.equal(runtimeCall("finishTransition", second, false).ok, true);
    const current = runtimeCall("beginTransition", "title", "build", 3).value;
    runtime.bind_preparation(view, JSON.stringify(current));
    assert.throws(() => runtime.bind_preparation(view, JSON.stringify(current)));
    assert.deepEqual(viewCall("loadPlan", scene, null, false, false, []).value,
      {ready:false, missing:"background.main"});
    assert.equal(viewCall("loadPlan", scene, null, false, false, ["background.main"]).ok, false);
    const invalid = [["background.main", ["../title.png"]]];
    assert.equal(viewCall("loadPlan", scene, null, false, false, invalid).ok, false);
    const unfinished = [["background.main", ["./assets/title.png"], [], true]];
    assert.deepEqual(viewCall("loadPlan", scene, null, false, false, unfinished).value,
      {ready:false, missing:"background.main", missingPath:"./assets/title.png"});
    const ready = [["background.main", ["./assets/title.png", "./assets/title.png"]]];
    assert.equal(viewCall("loadPlan", scene, null, false, false, ready).value.ready, true);
    const verify = (name, resources, identity = current) =>
      runtimeCall("verifyPrepared", current, name, identity, scene.critical, resources);
    assert.equal(verify("user/home", scene.critical).value, false);
    assert.equal(verify("title", scene.critical, {...current,generation:4}).error, "stale Scene completion");
    assert.equal(verify("title", scene.critical).value, true);
    assert.equal(verify("title", []).value, false);
    assert.equal(runtimeCall("finishTransition", current, true).ok, false);
    assert.equal(runtimeCall("isPending", current).value, true);
    assert.equal(verify("title", scene.critical).value, true);
    assert.equal(runtimeCall("finishTransition", current, true).ok, true);
    assert.equal(runtimeCall("isPending", current).value, false);
  } finally {
    runtime.free();
    view.free();
  }
});

test("Rust Scene state releases failed transitions and validates binding identity", async () => {
  const needsCrypto = !globalThis.crypto;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  if (needsCrypto) Object.defineProperty(globalThis, "crypto", {value:webcrypto,configurable:true});
  try {
    const id = Number.parseInt(createHash("sha256").update("title").digest("hex").slice(0,12),16);
    const loading = [];
    let ready;
    const reads = [];
    let checkedCritical;
    let allowed = false;
    const denied = {ok:false,error:"Quest in progress"};
    const runtime = new SceneRuntime(core,{assets:fixtureAssets,
      canTransition:() => allowed ? {ok:true} : denied,
      setLoading:value=>loading.push(value),checkEntry:()=>new Promise(resolve=>{ready=resolve;}),
      isCurrent:ticket=>ticket.generation === 1,
      async validateCritical(scene) {
        checkedCritical = scene.scene;
        return {ok:true,value:null};
      }},
      async name => {
        reads.push(name);
        const source = {version:2,scene:name,assets:{bgm:{},se:{},background:{},animation:{},
          ui:{image:{},button:{},"toggle button":{},window:{}}},asset_order:[],critical:[],prefetch:[]};
        return {ok:true,value:new TextEncoder().encode(wireSceneText(source))};
      });
    assert.equal((await runtime.setIndex({scenes:[{scene_name:"title",path:"./assets/scene/title.json",scene_id:id}]})).ok,true);
    assert.equal(await runtime.transition("title","version",0),denied);
    assert.deepEqual(loading,[]);
    allowed = true;
    const pending = runtime.transition("title","version",0);
    assert.equal(runtime.loading,true);
    assert.equal((await runtime.transition("title","version",0)).ok,false);
    ready({ok:false,error:"synthetic entry failure"});
    assert.equal((await pending).error,"synthetic entry failure");
    assert.equal(runtime.loading,false);
    assert.deepEqual(loading,[true,false]);
    const clock = Object.getOwnPropertyDescriptor(globalThis, "performance");
    let now = 0;
    Object.defineProperty(globalThis, "performance", {configurable:true,value:{now:() => now}});
    try {
      const expiring = runtime.transition("title","version",1);
      now = 60_000;
      ready({ok:true});
      const timeout = await expiring;
      assert.equal(timeout.code,"SCENE_TRANSITION_TIMEOUT");
      assert.deepEqual(timeout.logContext,{stage:"prepare_scene",scene:"title",scene_id:id,
        request_id:2,elapsed_ms:60_000,timeout_ms:60_000});
      assert.equal(runtime.loading,false);
      assert.equal(runtime.active,null);
    } finally {
      Object.defineProperty(globalThis,"performance",clock);
    }
    const page = new EventTarget();
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {configurable:true,value:page});
    now = 0;
    Object.defineProperty(globalThis, "performance", {configurable:true,value:{now:() => now}});
    try {
      const stalled = runtime.transition("title","version",1);
      now = 59_999;
      page.dispatchEvent(new Event("pageshow"));
      assert.equal(runtime.loading, true);
      now = 60_000;
      page.dispatchEvent(new Event("pageshow"));
      assert.equal((await stalled).code,"SCENE_TRANSITION_TIMEOUT");
    } finally {
      Object.defineProperty(globalThis, "performance", clock);
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else delete globalThis.window;
    }
    assert.equal((await runtime.transition("title","version",1)).code,"SCENE_TRANSITION_DRAINING");
    ready({ok:true});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads,[]);
    const scene={version:2,scene:"title",assets:{bgm:{},se:{},background:{},animation:{},
      ui:{image:{},button:{start:{}},"toggle button":{},window:{}}},
      asset_order:["ui.button.start"],critical:[],prefetch:[]};
    const execute=()=>({ok:true,value:null});
    assert.equal(runtime.registerBinding(scene,"ui.button.start",execute).ok,true);
    const bindings=resolveBindings({[id]:{start:{action:"start"}}},new Map([["title",scene]]),new Map([["title",id]]),new Map([["start",{kind:"button",execute}]]));
    assert.equal(bindings.ok,true);
    assert.equal(bindings.value.get(id+"/ui.button.start"),execute);
    const registry = {[id]:{start:{action:"start"}}};
    const index = new Map([["title",id]]);
    const scenes = new Map([["title",scene]]);
    const sceneHandler = {kind:"button",scene:"title",sameScene:true,execute};
    assert.equal(resolveBindings(registry,scenes,index,new Map([["start",sceneHandler]])).ok,true);
    const legacyScenes = new Map([["title",{...scene,version:1}]]);
    assert.equal(resolveBindings(registry,legacyScenes,index,new Map([["start",sceneHandler]])).ok,false);
    assert.equal(resolveBindings(registry,scenes,index,
      new Map([["start",{...sceneHandler,scene:["user/home","title"]}]])).ok,true);
    assert.equal(resolveBindings(registry,scenes,index,
      new Map([["start",{...sceneHandler,scene:"user/home"}]])).ok,false);
    scene.assets.ui.button.start.transition = {type:"normal",scene:"user/home"};
    assert.equal(resolveBindings(registry,scenes,index,new Map([["start",sceneHandler]])).ok,false);
    delete scene.assets.ui.button.start.transition;
    scene.assets.ui["toggle button"].start = {};
    assert.equal(resolveBindings(registry,scenes,index,new Map([["start",sceneHandler]])).ok,false);
    delete scene.assets.ui["toggle button"].start;
    const childOnly = {...scene,assets:{...scene.assets,ui:{...scene.assets.ui,button:{},
      "toggle button":{menu:{events:[{type:"show",asset:{group:"button",name:"start",data:{}}}]}}}}};
    assert.equal(resolveBindings(registry,new Map([["title",childOnly]]),index,
      new Map([["start",sceneHandler]])).ok,false);
    const handlers = new Map([["start",{kind:"button",execute}]]);
    assert.equal((await runtime.loadBindings({1:{}},handlers)).ok,false);
    assert.deepEqual(reads,[]);
    assert.equal((await runtime.loadBindings({[id]:{start:{action:"start"}}},handlers)).ok,false);
    assert.equal((await runtime.loadBindings({[id]:{}},handlers)).ok,true);
    assert.deepEqual(reads,["title","title"]);
    assert.equal(runtime.registerCondition("condition1",execute).ok,false);
    const checking = runtime.checkReady("title","version",0);
    ready({ok:true,value:null});
    assert.equal((await checking).ok,false);
    assert.equal(checkedCritical,"title");
    const controller = new AbortController();
    const cancelled = runtime.checkReady("title","version",1,controller.signal);
    const beforeCancel = reads.length;
    controller.abort();
    ready({ok:true,value:null});
    assert.equal((await cancelled).exception.name, "AbortError");
    assert.equal(reads.length, beforeCancel);
    assert.equal(runtime.active,null);
    assert.equal(runtime.loading,false);
    assert.deepEqual(loading,[true,false,true,false,true,false]);
  } finally {
    if (needsCrypto) {
      if (previous) Object.defineProperty(globalThis, "crypto", previous);
      else delete globalThis.crypto;
    }
  }
});

function navButton(transition) {
  const uv = {u0:0,v0:0,u1:1,v1:1};
  return {px:0,py:0,sx:1,sy:1,rotate:0,transition,state:{
    idle:{file:"./assets/ui/nav.png",uv},"on push":{file:"./assets/ui/nav-push.png",uv},
  }};
}

test("late Button events cannot invoke a business Action after the originating Scene leaves", async () => {
  const index = ["quest/quest_select","user/home"].map(scene_name => ({
    scene_name, path:"./assets/scene/" + scene_name + ".json", scene_id:Number.parseInt(createHash("sha256").update(scene_name).digest("hex").slice(0,12),16),
  }));
  let finishEvents;
  let generation = 1;
  let entryAllowed = true;
  let preparedQuest;
  const routeReads = [];
  const button = navButton();
  const runtime = new SceneRuntime(core, {assets:fixtureAssets,
    checkEntry:() => ({ok:true}), setLoading() {},
    isDistributionCurrent:ticket => ticket.generation === generation,
    isCurrent:ticket => ticket.generation === generation && (ticket.name === "user/home" || entryAllowed),
    prepare:() => ({ok:true,value:{ready:new Set()}}), dispose() {},
    commit(prepared, previous) {
      if (!previous) preparedQuest = prepared.questRouteProgress;
      return {ok:true};
    },
    buttonData:() => button,
    applyEvents:() => new Promise(resolve => { finishEvents = resolve; }),
  }, async scene => ({ok:true,value:new TextEncoder().encode(wireSceneText({
    version:2,scene,assets:{bgm:{},se:{},background:{},animation:{},
      ui:{image:{},button:scene === "quest/quest_select" ? {start:button} : {},"toggle button":{},window:{}}},
    asset_order:scene === "quest/quest_select" ? ["ui.button.start"] : [],critical:[],prefetch:[],
  }))}));
  assert.equal(runtime.setIndex({scenes:index}).ok,true);
  runtime.gameAssets = {questRoutes:() => ({ok:true,value:{Start:1}})};
  const invalidRoute = await runtime.transition("quest/quest_select","version",1);
  assert.equal(invalidRoute.ok,false);
  assert.equal(invalidRoute.diagnostic,"quest_route_binding_invalid");
  assert.equal(runtime.active,null);
  runtime.gameAssets = {questRoutes:() => ({ok:true,value:{start:1,"story/111001":111002}})};
  const mismatchedStory = await runtime.transition("quest/quest_select","version",1);
  assert.equal(mismatchedStory.diagnostic,"quest_route_binding_invalid");
  assert.match(mismatchedStory.error,/invalid_story_route/);
  runtime.gameAssets = {questRoutes:() => ({ok:true,value:{start:1}})};
  button.transition = {mode:"normal",scene:"quest/unregistered"};
  const invalidDestination = await runtime.transition("quest/quest_select","version",1);
  assert.equal(invalidDestination.diagnostic,"scene_transition_invalid");
  assert.match(invalidDestination.error,/unregistered Scene quest\/unregistered/);
  assert.equal(runtime.active,null);
  delete button.transition;
  const progress = {start:{enabled:true}};
  runtime.gameAssets = {
    questRoutes:() => {
      routeReads.push("routes");
      return {ok:true,value:{start:1,"story/111001":111001}};
    },
    questRouteProgress:async () => {
      routeReads.push("progress");
      return {ok:true,value:progress};
    },
  };
  assert.equal((await runtime.transition("quest/quest_select","version",1)).ok,true);
  assert.deepEqual(routeReads, ["routes", "progress"]);
  assert.equal(preparedQuest, progress);
  let actions = 0;
  assert.equal(runtime.registerBinding(runtime.active,"ui.button.start", () => {
    actions++;
    return {ok:true};
  }).ok,true);
  const effects = [];
  const activate = (activationId, generation) => runtime.activate("ui.button.start",
    {activationId,version:"version",generation}, () => effects.push(activationId));
  const first = activate(1, 1);
  const completeFirst = finishEvents;
  const duplicate = activate(1, 1);
  assert.equal((await activate(99, 1)).ok,false);
  assert.deepEqual(effects,[1]);
  assert.equal(finishEvents,completeFirst);
  completeFirst({ok:true});
  const success = await first;
  assert.equal(success.ok,true);
  assert.equal(await duplicate,success);
  assert.equal(await activate(1, 1),success);
  assert.equal(actions,1);
  const refused = activate(2, 1);
  finishEvents({ok:false,error:"events failed"});
  const failure = await refused;
  assert.equal(failure.ok,false);
  assert.equal(await activate(2, 1),failure);
  const stale = activate(3, 1);
  generation = 2;
  finishEvents({ok:true});
  assert.equal((await stale).ok,false);
  assert.equal(actions,1);
  entryAllowed = false;
  finishEvents = null;
  const pending = activate(4, 2);
  assert.equal(typeof finishEvents,"function");
  assert.equal((await runtime.transition("user/home","version",2)).ok,true);
  finishEvents({ok:true});
  assert.equal((await pending).ok,false);
  assert.equal(runtime.active.scene, "user/home");
  assert.equal((await activate(4, 2)).ok,false);
  assert.equal(actions,1);
  assert.deepEqual(effects,[1,2,3,4]);
});

test("a guarded Scene transition prepares the field before committing once", async () => {
  const events = [];
  const index = ["quest/quest_select","quest/quest_battle"].map(scene_name => ({
    scene_name, path:"./assets/scene/" + scene_name + ".json", scene_id:Number.parseInt(createHash("sha256").update(scene_name).digest("hex").slice(0,12),16),
  }));
  const select = navButton({mode:"conditional",routes:[{condition:"ready",scene:"quest/quest_battle"}]});
  const runtime = new SceneRuntime(core,{assets:fixtureAssets,
    checkEntry:() => ({ok:true}),
    setLoading() {},
    isCurrent:() => true,
    prepare:async () => ({ok:true,value:{ready:new Set()}}),
    dispose:async () => { events.push("dispose"); },
    commit:() => { events.push("commit"); return {ok:true}; },
    buttonData:reference => ({
      "ui.button.begin":select,
      "ui.button.revealed":{events:[{type:"show_scroll_group",group:"details"}]},
    })[reference],
    applyEvents:actions => { events.push(actions[0]?.group ?? "events"); return {ok:true}; },
  }, async scene => ({ok:true,value:new TextEncoder().encode(wireSceneText({
    version:2,scene,assets:{bgm:{},se:{},background:{},animation:{},
      ui:{image:{},button:scene === "quest/quest_select" ? {begin:select} : {},"toggle button":{},window:{}}},
    asset_order:scene === "quest/quest_select" ? ["ui.button.begin"] : [],critical:[],prefetch:[],
  }))}));
  assert.equal(runtime.setIndex({scenes:index}).ok,true);
  let ready = false;
  assert.equal(runtime.registerCondition("ready", () => { events.push("condition"); return ready; }).ok,true);
  assert.equal((await runtime.transition("quest/quest_select","version",1)).ok,true);
  events.length = 0;
  assert.equal((await runtime.activate("ui.button.revealed",{
    activationId:1,version:"version",generation:1,
  })).ok,true);
  assert.deepEqual(events,["details"]);
  events.length = 0;
  let captured;
  let failField = false;
  let skipCommit = false;
  assert.equal(runtime.registerBinding(runtime.active,"ui.button.begin",async ({continueTransition}) => {
    events.push("saved");
    captured = continueTransition;
    assert.equal((await runtime.transition("quest/quest_battle","version",1)).ok,false);
    const entered = await continueTransition("quest/quest_battle", undefined, async (_scene, current) => {
      assert.equal(current(),true);
      assert.equal(runtime.active.scene,"quest/quest_select");
      events.push("stage");
      if (failField) return {ok:false,error:"field unavailable"};
      if (skipCommit) return {ok:true,commitWithin:async()=>({ok:true})};
      return {ok:true,value:{publish() { events.push("publish"); },dispose() {
        assert.fail("The committed field was disposed");
      }}};
    });
    assert.equal((await continueTransition("quest/quest_battle")).ok,false);
    return entered;
  }).ok,true);
  const deferred = await runtime.activate("ui.button.begin",{activationId:2,version:"version",generation:1});
  assert.deepEqual(deferred,{ok:true,value:null});
  assert.equal(runtime.active.scene,"quest/quest_select");
  assert.deepEqual(events,["events","saved","condition"]);
  events.length = 0;
  ready = true;
  failField = true;
  const failed = await runtime.activate("ui.button.begin",{activationId:3,version:"version",generation:1});
  assert.equal(failed.error,"field unavailable");
  assert.equal(runtime.active.scene,"quest/quest_select");
  assert.deepEqual(events,["events","saved","condition","stage","dispose"]);
  events.length = 0;
  failField = false;
  skipCommit = true;
  const skipped = await runtime.activate("ui.button.begin",{activationId:4,version:"version",generation:1});
  assert.equal(skipped.error,"Scene commit was not performed");
  assert.equal(runtime.active.scene,"quest/quest_select");
  assert.equal(runtime.loading,false);
  assert.deepEqual(events,["events","saved","condition","stage","dispose"]);
  events.length = 0;
  skipCommit = false;
  const started = await runtime.activate("ui.button.begin",{activationId:5,version:"version",generation:1});
  assert.equal(started.ok,true);
  assert.equal(runtime.active.scene,"quest/quest_battle");
  assert.deepEqual(events,["events","saved","condition","stage","commit","publish"]);
  assert.equal((await captured("quest/quest_battle")).ok,false);
});

test("normal Scene navigation uses the authored destination without a business binding", async () => {
  const button = navButton({mode:"conditional", routes:[{condition:"ready", scene:"user/unit/formation/quest"}]});
  const back = navButton({mode:"back"});
  const scenes = ["user/unit/formation/quest", "user/home", "hud", "picker"].map(scene_name => ({
    scene_name, path:"./assets/scene/" + scene_name + ".json", scene_id:Number.parseInt(createHash("sha256").update(scene_name).digest("hex").slice(0, 12), 16),
  }));
  let permitted = true;
  const requests = [];
  let preparedOverlays = [];
  let overlayCycle = false;
  const runtime = new SceneRuntime(core, {assets:fixtureAssets,
    canTransition(name) {
      requests.push(name);
      return permitted ? {ok:true} : {ok:false, error:"Unsaved changes"};
    },
    checkEntry:() => ({ok:true}), setLoading() {}, isCurrent:() => true,
    prepare:(_scene, _ticket, {overlays}) => {
      preparedOverlays = overlays.map(layer => layer.scene);
      return {ok:true, value:{ready:new Set()}};
    }, commit:() => ({ok:true}),
    buttonData:reference => reference === "ui.button.back" ? back : reference === "background.main" || reference === "ui.button.navigate" ||
      reference === "3/ui.button.navigate" ? button : undefined,
    applyEvents:() => ({ok:true}),
  }, async scene => ({ok:true, value:new TextEncoder().encode(wireSceneText({
    version:2, scene, overlays:scene === "user/home" ? ["hud", "picker"] : scene === "hud" ? [overlayCycle ? "user/home" : "picker"] : [],
    assets:{bgm:{}, se:{}, background:scene === "user/home" ? {main:{file:"./assets/background.png",button:{transition:button.transition}}} : {}, animation:{}, ui:{
      image:{}, button:["user/home","picker"].includes(scene) ? {navigate:button} : scene === "user/unit/formation/quest" ? {back} : {}, "toggle button":{}, window:{},
    }}, asset_order:["user/home","picker"].includes(scene) ? ["ui.button.navigate"] : scene === "user/unit/formation/quest" ? ["ui.button.back"] : [], critical:[], prefetch:[],
  }))}));
  assert.equal(runtime.setIndex({scenes}).ok, true);
  assert.equal(runtime.registerCondition("ready", () => true).ok, true);
  assert.equal((await runtime.transition("user/home", "version", 1)).ok, true);
  assert.deepEqual(preparedOverlays, ["hud", "picker", "picker"]);
  permitted = false;
  const activate = activationId => runtime.activate("ui.button.navigate", {activationId, version:"version", generation:1});
  assert.equal((await activate(1)).error, "Unsaved changes");
  assert.equal(runtime.active.scene, "user/home");
  permitted = true;
  assert.equal((await runtime.activate("background.main", {activationId:2, version:"version", generation:1})).ok, true);
  assert.equal(runtime.active.scene, "user/unit/formation/quest");
  assert.deepEqual(requests, ["user/home", "user/unit/formation/quest", "user/unit/formation/quest"]);
  assert.equal((await runtime.transition("user/home", "version", 1)).ok, true);
  assert.equal((await runtime.activate("3/ui.button.navigate", {activationId:3, version:"version", generation:1})).ok,false);
  assert.equal(runtime.active.scene,"user/home");
  assert.equal((await activate(4)).ok,true);
  assert.equal(runtime.active.scene,"user/unit/formation/quest");
  permitted = false;
  const activateBack = activationId => runtime.activate("ui.button.back", {activationId, version:"version", generation:1});
  assert.equal((await activateBack(5)).error,"Unsaved changes");
  assert.equal(runtime.active.scene,"user/unit/formation/quest");
  permitted = true;
  assert.equal((await activateBack(6)).ok,true);
  assert.equal(runtime.active.scene,"user/home");
  assert.equal((await runtime.popScene("version",1)).code,"SCENE_RETURN_FRAME_MISSING");
  assert.equal((await activate(7)).ok,true);
  assert.equal(runtime.active.scene,"user/unit/formation/quest");
  assert.equal((await runtime.transition("picker", "version", 1)).ok,true);
  permitted = false;
  assert.equal((await runtime.returnToScene("user/home", "version", 1)).error,"Unsaved changes");
  assert.equal(runtime.active.scene,"picker");
  permitted = true;
  assert.equal((await runtime.returnToScene("user/home", "version", 1)).ok,true);
  assert.equal(runtime.active.scene,"user/home");
  assert.equal((await runtime.popScene("version",1)).code,"SCENE_RETURN_FRAME_MISSING");
  assert.equal((await activate(8)).ok,true);
  assert.equal(runtime.active.scene,"user/unit/formation/quest");
  overlayCycle = true;
  const failed = await runtime.transition("user/home", "version", 1);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.overlayPath, ["user/home", "hud", "user/home"]);
  assert.equal(runtime.active.scene, "user/unit/formation/quest");
  runtime.clearSceneStack();
  assert.equal((await runtime.popScene("version",1)).code,"SCENE_RETURN_FRAME_MISSING");
  overlayCycle = false;
  assert.equal(runtime.setIndex({scenes:scenes.filter(entry => entry.scene_name !== "picker")}).ok,true);
  assert.equal((await runtime.transition("user/home", "version", 1)).code,"SCENE_DATA_MISSING");
  assert.equal(runtime.active.scene,"user/unit/formation/quest");
});

test("Scene Action prevents unauthorized or duplicate authored transitions", () => {
  const runtime = new core.SceneRuntimeCore();
  const call = (method, ...args) => JSON.parse(runtime.call(method, JSON.stringify(args)));
  try {
    assert.equal(call("beginActivation", 1).ok, true);
    assert.equal(call("beginAction", true).ok, true);
    assert.equal(call("completeAction", true, false).error, "Controllerが画面遷移を許可していません");
    assert.equal(call("jsonOwnsTransition").value, false);

    assert.equal(call("beginAction", true).ok, true);
    assert.equal(call("delegateAction").ok, true);
    assert.equal(call("delegateAction").ok, false);
    assert.equal(call("completeAction", true, true).value, false);
    assert.equal(call("completeAction", true, true).ok, false);

    assert.equal(call("beginAction", true).ok, true);
    assert.equal(call("completeAction", false, true).value, false);
    assert.equal(call("beginAction", true).ok, true);
    assert.equal(call("completeAction", true, true).value, true);
  } finally { runtime.free(); }
});

test("an authored Quest entry returns to its origin when the deadline expires after the battle Scene commit", async () => {
  const authorization = Symbol();
  const names = ["loading", "quest/quest_battle", "quest/quest_select", "quest/quest_result"];
  const scenes = names.map(scene_name => ({
    scene_name, path:"./assets/scene/" + scene_name + ".json", scene_id:Number.parseInt(createHash("sha256").update(scene_name).digest("hex").slice(0, 12), 16),
  }));
  const button = navButton({mode:"conditional", routes:[{condition:"ready", scene:"loading"}]});
  const events = [];
  let now = 0;
  let expireDuringBattleDraw = false;
  const runtime = new SceneRuntime(core, {assets:fixtureAssets,
    checkEntry:() => ({ok:true}), setLoading() {}, isCurrent:() => true,
    prepare:async scene => ({ok:true, value:{scene, ready:new Set()}}),
    dispose() {},
    commit({scene}, _previous, drawCurrent) {
      events.push(scene.scene);
      if (expireDuringBattleDraw && scene.scene === "quest/quest_battle") {
        now = 60_000;
        return drawCurrent() ? {ok:true} : {ok:false,error:"Expired during draw"};
      }
      return {ok:true};
    },
    buttonData:() => button, applyEvents:() => ({ok:true}),
  }, async scene => ({ok:true, value:new TextEncoder().encode(wireSceneText({
    version:2, scene, assets:{bgm:{}, se:{}, background:{}, animation:{}, ui:{
      image:{}, button:scene === "quest/quest_select" ? {begin:button} : {}, "toggle button":{}, window:{},
    }}, asset_order:scene === "quest/quest_select" ? ["ui.button.begin"] : [], critical:[], prefetch:[],
  }))}), authorization);
  assert.equal(runtime.setIndex({scenes}).ok, true);
  assert.equal(runtime.registerCondition("ready", () => true).ok, true);
  const enterScene = (name, stage) => runtime.transition(name, "version", 1, authorization, stage);
  assert.equal((await enterScene("quest/quest_select")).ok, true);
  assert.equal((await enterScene("quest/quest_result", () => ({ok:true}))).code, "QUEST_SCENE_ENTRY_REQUIRED");
  assert.equal((await enterScene("loading")).code, "QUEST_SCENE_ENTRY_REQUIRED");
  const loadingStage = Object.assign(() => ({ok:true}), {
    signal:new AbortController().signal, beforeDrawDeadline:() => true,
  });
  assert.equal((await enterScene("loading", loadingStage)).ok, true);
  assert.equal((await enterScene("quest/quest_battle")).code, "QUEST_SCENE_ENTRY_REQUIRED");
  assert.equal((await runtime.transition("quest/quest_select", "version", 1)).ok, false);
  assert.equal((await enterScene("loading")).ok, false);
  assert.equal((await enterScene("quest/quest_select")).ok, true);
  events.splice(0, events.length - 1);
  const runAdmission = questAdmissionLoading({
    runtime, enterScene, authorization, now:() => now, setStatus() {}, cancel() {},
    schedule(callback, delay) { if (delay === 1000) { now += delay; callback(); } },
    reportTimeout:failure => events.push(failure.code),
  });
  for (const activationId of [1, 2]) {
    expireDuringBattleDraw = activationId === 2;
    const origin = runtime.active;
    assert.equal(runtime.registerBinding(origin, "ui.button.begin", ({continueTransition}) =>
      runAdmission({origin, continueTransition, current:() => true, async prepare(admission) {
        const entered = await enterScene("quest/quest_battle", waitForQuestAdmissionStage(undefined, admission));
        if (expireDuringBattleDraw) {
          assert.equal(entered.ok, false);
          assert.equal(runtime.active.scene, "loading");
          return entered;
        }
        assert.equal(entered.ok, true);
        now = 60_000;
        admission.trackBattle(runtime.active);
        assert.equal(admission.beforeDeadline(), false);
        return {ok:false, error:"Deadline expired before clock activation"};
      }})).ok, true);
    const result = await runtime.activate("ui.button.begin", {activationId, version:"version", generation:1});
    assert.equal(result.code, "QUEST_LOADING_TIMEOUT");
    assert.equal(result.sceneRestored, true);
    assert.equal(runtime.active.scene, "quest/quest_select");
    assert.deepEqual(events, ["quest/quest_select", "loading", "quest/quest_battle", "QUEST_LOADING_TIMEOUT", "quest/quest_select"]);
    events.splice(0, events.length - 1);
    now = 0;
  }
});

test("Quest loading preparation expires at the boundary before the first draw", async () => {
  const origin = {scene:"quest/quest_select"};
  let now = 10;
  const reported = [];
  const runAdmission = questAdmissionLoading({
    runtime:{active:origin}, now:() => now,
    schedule() {}, cancel() {}, setStatus() {},
    reportTimeout:failure => reported.push(failure.timeoutDetail),
    enterScene(name, stage) {
      assert.equal(name, "loading");
      now += 60_000;
      assert.equal(stage.beforeDrawDeadline(), false);
      assert.equal(stage.signal.aborted, true);
      return {ok:false, error:"Scene preparation expired"};
    },
  });
  const result = await runAdmission({origin, current:() => true, prepare() {
    assert.fail("Quest preparation started before the first draw");
  }});
  assert.equal(result.code, "QUEST_LOADING_TIMEOUT");
  assert.deepEqual(reported, [{stage:"loading_scene_preparation", elapsed_ms:60_000,
    timeout_ms:60_000, origin_scene:"quest/quest_select"}]);
});
test("Gacha activates only exact buttons within the active Gacha Scene", async () => {
  let actions;
  const runtime = {
    active:{scene:"user/home"},
    loadBindings(_registry, handlers) { actions = handlers; },
  };
  installOfflineSceneActions(runtime, {
    current:() => true,
    partyView:{saveParty:() => ({ok:true})},
  });
  runtime.registerOfflineSceneActions({});
  const saveParty = actions.get("save_quest_party");
  assert.equal(saveParty.scene,"user/unit/formation/quest");
  assert.equal(actions.has("open_quest_party"),false);
  assert.equal(actions.has("open_quest_select"),false);
  assert.equal(actions.has("return_home"),false);
  runtime.active = {scene:"quest/quest_select"};
  assert.equal((await saveParty.execute({})).ok,false);
  runtime.active = {scene:"user/unit/formation/quest"};
  assert.equal((await saveParty.execute({})).ok,true);
  assert.equal(actions.has("normal_gacha"),false);
  const draws = [];
  const index = ["gacha/gacha_top","user/home"].map(scene_name => ({scene_name, path:"./assets/scene/" + scene_name + ".json",
    scene_id:Number.parseInt(createHash("sha256").update(scene_name).digest("hex").slice(0,12),16)}));
  const sceneRuntime = new SceneRuntime(core, {assets:fixtureAssets,
    checkEntry:() => ({ok:true}), setLoading() {}, isCurrent:() => true,
    prepare:() => ({ok:true,value:{ready:new Set()}}), dispose() {}, commit:() => ({ok:true}),
    applyEvents:() => ({ok:true}),
  }, async scene => ({ok:true,value:new TextEncoder().encode(wireSceneText({
    version:2,scene,assets:{bgm:{},se:{},background:{},animation:{},ui:{image:{},
      button:{normal_gacha:navButton(),Normal_gacha:navButton(),GACHA_NORMAL_10:navButton()},"toggle button":{},window:{}}},
    asset_order:["ui.button.normal_gacha","ui.button.Normal_gacha","ui.button.GACHA_NORMAL_10"],critical:[],prefetch:[],
  }))}));
  assert.equal(sceneRuntime.setIndex({scenes:index}).ok,true);
  const assets = new core.GameAssetsCore();
  try {
    sceneRuntime.setGachaAction(assets.gacha_button_names(), activation => {
      draws.push(activation);
      return {ok:true};
    });
  } finally { assets.free(); }
  const activate = (reference, activationId) => sceneRuntime.activate(reference,{activationId,version:"version",generation:1});
  assert.equal((await sceneRuntime.transition("user/home","version",1)).ok,true);
  assert.equal((await activate("ui.button.normal_gacha",1)).ok,true);
  assert.equal((await sceneRuntime.transition("gacha/gacha_top","version",1)).ok,true);
  assert.equal(sceneRuntime.registerBinding(sceneRuntime.active,"ui.button.normal_gacha",() => assert.fail()).ok,false);
  assert.equal((await activate("ui.image.normal_gacha",2)).ok,false);
  assert.equal((await activate("ui.button.Normal_gacha",3)).ok,true);
  assert.equal((await activate("ui.button.GACHA_NORMAL_10",4)).ok,true);
  const first = activate("ui.button.normal_gacha",5);
  const repeated = activate("ui.button.normal_gacha",5);
  assert.equal(await first,await repeated);
  assert.deepEqual(draws,[{sceneId:index[0].scene_id,sceneGeneration:2,
    activationId:5,category:"button",name:"normal_gacha"}]);
});

test("invalidated Scene audio drops a late decode and is resolved on the next request", async () => {
  const path = "./assets/audio/tap.hca";
  const reference = "se.tap";
  let complete;
  let decodes = 0;
  let disposed = 0;
  const assets = {
    trackAssetReads() {
      const controller = new AbortController();
      return {signal:controller.signal, paths:new Set([path]), finish() {}, cancel:() => controller.abort()};
    },
    audio() {
      decodes++;
      if (decodes === 1) return new Promise(resolve => { complete = resolve; });
      return {hash:"new"};
    },
  };
  const state = {scene:{assets:{se:{tap:{file:path}}}}, assets, audio:new Map(), ready:new Set()};
  const first = prepareSceneAudio(state, reference);
  await Promise.resolve();
  assert.deepEqual(invalidateSceneAudio(state, new Set(["./assets/audio/other.hca"])), []);
  assert.deepEqual(invalidateSceneAudio(state, new Set([path])), [reference]);
  const next = prepareSceneAudio(state, reference);
  complete({hash:"old", dispose:() => disposed++});
  assert.equal(await first, undefined);
  assert.equal((await next).hash, "new");
  assert.equal(state.ready.has(reference), true);
  assert.deepEqual([decodes, disposed], [2, 1]);

  const playbackValidity = [];
  const view = {current:state, audio:{async play(_resource, _kind, _prepared, isCurrent) {
    playbackValidity.push(isCurrent());
    invalidateSceneAudio(state, new Set([path]));
    await prepareSceneAudio(state, reference);
    playbackValidity.push(isCurrent());
  }}};
  await playSceneAudio(view, state, reference, "se");
  assert.deepEqual(playbackValidity, [true, false]);
});

test("A newer Scene BGM request cancels preparation and keeps the current track if preparation fails", async () => {
  const state = {scene:{assets:{bgm:{older:{file:"older"},newer:{file:"newer"}}}},
    assets:{audio:async ({file}) => ({hash:file})}, ready:new Set(), audio:new Map(),
    bgmReference:"bgm.current"};
  let started;
  const preparing = new Promise(resolve => { started = resolve; });
  const plays = [];
  const view = {current:state, selectBgm:(_scene, name) => ({ok:true,value:"bgm."+name}),
    audio:{
      async prepareBgmPlayback(resource, signal) {
        if (resource.hash === "newer") throw new Error("PCM unavailable");
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {once:true});
          started(signal);
        });
      },
      play: resource => plays.push(resource.hash),
    }};
  const first = switchSceneBgm(view, "older");
  const signal = await preparing;
  const latest = await switchSceneBgm(view, "newer");
  assert.equal(signal.aborted, true);
  assert.equal((await first).error, "Scene BGM request is stale");
  assert.equal(latest.error, "PCM unavailable");
  assert.equal(state.bgmReference, "bgm.current");
  assert.deepEqual(plays, []);

  let finishPreparation;
  const decoding = new Promise(resolve => {
    view.audio.prepareBgmPlayback = () => new Promise(finish => {
      finishPreparation = finish;
      resolve();
    });
  });
  const invalidated = switchSceneBgm(view, "older");
  await decoding;
  state.audio.delete("bgm.older");
  await prepareSceneAudio(state, "bgm.older");
  let disposed = false;
  finishPreparation({dispose() { disposed = true; }});
  assert.equal((await invalidated).error, "Scene BGM request is stale");
  assert.equal(disposed, true);
  assert.equal(state.bgmReference, "bgm.current");
  assert.deepEqual(plays, []);
});

test("Scene audio uses explicit BGM selection and invalidates old effects after commit", async () => {
  const renderer = {canvas:{addEventListener(){},removeEventListener(){}},
    lost:false,setNodes(){},destroy(){}};
  const calls = [];
  let failPreparation = false;
  let isInitialBgmCurrent;
  let failInitialPlayback;
  const reads = [];
  let finishOld;
  const old = new Promise(resolve => { finishOld = resolve; });
  const assets = {audio: ({file}) => {
    const name = file.split("/").at(-1).replace(/\.hca$/, "");
    reads.push(name);
    return name === "old" ? old : Promise.resolve({hash:name});
  }};
  const audio = {
    transition: hash => calls.push(["commit", hash]),
    async prepareBgmPlayback(resource) {
      calls.push(["prepare", resource.hash]);
      if (failPreparation) throw new Error("initial PCM unavailable");
      return {hash: resource.hash, dispose() {}};
    },
    async play(resource, kind, prepared, isCurrent) {
      assert.equal(prepared.hash, resource.hash);
      calls.push([kind, resource.hash]);
      if (kind === "bgm" && resource.hash === "old") {
        isInitialBgmCurrent = isCurrent;
        return new Promise((_resolve, reject) => { failInitialPlayback = reject; });
      }
      return {ok:true};
    },
  };
  const errors = [];
  const view = new SceneView(renderer, assets, {audio, onError:error => errors.push(error)});
  const scene = {version:2, scene:"title", assets:{ui:{image:{},button:{},"toggle button":{},window:{}},animation:{},background:{},se:{},
    bgm:{old:{file:"./assets/audio/old.hca"},new:{file:"./assets/audio/new.hca"}}}, asset_order:[],critical:[],prefetch:[]};
  const initialDraws = [];
  renderer.setNodes = nodes => initialDraws.push(nodes);
  const animation = {ref:"animation.entry", pending:true, data:{se:"entry"},
    animation:{evaluate:() => ({finished:true,nodes:[]})}};
  const effects = [];
  const presentation = view.presentation.bind(view);
  const logic = view.logic.bind(view);
  const playAudio = view.playAudio.bind(view);
  view.presentation = state => {
    const visible = presentation(state);
    if (state.order.includes(animation)) visible.set(animation.ref, true);
    return visible;
  };
  view.logic = (state, method, ...args) => method === "animationTime" && args[0] === animation.ref
    ? {first:true,seconds:0,effect:"se.entry"} : logic(state, method, ...args);
  view.playAudio = (_state, reference) => effects.push([reference, calls.at(-1)]);
  const expired = await view.prepare(scene, {});
  expired.value.order.push(animation);
  assert.equal(view.commit(expired.value, null, () => false).ok, false);
  assert.equal(view.current, null);
  assert.equal(initialDraws.length, 2);
  assert.deepEqual(initialDraws.at(-1), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(effects, []);
  await view.dispose(expired.value);
  const implicit = await view.prepare(scene, {});
  implicit.value.order.push(animation);
  assert.equal(implicit.ok, true, implicit.error);
  assert.equal(view.commit(implicit.value).ok, true);
  assert.deepEqual(calls, [["commit",null]]);
  assert.deepEqual(effects, [["se.entry",["commit",null]]]);
  implicit.value.order.pop();
  Object.assign(view, {presentation, logic, playAudio});
  assert.deepEqual(reads, []);
  const older = view.switchBgm("old");
  assert.equal((await view.switchBgm("new")).ok, true);
  assert.deepEqual(reads, ["old","new"]);
  finishOld({hash:"old"});
  assert.equal((await older).ok, false);
  assert.equal((await view.switchBgm("unknown")).ok, false);
  const withPrefetch = {...scene, assets:{...scene.assets, se:{warm:{file:"./assets/audio/warm.hca"}}}, prefetch:["se.warm"]};
  const beforeExplicit = reads.length;
  const explicit = await view.prepare(withPrefetch, {}, {bgm:"old"});
  assert.equal(explicit.ok, true, explicit.error);
  assert.deepEqual(reads.slice(beforeExplicit), ["old","warm"]);
  assert.deepEqual(calls, [["commit",null],["prepare","new"],["bgm","new"],["prepare","old"]]);
  assert.equal(view.commit(explicit.value).ok, true);
  assert.equal(isInitialBgmCurrent(),true);
  assert.deepEqual(calls.slice(-2), [["commit","old"],["bgm","old"]]);
  const replacement = await view.prepare(scene, {}, {bgm:"new"});
  const current = view.current;
  const audioCount = calls.length;
  const drawErrors = ["new render failed", "previous render failed"];
  renderer.setNodes = () => { if (drawErrors.length) throw new Error(drawErrors.shift()); };
  const failedCommit = view.commit(replacement.value);
  assert.match(failedCommit.error, /new render failed\n.*previous render failed/);
  assert.equal(view.current,current);
  assert.equal(calls.length,audioCount);
  await view.dispose(replacement.value);
  failPreparation = true;
  const required = await view.prepare({...scene,critical:["bgm.new"]}, {}, {bgm:"new"});
  assert.equal(required.code,"SCENE_REQUIRED_ASSET_UNAVAILABLE");
  assert.equal(required.scene,scene.scene);
  assert.equal(required.reference,"bgm.new");
  assert.equal(required.path,scene.assets.bgm.new.file);
  assert.match(required.exception.message,/initial PCM unavailable/);
  assert.equal(view.current,current);
  assert.deepEqual(calls.at(-1),["prepare","new"]);
  const optional = await view.prepare(scene, {}, {bgm:"new"});
  assert.equal(optional.ok,true);
  assert.equal(optional.value.selectedBgm,null);
  assert.match(optional.value.bgmError.message,/initial PCM unavailable/);
  await view.dispose(optional.value);

  const sceneWithEffect = {...scene, assets:{...scene.assets, se:{tap:{file:"./assets/audio/tap.hca"}}}};
  const effectScene = await view.prepare(sceneWithEffect, {});
  assert.equal(view.commit(effectScene.value).ok, true);
  assert.equal(isInitialBgmCurrent(),false);
  failInitialPlayback(new Error("Obsolete BGM playback failure"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors,[]);
  let startEffect;
  const admitted = new Promise(resolve => { startEffect = resolve; });
  let finishEffect;
  audio.play = async (_resource, kind, _prepared, isCurrent) => {
    assert.equal(kind,"se");
    startEffect(isCurrent);
    await new Promise(resolve => { finishEffect = resolve; });
  };
  const effect = view.playAudio(effectScene.value,"se.tap","se");
  const isEffectCurrent = await admitted;
  assert.equal(isEffectCurrent(),true);
  const next = await view.prepare(scene, {});
  assert.equal(view.commit(next.value).ok,true);
  assert.equal(isEffectCurrent(),false);
  finishEffect();
  await effect;
});

test("Scene invalidation reloads only visuals that read the affected asset", async () => {
  const path = "./assets/ui/changed.png";
  const pressedPath = "./assets/ui/changed-pressed.png";
  const otherPath = "./assets/ui/retained.png";
  const readPaths = new WeakMap();
  const decoded = [];
  let unfinished = true;
  const assets = {
    assetEvents:new EventTarget(),
    trackAssetReads() {
      const controller = new AbortController();
      const paths = new Set();
      const completed = new Set();
      readPaths.set(controller.signal, {paths, completed});
      return {signal:controller.signal, paths, completed, finish() {}, cancel:() => controller.abort()};
    },
    async image(data, {signal}) {
      const {paths, completed} = readPaths.get(signal);
      paths.add(data.file);
      if (!unfinished || data.file !== pressedPath) completed.add(data.file);
      const image = {width:16,height:16,closed:false,close() { this.closed = true; }};
      decoded.push({path:data.file,image});
      return image;
    },
  };
  const renderer = {canvas:{addEventListener(){},removeEventListener(){}},lost:false,
    prepareImages(){},release(){},setNodes(nodes){this.nodes=nodes;},destroy(){}};
  const view = new SceneView(renderer, assets);
  const button = (idle, pressed = idle) => ({px:0,py:0,sx:1,sy:1,rotate:0,state:Object.fromEntries(
    [["idle",idle],["on push",pressed]].map(([key,file]) => [key,{file,uv:{u0:0,v0:0,u1:1,v1:1}}]))});
  const refs = ["ui.button.changed","ui.button.retained"];
  const scene = {version:2,scene:"user/home",assets:{ui:{image:{},window:{},"toggle button":{},
    button:{changed:button(path,pressedPath),retained:button(otherPath)}},
    animation:{},background:{},bgm:{},se:{}},asset_order:refs,critical:refs,prefetch:[]};
  try {
    const incomplete = await view.prepare(scene,{});
    assert.equal(incomplete.ok,false);
    assert.equal(incomplete.reference,refs[0]);
    assert.equal(incomplete.path,pressedPath);
    assert.ok(decoded.every(entry => entry.image.closed));
    decoded.length = 0;
    unfinished = false;
    const candidate = await view.prepare(scene,{});
    assert.equal(candidate.ok,true);
    const invalidation = new Event("asset_invalidated");
    invalidation.detail = {path:pressedPath};
    assets.assetEvents.dispatchEvent(invalidation);
    const rejected = view.commit(candidate.value);
    assert.equal(rejected.ok,false);
    assert.equal(rejected.path,pressedPath);
    assert.equal(view.current,null);
    await view.dispose(candidate.value);
    assert.ok(decoded.every(entry => entry.image.closed));
    decoded.length = 0;
    const prepared = await view.prepare(scene,{});
    assert.equal(prepared.ok,true);
    assert.equal(view.commit(prepared.value).ok,true);
    const previous = [...decoded];
    let refreshes = 0;
    const refresh = view.refresh.bind(view);
    view.refresh = () => { refreshes++; return refresh(); };
    for (const changedPath of [path, pressedPath, path]) {
      const event = new Event("asset_invalidated");
      event.detail = {path:changedPath};
      assets.assetEvents.dispatchEvent(event);
    }
    await Promise.resolve();
    assert.equal(refreshes,1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.current,prepared.value);
    assert.deepEqual(decoded.slice(previous.length).map(entry => entry.path),[path,pressedPath]);
    assert.ok(previous.every(entry => entry.image.closed === (entry.path !== otherPath)));
    assert.ok(view.buttonData(refs[0]));
    assert.ok(view.buttonData(refs[1]));
    const drawing = await view.prepare(scene,{});
    assert.equal(drawing.ok,true);
    const beforeRollback = decoded.length;
    const setNodes = renderer.setNodes;
    renderer.setNodes = function(nodes) {
      this.setNodes = setNodes;
      assets.assetEvents.dispatchEvent(invalidation);
      setNodes.call(this, nodes);
    };
    const duringDraw = view.commit(drawing.value);
    assert.equal(duringDraw.ok,false);
    assert.equal(duringDraw.path,pressedPath);
    assert.equal(view.current,prepared.value);
    await view.dispose(drawing.value);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(decoded.slice(beforeRollback).map(entry => entry.path),[path,pressedPath]);
    assert.ok(view.buttonData(refs[0]));
    const beforeOptional = decoded.length;
    const withPrefetch = {...scene,critical:[refs[1]],prefetch:[refs[0]]};
    const controller = new AbortController();
    const cancelled = await view.prepare(withPrefetch, {}, {
      signal:controller.signal,
      bindPreparation:() => controller.abort(),
    });
    assert.equal(cancelled.ok, false);
    assert.equal(decoded.length, beforeOptional);
    const optional = await view.prepare(withPrefetch,{});
    assert.equal(optional.ok,true);
    await optional.value.models.get(refs[0]).pending;
    assert.deepEqual(decoded.slice(beforeOptional).map(entry => entry.path),
      [otherPath, otherPath, path, pressedPath]);
    assert.ok(optional.value.ready.has(refs[0]));
    assets.assetEvents.dispatchEvent(invalidation);
    assert.equal(view.commit(optional.value).ok,true);
    assert.equal(view.current,optional.value);
    await optional.value.models.get(refs[0]).pending;
    assert.ok(view.buttonData(refs[0]));
    const timing = {phases:[]};
    const normal = await view.prepare(withPrefetch,{}, {initialVisible:true, timing});
    assert.equal(normal.ok,true);
    assert.ok(normal.value.ready.has(refs[0]));
    assert.ok(timing.phases.some(phase => phase.name === "texture_prepare" && phase.reference === refs[0]));
    assets.assetEvents.dispatchEvent(invalidation);
    assert.equal(view.commit(normal.value).ok,false);
    assert.equal(view.current,optional.value);
    await view.dispose(normal.value);
  } finally {
    view.destroy();
  }
});

test("Scene drawing keeps animated parts between their neighboring sprite layers", async () => {
  const renderer = {canvas:{addEventListener(){}, removeEventListener(){}}, lost:false,
    prepareImages(){}, release(){}, setNodes(nodes) { this.nodes = nodes; }, destroy(){}};
  const image = name => ({name, width:16, height:16, close(){}});
  const parts = [image("part-a"), image("part-b")];
  const view = new SceneView(renderer, {
    image: async ({file}) => image(file.split("/").at(-1).replace(/\.png$/, "")),
    animation: async () => ({
      images:parts,
      evaluate:() => ({finished:true, nodes:parts.map((image, index) => ({
        image, matrix:[1,0,0,1,index * 2.5,0],
        ...(index === 0 ? {tint:[1,0.5,0.25,0.75], blend:[776,1]} : {}),
      }))}),
      dispose(){},
    }),
  });
  const placement = {px:10, py:20, sx:2, sy:1, rotate:0};
  const references = ["ui.image.below", "animation.center", "ui.image.above"];
  const scene = {version:2,scene:"user/home",assets:{ui:{button:{},window:{},"toggle button":{},
    image:{below:{...placement, file:"./assets/ui/below.png"}, above:{...placement, file:"./assets/ui/above.png"}}},
    animation:{center:placement}, background:{}, bgm:{}, se:{}}, asset_order:references, critical:references,prefetch:[],
    scroll_groups:{list:{px:0, py:0, width:100, height:80, scroll_x:true, scroll_y:false,
      members:references}}};
  try {
    const prepared = await view.prepare(scene, {});
    assert.equal(prepared.ok, true, prepared.error);
    assert.equal(view.commit(prepared.value).ok, true);
    assert.equal(view.scroll("list", 3, 0).ok, true);
    assert.deepEqual(renderer.nodes.map(node => node.image.name), ["below", "part-a", "part-b", "above"]);
    assert.deepEqual(renderer.nodes.map(node => node.matrix[4]), [7, 7, 12, 7]);
    assert.deepEqual(renderer.nodes.map(node => node.clip),
      Array(4).fill({x:-50, y:-40, width:100, height:80}));
    const webgl = Object.create(WebGLRenderer.prototype);
    webgl.rect = webgl.canvas = {width:1280, height:720};
    webgl.view = {left:0, top:0, width:1280, height:720, cx:640, cy:360, scale:1};
    const [below, partA, partB, above] = renderer.nodes;
    webgl.nodes = [below, {...below, clip:{...below.clip, x:1000}},
      {visible:false, layers:[{...partA, visible:true, geometry:null}]},
      {layers:[{...partA, geometry:below.geometry}, {...partB, geometry:below.geometry}]}, above];
    const uploaded = [];
    let imageName, vertices, blend, tint, uploads = 0;
    webgl.uniforms = {tint:"tint", patchUV:"uv"};
    webgl.texture = image => image.name;
    webgl.gl = {
      enable(){}, scissor(){}, bindBuffer(){}, uniform1i(){},
      blendFunc(...factors) { blend = factors; },
      uniform4fv(name, value) { if (name === "tint") tint = value; },
      bindTexture(_target, name) { imageName = name; },
      bufferData(_target, value) { vertices = value; uploads++; },
      drawArrays(_mode, first, count) { uploaded.push([imageName, vertices.subarray(first * 4, (first + count) * 4), blend, tint]); },
    };
    webgl.drawSprites();
    assert.equal(uploads, 1);
    assert.deepEqual(uploaded.map(([name]) => name), ["below", "part-a", "part-b", "above"]);
    assert.ok(uploaded.every(([, vertices]) => vertices instanceof Float32Array && vertices.length === 24));
    assert.ok(uploaded[1][1][0] < uploaded[2][1][0]);
    assert.deepEqual(uploaded.map(parts => parts[2]), [[770,771], [776,1], [770,771], [770,771]]);
    assert.deepEqual(uploaded.map(parts => parts[3]), [[1,1,1,1], [1,0.5,0.25,0.75], [1,1,1,1], [1,1,1,1]]);
    const shifted = {...below, drawMatrix:below.matrix.map((value, index) =>
      index === 4 ? value + below.geometry.width + 1 : value)};
    webgl.nodes = [shifted];
    webgl.canvas.getBoundingClientRect = () => ({left:0, top:0, width:1280, height:720});
    webgl.drawSprites();
    assert.equal(uploads, 2);
    assert.ok(uploaded.at(-1)[1][0] > uploaded[0][1][0]);
    assert.equal(webgl.hit(shifted, 640 + below.matrix[4], 360 - below.matrix[5]), true);
    const overlay = name => ({version:2,scene:name,overlay_options:{dim_below:false},assets:{bgm:{unused:{file:"./assets/unused.hca"}},se:{},background:{},animation:{},ui:{
      image:{},button:{},window:{},"toggle button":{shared:{...placement, default:"off",state:{
        off:{file:`./assets/ui/${name}-off.png`,uv:{u0:0,v0:0,u1:1,v1:1}},
        on:{file:`./assets/ui/${name}-on.png`,uv:{u0:0,v0:0,u1:1,v1:1}},
      }}}}}, asset_order:["ui.toggle button.shared"],critical:["ui.toggle button.shared"],prefetch:[]});
    const hud = overlay("hud"), picker = overlay("picker");
    const composited = await view.prepare({...scene,overlays:["hud","picker"]},null,{overlays:[hud,picker]});
    assert.equal(composited.ok,true,composited.error);
    assert.equal(view.commit(composited.value).ok,true);
    assert.equal(view.layers().length,1);
    assert.equal((await view.openOverlay("hud")).ok,true);
    assert.equal((await view.openOverlay("picker")).ok,true);
    assert.deepEqual(renderer.nodes.slice(-2).map(node => node.ref),["1/ui.toggle button.shared","2/ui.toggle button.shared"]);
    assert.equal((await view.toggle("2/ui.toggle button.shared")).ok,true);
    assert.deepEqual(renderer.nodes.slice(-2).map(node => node.image.name),["hud-off","picker-on"]);
    const reversed = await view.prepare({...scene,overlays:["picker","hud"]},null,{overlays:[picker,hud]});
    assert.equal(reversed.ok,true,reversed.error);
    assert.equal(view.commit(reversed.value).ok,true);
    assert.equal((await view.openOverlay("hud")).ok,true);
    assert.equal((await view.openOverlay("picker")).ok,true);
    assert.deepEqual(renderer.nodes.slice(-2).map(node => node.image.name),["picker-off","hud-off"]);
    const readImage = view.assets.image;
    view.assets.image = async (data, options) => {
      if (data.file.endsWith("hud-on.png")) throw new Error("Overlay image unavailable");
      return readImage(data, options);
    };
    const unavailable = await view.prepare({...scene,overlays:["hud","picker"]},null,{overlays:[hud,picker]});
    assert.equal(unavailable.ok,true);
    assert.equal(view.commit(unavailable.value).ok,true);
    assert.equal((await view.openOverlay("hud")).ok,false);
    assert.equal(view.layers().length,1);
    view.assets.image = readImage;
    const nestedHud = {...hud,overlays:["picker"]};
    const repeated = await view.prepare({...scene,overlays:["hud","picker"]},null,{overlays:[nestedHud,picker,picker]});
    assert.equal(repeated.ok,true,repeated.error);
    assert.equal(view.commit(repeated.value).ok,true);
    assert.equal((await view.openOverlay("hud")).ok,true);
    assert.equal((await view.openOverlay("picker","1/ui.toggle button.shared")).ok,true);
    assert.equal((await view.openOverlay("picker")).ok,true);
    assert.equal((await view.toggle("3/ui.toggle button.shared")).ok,true);
    assert.deepEqual(renderer.nodes.slice(-3).map(node => node.image.name),["hud-off","picker-off","picker-on"]);
    assert.equal((await view.closeOverlay()).ok,true);
    assert.deepEqual(renderer.nodes.slice(-2).map(node => node.image.name),["hud-off","picker-off"]);
  } finally {
    view.destroy();
  }
});

test("Rust Scene models update sprite state while JS retains image handles", async () => {
  const renderer={canvas:{addEventListener(){},removeEventListener(){}},lost:false,
    prepareImages(){},release(){},setNodes(nodes){this.nodes=nodes;},destroy(){}};
  const imageHandle = () => ({width:16,height:16,close(){}});
  const reads = [];
  let finishHiddenImage, failHiddenImage;
  let discardedIdle = 0;
  const assets={async image(data) {
    reads.push(data.file);
    if (data.file === "./assets/ui/background.png")
      return {...imageHandle(),width:1024,height:576};
    if (data.file === "./assets/ui/hidden-idle.png")
      return {...imageHandle(),close() { discardedIdle++; }};
    if (data.file === "./assets/ui/hidden-pressed.png")
      return new Promise((resolve, reject) => { finishHiddenImage = resolve; failHiddenImage = reject; });
    return imageHandle();
  }};
  const view=new SceneView(renderer,assets);
  const toggle=defaults=>({px:0,py:0,sx:1,sy:1,rotate:0,default:defaults,group:"choice",
    state:{on:{file:"./assets/ui/on.png",uv:{u0:0,v0:0,u1:1,v1:1}},off:{file:"./assets/ui/off.png",uv:{u0:0,v0:0,u1:1,v1:1}}}});
  const refs=["ui.toggle button.a","ui.toggle button.b"];
  const revealed = "ui.button.revealed";
  const sprite = {uv:{u0:0,v0:0,u1:1,v1:1}};
  const repeated = {file:"./assets/ui/edge.png",repeat:{file:"./assets/ui/tile.png"},
    edge_layout:{mode:"separate",right:{file:"./assets/ui/right.png"}}};
  const a = {...toggle("on"),events:[{type:"show",asset:{
    group:"button",name:"revealed",layer:2,critical:false,prefetch:false,
    data:{px:80,py:0,sx:2,sy:0.5,rotate:0,repeat_width:64,press_scale:0.5,
      state:{idle:repeated,"on push":repeated}},
  }}]};
  const b = {...toggle("off"),events:[{type:"show",asset:{
    group:"button",name:"hidden",layer:3,critical:true,prefetch:false,
    data:{px:0,py:0,sx:1,sy:1,rotate:0,state:{
      idle:{...sprite,file:"./assets/ui/hidden-idle.png"},
      "on push":{...sprite,file:"./assets/ui/hidden-pressed.png"},
    }},
  }}]};
  const scene={version:2,scene:"user/home",assets:{ui:{image:{},button:{},window:{},"toggle button":{a,b}},animation:{},
    background:{main:{file:"./assets/ui/background.png"}},bgm:{},se:{}},
    asset_order:refs,critical:["background.main",...refs],prefetch:[]};
  const prepared=await view.prepare(scene,{});
  assert.equal(prepared.ok,true);
  assert.equal(view.commit(prepared.value).ok,true);
  await view.current.models.get(revealed).pending;
  const background = renderer.nodes.find(node => node.ref === "background.main");
  assert.equal(renderer.nodes[0],background);
  assert.equal(background.geometry.width,1280);
  assert.equal(background.geometry.height,720);
  const leaderImage = imageHandle();
  view.dynamic.set("home_leader", {after:"background.main", node:{image:leaderImage}});
  view.refresh();
  assert.deepEqual(renderer.nodes.slice(0, 2).map(node => node.ref), ["background.main", "home_leader"]);
  assert.equal(renderer.nodes[1].image, leaderImage);
  view.dynamic.delete("home_leader");
  view.refresh();
  assert.equal(view.buttonData(revealed).sx,2);
  const revealNode = renderer.nodes.find(node=>node.ref===revealed);
  assert.deepEqual(revealNode.matrix,[2,0,0,0.5,80,0]);
  assert.equal(revealNode.hitGeometry.width,64);
  assert.equal(revealNode.layers.length,3);
  const repeatParts = ["edge", "tile", "right"].map(name => `./assets/ui/${name}.png`);
  assert.deepEqual(reads.filter(path => repeatParts.includes(path)), [...repeatParts, ...repeatParts]);
  const [pressed] = view.logic(view.current,"spriteNodes",[[revealed,revealNode.matrix]],revealed);
  assert.equal(pressed.sprite.key,"idle");
  assert.deepEqual(pressed.node.drawMatrix,[1,0,0,0.25,80,0]);
  assert.deepEqual(pressed.node.matrix,revealNode.matrix);
  assert.equal(reads.includes("./assets/ui/hidden-idle.png"),false);
  const model=view.current.models.get(refs[1]), image=model.states.get("on").image;
  const missing = view.toggle(refs[1]);
  await new Promise(resolve => setImmediate(resolve));
  const exception = new Error("pressed sprite unavailable");
  failHiddenImage(exception);
  const failure = await missing;
  assert.equal(failure.code,"SCENE_ASSET_LOAD_FAILED");
  assert.match(failure.error,/ui\.button\.hidden.*pressed sprite unavailable/);
  assert.equal(failure.reference, "ui.button.hidden");
  assert.equal(failure.path, "./assets/ui/hidden-pressed.png");
  assert.equal(failure.exception, exception);
  assert.equal(discardedIdle,1);
  assert.equal(view.current.models.get("ui.button.hidden").states.size,0);
  assert.equal(view.current.models.get(refs[0]).on,true);
  let activationCurrent = true;
  const toggleOn = view.toggle(refs[1], () => activationCurrent);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.current.models.get(refs[0]).on,true);
  assert.equal(renderer.nodes.some(node => node.ref === "ui.button.hidden"),false);
  activationCurrent = false;
  finishHiddenImage(imageHandle());
  assert.equal((await toggleOn).ok,false);
  assert.equal(view.current.models.get(refs[0]).on,true);
  assert.equal(renderer.nodes.some(node => node.ref === "ui.button.hidden"),false);
  const hiddenModel = view.current.models.get("ui.button.hidden");
  const pendingPath = "./assets/ui/hidden-pressed.png";
  hiddenModel.assetReads = {paths:new Set([pendingPath]), completed:new Set(), cancel(){}};
  const pendingToggle = await view.toggle(refs[1]);
  assert.equal(pendingToggle.ok,false);
  assert.equal(pendingToggle.reference,hiddenModel.ref);
  assert.equal(pendingToggle.path,pendingPath);
  assert.equal(view.current.models.get(refs[0]).on,true);
  assert.equal(hiddenModel.pending,null);
  assert.equal(hiddenModel.states.size,0);
  assert.equal(view.setButtonEnabled(refs[1],false).ok,true);
  assert.equal((await view.toggle(refs[1])).ok,false);
  assert.equal(view.setButtonEnabled(refs[1],true).ok,true);
  const retry = view.toggle(refs[1]);
  await new Promise(resolve => setImmediate(resolve));
  finishHiddenImage(imageHandle());
  assert.equal((await retry).value,true);
  assert.equal(renderer.nodes.some(node => node.ref === "ui.button.hidden"),true);
  const hidden = renderer.nodes.find(node => node.ref === "ui.button.hidden");
  const [pressedImage] = view.logic(view.current,"spriteNodes",[[hidden.ref,hidden.matrix]],hidden.ref);
  assert.equal(pressedImage.sprite.key,"on push");
  assert.equal(pressedImage.node.drawMatrix,undefined);
  assert.equal(view.current.models.get(refs[0]).on,false);
  assert.equal(view.buttonData(revealed),undefined);
  assert.equal(renderer.nodes.find(node => node.ref === refs[1]).image,image);
  assert.equal(view.setButtonEnabled(refs[1],false).ok,true);
  assert.equal(renderer.nodes.find(node => node.ref === refs[1]).interactive,false);
  const displayed = view.current;
  let released = 0;
  const candidate = {image:async()=>({width:16,height:16,close(){released++;}})};
  const required = {...scene,critical:[refs[0]]};
  assert.equal((await view.validateCritical(required,candidate)).ok,true);
  assert.equal(released,2);
  candidate.image=async()=>{throw new Error("candidate image missing");};
  assert.match((await view.validateCritical(required,candidate)).error,/candidate image missing/);
  assert.equal(view.current,displayed);
  const preview = new SceneView(renderer, candidate, {requireVisibleAssets:true});
  const incomplete = await preview.prepare({...scene, scene:"scene_downloading", critical:[]}, {});
  assert.equal(incomplete.code, "SCENE_REQUIRED_ASSET_UNAVAILABLE");
  assert.match(incomplete.error, /candidate image missing/);
  assert.equal(preview.current, null);
  preview.input.destroy();
  await view.dispose(view.current);
  await view.dispose(view.current);
  assert.equal(view.isDistributionCurrent({}),true);
  view.destroy();
  assert.equal(view.isDistributionCurrent({}),false);
  assert.equal(view.isCurrent({}),false);
  view.destroy();
});

test("a title commit fades from black and redraws keep the same animation", () => {
  const events = [];
  const renderer = {canvas:{addEventListener(){},removeEventListener(){}}, setNodes(){}, destroy(){}};
  const titleFade = {animate(frames, options) {
    events.push([frames, options]);
    return {cancel() { events.push("cancel"); }};
  }};
  const view = new SceneView(renderer, {}, {titleFade, onCommit:name => events.push(name)});
  view.refresh = () => renderer.setNodes([]);
  view.dispose = () => {};
  const state = name => ({scene:{scene:name}, models:new Map(), videos:new Map()});
  assert.equal(view.commit(state("title")).ok, true);
  view.refresh();
  assert.deepEqual(events, [[[{opacity:1}, {opacity:0}], {duration:500, easing:"linear"}], "title"]);
  assert.equal(view.commit(state("user/home")).ok, true);
  assert.deepEqual(events.slice(2), ["cancel", "user/home"]);
  view.destroy();
});
