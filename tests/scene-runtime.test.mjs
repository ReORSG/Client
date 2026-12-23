import core from "./wasm-core.mjs";
import {installOfflineSceneActions} from "../web/quest/navigation/offline-scene-actions.js";
import {questAdmissionLoading, waitForQuestAdmissionStage} from "../web/quest/admission/quest-admission-loading.js";
import {installOfflineEconomyUI} from "../web/economy/offline-economy-ui.js";
import {installOfflineItemView} from "../web/quest/navigation/offline-item-view.js";
import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {runInNewContext} from "node:vm";
import {webcrypto, createHash} from "node:crypto";
import {SceneRuntime} from "../web/scene/scene-runtime.js";
import {projectScene} from "../web/scene/scene-schema.js";
import {displayInitialProgressScene} from "../web/scene/startup/initial-progress-scene.js";
import {createImportProgress, describeDirectImport, describeStagedImport, importSummary} from "../web/data/legacy-import/asset-import-results.js";
import {createAssetImportScreen} from "../web/data/legacy-import/asset-import-screen.js";
import {describeImportInterruption, importPausedMessage} from "../web/data/legacy-import/asset-import-errors.js";
import {resolveBindings} from "../web/scene/scene-bindings.js";
import {confirmCriticalSceneFiles, SceneView} from "../web/scene/scene-view.js";
import {invalidateSceneAudio, playSceneAudio, prepareSceneAudio, switchSceneBgm} from "../web/scene/scene-audio.js";
import {loadSceneModel} from "../web/scene/scene-resources.js";
import {buildSceneNodes} from "../web/scene/scene-drawing.js";
import {disposeSceneLabels, prepareSceneLabels} from "../web/scene/scene-text.js";
import {SceneInput} from "../web/scene/scene-input.js";
import {installUnitCardHold} from "../web/economy/unit-card-hold.js";
import {createCharacterListScene, CHARACTER_LIST_SCENE} from "../web/economy/character-list-scene.js";
import {installQuestForeground} from "../web/quest/battle/quest-foreground.js";
import {WebGLRenderer} from "../web/graphics/webgl-renderer.js";
import {installSceneRetry} from "../web/scene/scene-retry.js";
import {createGameDataPreparation} from "../web/data/game-assets/game-data-preparation.js";
import {titlePreparation} from "../web/data/startup/title-preparation.js";
import {SceneAssets} from "../web/scene/scene-assets.js";
import {sceneFileReadQueue} from "../web/scene/assets/file-read-queue.js";
import {verifyBuildDictionaryCompatibility} from "../web/data/dictionary/build-dictionary-compatibility.js";
import {validateCandidateDictionary} from "../web/data/client-build/candidate-validation-probe.js";
import {checkDistributionRevision, prepareDistribution, readVerifiedScene} from "../web/data/distribution/distribution.js";
import {createDistributionScenes} from "../web/data/distribution/distribution-scenes.js";
import {collectDistributionFiles} from "../web/data/distribution/distribution-downloads.js";
import {runPlannedImportPhases, savePlannedImports, selectImportCandidates} from "../web/data/legacy-import/asset-import-plan.js";
import {validateStaticSources} from "../web/data/distribution/static-source-validation.js";
import {connectTrialAssets, serveTrialAssets} from "../web/data/client-build/trial-asset-channel.js";
import {allocateLocalId, assetWriterTransaction} from "../web/data/storage/offline-store.js";
import {collectTrialModules, rewriteTrialImports} from "../web/data/client-build/trial-module-graph.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "../web/data/dictionary/dictionary-release.js";
import {repairSavedDictionaryRelease} from "../web/data/dictionary/dictionary-release-repair.js";
import {selectClientBuild, selectedClientBuild} from "../web/data/client-build/client-build-storage.js";

const emptyDictionaryText = JSON.stringify({directories:[],files:{},hash_groups:{}});
const dictionaryText = (directory, ...names) => JSON.stringify({directories:["./assets/"+directory],files:Object.fromEntries(names.map(name => [name,[0]])),hash_groups:{}});
const fixturePaths = new Map();
function wireSceneText(scene) {
  return JSON.stringify(scene, (key, value) => {
    if (!["file", "plist"].includes(key) || typeof value !== "string") return value;
    const sha256 = createHash("sha256").update(value).digest("hex");
    fixturePaths.set(sha256, value);
    return {name:value.split("/").at(-1),sha256};
  });
}
const fixtureAssets = {resolveSceneReference:async reference => fixturePaths.get(reference.sha256)};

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
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /data-draw-action|data-gacha-code|id="offline-item-balances"|data-gacha-balances|data-gacha-fixed-options|offline-draw-result|offline-draw-history|offline-draw-awards|offline-draw-lookup/);
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => saved ? Object.defineProperty(globalThis, "document", saved) : delete globalThis.document);
  const retry = {}, status = {};
  const nodes = new Map([["#offline-inventory-retry", retry]]);
  const owned = {replaceChildren(...rows){ this.rows = rows; }};
  const inventoryRetry = {}, inventoryStatus = {};
  const inventory = {querySelector:selector => ({ol:owned, "[role=status]":inventoryStatus,
    "#offline-unit-inventory-retry":inventoryRetry})[selector]};
  nodes.set("#offline-gacha-inventory", inventory);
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
  const ui = installOfflineEconomyUI(runtime, {current:() => true,
    readDrawReceipt:id => new Promise(resolve => receiptRequests.set(id, resolve)),
    readDrawHistory:async () => inventorySyncFailed
      ? {owned:null, inventory:{ok:false,error:"Cannot synchronize"}} : ({owned:[
      {owned_instance_id:0, character_id:0},{character_id:1001,owned_instance_id:3},{owned_instance_id:0, character_id:0},
      {character_id:1001,owned_instance_id:4}],inventory:{ok:true},receiptIds:[],latestDraw:null,recoveredDraw:null}),
    showError:() => {},
    repairGameData:async redownload => {
      repairRequests.push(redownload);
      return {ok:true};
    }});
  ui.setScene("title");
  assert.equal(inventory.hidden, true);
  assert.equal(gachaControls.hidden, true);
  assert.equal((await ui.drawFromScene("rare_gacha_1")).ok, false);
  ui.setScene("gacha/gacha_top");
  assert.equal(inventory.hidden, true);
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
  assert.equal(inventory.hidden,false);
  assert.equal(inventoryStatus.textContent,"所持 2 / 4");
  assert.deepEqual(owned.rows.map(row => row.children[0]),
    ["Character ID 1001・所持個体 3","Character ID 1001・所持個体 4"]);
  inventorySyncFailed = true;
  await ui.refreshOfflineEconomy(null,true);
  assert.match(inventoryStatus.textContent, /GACHA_INVENTORY_SYNC_FAILED/);
  assert.equal(owned.rows.length,0);
  assert.equal(inventoryRetry.hidden,false);
  inventorySyncFailed = false;
  const recoveringInventory = inventoryRetry.onclick();
  assert.equal(inventoryRetry.disabled,true);
  await recoveringInventory;
  assert.equal(inventoryRetry.disabled,false);
  assert.equal(inventoryRetry.hidden,true);
  assert.equal(inventoryStatus.textContent,"所持 2 / 4");
  ui.setScene("unit_enhance");
  assert.equal(inventory.hidden,true);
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

test("only the latest game-data preparation updates progress and saved party", async () => {
  const reports = [];
  const pending = [];
  const retry = {};
  const runtime = {gameAssets:{prepare:options => new Promise(resolve => pending.push({options, resolve}))},
    questParty:{read:async () => ({ok:true,value:"party"})}};
  const prepare = createGameDataPreparation(runtime, {
    current:() => true, dataRetry:retry,
    dataStatus:{onProgress:task => reports.push(task), showDataStatus:result => reports.push(result.value),
      finish() { reports.push("finished"); retry.disabled = false; }},
    refreshQuestSelection() {}, verifyQuestResume:async () => {},
  });
  const older = prepare(false);
  const newest = prepare(true);
  pending[0].options.onProgress("old progress");
  pending[0].resolve({ok:true,value:"old"});
  await older;
  assert.deepEqual(reports,[]);
  assert.equal(retry.disabled,true);
  pending[1].options.onProgress("new progress");
  pending[1].resolve({ok:true,value:"new"});
  await newest;
  assert.deepEqual(reports,["new progress","new","finished"]);
  assert.equal(runtime.questPartyState.value,"party");
});

test("the isolated title module graph resolves all static Scene dependencies from the verified input map", async () => {
  const modules = new Map(await collectTrialModules(["scene/trial-scene-renderer.js"], path =>
    readFile(new URL("../web/" + path, import.meta.url), "utf8")));
  assert.ok(modules.has("reorsg-trial/graphics/webgl-renderer.js"));
  assert.ok(modules.has("reorsg-trial/audio/trial-audio.js"));
  assert.ok(modules.has("reorsg-trial/data/client-build/trial-asset-channel.js"));
  for (const source of modules.values())
    assert.doesNotMatch(source, /(^[ \t]*import[ \t]*|\bfrom[ \t]+)["']\.\.?\//m);
  assert.throws(() => rewriteTrialImports("scene/trial-scene-renderer.js", 'import "https://example.test/remote.js";'),
    /Unsupported import/);
  const dynamic = rewriteTrialImports("scene/trial-scene-renderer.js", 'const module = await import("./next.js");', {includeDynamic:true});
  assert.deepEqual([...dynamic.imports], ["scene/next.js"]);
  assert.match(dynamic.code, /import\("reorsg-trial\/scene\/next\.js"\)/);
});

test("published Client entry points resolve static dependencies without retired import modules", async () => {
  const roots = ["app.js", "data/bootstrap-install.js", "data/bootstrap-quest-recovery.js",
    "data/client-build/client-build-trial.js", "data/client-build/client-build-startup.js"];
  const modules = new Map(await collectTrialModules(roots, path => {
    assert.ok(!path.startsWith("data/legacy-import/"), `Published Client depends on ${path}`);
    const source = path === "pkg/reorsg_client.js" ? "../target/contract-wasm/reorsg_client.js" : "../web/" + path;
    return readFile(new URL(source, import.meta.url), "utf8");
  }));
  for (const path of ["data/storage/offline-store.js", "data/distribution/distribution.js",
    "data/dictionary/dictionary-release.js", "data/local-deletion/local-deletion.js",
    "quest/admission/quest-entry.js", "quest/battle/quest-battle-controller.js"]) {
    assert.ok(modules.has(`reorsg-trial/${path}`), `Missing dependency ${path}`);
  }
});

test("trial rendering can request verified asset bytes but has no write operation", async () => {
  const {port1, port2} = new MessageChannel();
  const client = connectTrialAssets(port2);
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return {promise, resolve};
  };
  const pending = deferred();
  const reading = deferred();
  const released = deferred();
  let releaseCount = 0;
  const stop = serveTrialAssets(port1, {
    paths:async () => new Set(["ui/test.png"]),
    file:async () => {
      reading.resolve();
      return pending.promise;
    },
    bytes:async path => {
      assert.equal(path, "./assets/ui/test.png");
      return {bytes:new Uint8Array([9, 8, 7]).buffer, hash:"verified", extension:"png"};
    },
  }, () => { releaseCount++; released.resolve(); });
  try {
    assert.deepEqual(await client.request("paths", "png"), ["ui/test.png"]);
    const resource = await client.request("bytes", "./assets/ui/test.png");
    assert.deepEqual([...new Uint8Array(resource.bytes)], [9, 8, 7]);
    assert.equal(resource.hash, "verified");
    await assert.rejects(client.request("writeFile", "./assets/ui/test.png"), /Unsupported trial asset request/);
    const request = assert.rejects(client.request("file", "./assets/ui/test.png"), /channel closed/);
    await reading.promise;
    stop();
    assert.equal(releaseCount, 0);
    client.close();
    await request;
    pending.resolve(new Blob());
    await released.promise;
    stop();
    assert.equal(releaseCount, 1);
  } finally { client.close(); stop(); pending.resolve(new Blob()); }
  await assert.rejects(client.request("paths", "png"), /channel closed/);
});

test("trial mode rejects writer tickets and ID allocation before opening IndexedDB", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "location");
  t.after(() => original ? Object.defineProperty(globalThis, "location", original) : delete globalThis.location);
  Object.defineProperty(globalThis, "location", {configurable:true, value:new URL("https://client.test/?client_trial=1")});
  await assert.rejects(allocateLocalId("operation_id"), /試験起動中/);
  await assert.rejects(assetWriterTransaction(() => assert.fail("writer callback"), true), /試験起動中/);
});

test("title preflight checks only critical source files without a renderer", async () => {
  const scene = {
    version:2, scene:"title",
    assets: {bgm:{theme:{file:"./assets/music/title.hca"}}, se:{extra:{file:"./assets/music/extra.hca"}},
      background:{},animation:{},ui:{image:{},button:{},"toggle button":{},window:{}}},
    asset_order:[], critical:["bgm.theme"], prefetch:["se.extra"],
  };
  const requests = [];
  const assets = {file: async path => { requests.push(path); throw new Error("missing test asset"); }};
  const result = await confirmCriticalSceneFiles(scene, assets);
  assert.equal(result.path, "./assets/music/title.hca");
  assert.equal(result.code, "SCENE_REQUIRED_ASSET_UNAVAILABLE");
  assert.deepEqual(requests, ["./assets/music/title.hca"]);
  const controller = new AbortController();
  await assert.rejects(confirmCriticalSceneFiles({...scene, critical:["bgm.theme", "se.extra"]}, {
    async file(path) {
      assert.equal(path, "./assets/music/title.hca");
      controller.abort();
    },
  }, controller.signal), {name:"AbortError"});

  const image = {file:"./assets/ui/button.png", uv:{u0:0,v0:0,u1:1,v1:1}};
  const data = {px:0,py:0,sx:1,sy:1,rotate:0,state:{idle:image,"on push":image,hover:image}};
  const ref = "ui.button.begin";
  const invalid = {...scene, asset_order:[ref], critical:[ref]};
  invalid.assets.ui.button.begin = data;
  const preflight = await confirmCriticalSceneFiles(invalid, {file:async () => assert.fail("Unexpected file read")});
  assert.equal(preflight.code, "SCENE_DATA_INVALID");

  const sharedFiles = [];
  const valid = {...invalid, assets:{...invalid.assets, ui:{...invalid.assets.ui,
    button:{begin:{...data,state:{idle:image,"on push":image}}}}}};
  const checked = await confirmCriticalSceneFiles(valid, {
    file:async path => sharedFiles.push(path),
  });
  assert.equal(checked.ok, true);
  assert.deepEqual(sharedFiles, [image.file]);

  const state = {scene:invalid, ready:new Set(), images:new Set()};
  const model = {kind:"button", ref, data};
  await loadSceneModel({renderer:{}}, state, model, {image:async () => assert.fail("Unexpected image decode")});
  assert.match(model.error, /expected idle and on push states/);
  assert.equal(state.ready.has(ref), false);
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

test("offline startup reconciles an interrupted activation only after OPFS readback", async t => {
  const sha256 = value => createHash("sha256").update(value).digest("hex");
  const bodies = {
    "runtime_config.json": '{"entry_scene":"title"}',
    "assets/scene/scene_index.json": JSON.stringify({scenes:["user/home", "title"].map(scene_name => ({
      scene_name, path:"./assets/scene/" + scene_name + ".json", scene_id: Number.parseInt(sha256(scene_name).slice(0, 12), 16),
    }))}),
    "assets/scene/title.json": JSON.stringify({version:2, scene:"title",
      assets:{bgm:{},se:{},background:{},animation:{},
        ui:{image:{},button:{}, "toggle button":{},window:{}}},
      asset_order:[],critical:[],prefetch:[]}),
    "assets/scene/user/home.json": "{}",
    "assets/fallback_assets/character.png": "release-verified-by-startup",
  };
  bodies["assets/scene/user/home.json"] = bodies["assets/scene/title.json"].replace('"scene":"title"', '"scene":"user/home"');
  const files = Object.keys(bodies).sort().map(path => ({
    path:"./" + path, size_bytes: Buffer.byteLength(bodies[path]),
    sha256: sha256(bodies[path]), required_for:path.endsWith("/home.json") ? "scene" : "client",
  }));
  const manifest = JSON.stringify({schema_version:2, client_build_id:7, files});
  const version = sha256(manifest);
  const record = {stage:"verified", operation_id:1, target_identity:{unit:"client", version},
    manifest_sha256:sha256(manifest)};
  const records = [];
  const recoveryLocks = [];
  let opfsConfig = "{}";
  let homeDownload;
  let homeFile;
  let homeCache;
  let activeVersion = version;
  const storageRecords = new Map([["quest:asset-writer-store-uninitialized",true]]);
  const db = {close() {}, transaction() {
    let pending = 0;
    const tx = {objectStore: store => ({
      get(key) {
        const request = {};
        pending++;
        queueMicrotask(() => {
          request.result = storageRecords.get(`${store}:${key}`);
          request.onsuccess();
          if (--pending === 0) tx.oncomplete();
        });
        return request;
      },
      put: (value,key) => storageRecords.set(`${store}:${key}`,value),
    })};
    return tx;
  }};
  const directory = {
    getDirectoryHandle: async () => directory,
    getFileHandle: async name => ({
      getFile: async () => {
        assert.notEqual(name, "character.png");
        return new Blob([name === "runtime_config.json"
          ? opfsConfig : name === "home.json" ? homeFile : bodies["assets/scene/" + name]]);
      },
      createWritable: async () => ({
        write: async bytes => {
          assert.equal(name, "home.json");
          assert.equal(storageRecords.get("asset_writer_state:owner").tickets[0].state,"issued");
          homeFile = bytes;
        },
        close: async () => {},
      }),
    }),
  };
  const globals = {
    location: new URL("https://client.invalid/"),
    navigator: {locks:{request: async (key, _options, callback) => {
      recoveryLocks.push(key);
      return callback({});
    }},
      storage:{getDirectory: async () => directory}},
    indexedDB:{open() {
      const request = {result:db};
      queueMicrotask(() => request.onsuccess());
      return request;
    }},
    fetch: async (path, options) => {
      assert.notEqual(homeDownload, undefined, "offline startup must not fetch");
      assert.equal(path, "./assets/scene/user/home.json");
      assert.equal(options.headers["X-ReORSG-Redownload"], "1");
      return new Response(homeDownload);
    },
    caches: {open: async name => ({
      match: async url => {
        const path = new URL(url).pathname.slice(1);
        if (name === "reorsg-active") {
          if (path === "active") return new Response("reorsg-static-" + activeVersion);
          if (path === "static-update-journal") return Response.json(record);
        }
        if (path === "static_manifest.json") return new Response(manifest, {
          headers:{"X-ReORSG-Manifest-SHA256": sha256(manifest)},
        });
        if (path.endsWith("/home.json")) return homeCache?.clone();
        if (Object.hasOwn(bodies, path) && !path.endsWith("/home.json")) return new Response(bodies[path]);
      },
      put: async (url, value) => {
        if (url.pathname.endsWith("/home.json")) homeCache = value.clone();
        else records.push([url.pathname, await value.json()]);
      },
    })},
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable:true});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  const start = (clientBuildId = "7") => prepareDistribution({
    clientBuildId, validateCandidate: (...args) => validateStaticSources(core, ...args),
  });
  assert.equal((await start("8")).diagnostic, "client_build_id_mismatch");
  assert.equal((await start()).diagnostic, "size_mismatch");
  assert.equal(records.length, 0);
  opfsConfig = bodies["runtime_config.json"];
  const verifiedSources = new Map(Object.entries(bodies).map(([path, body]) => [path, Buffer.from(body)]));
  verifiedSources.set("pkg/reorsg_client_bg.wasm", new class extends Blob {
    arrayBuffer() { assert.fail("Binary payload must not be loaded for static JSON validation"); }
  }(["verified binary"]));
  const index = "assets/scene/scene_index.json";
  verifiedSources.delete(index);
  assert.equal((await validateStaticSources(core, verifiedSources)).kind, "missing");
  verifiedSources.set(index, Buffer.from('{"scenes":{}}'));
  const invalidIndex = await validateStaticSources(core, verifiedSources);
  assert.equal(invalidIndex.kind, "invalid_published_data");
  assert.equal(invalidIndex.path, index);
  const indexBody = String(bodies[index]);
  verifiedSources.set(index, new Blob([indexBody.replace(/("scene_id"\s*:\s*)(\d+)/g, "$1$2.0")]));
  assert.equal((await validateStaticSources(core, verifiedSources)).ok, true);
  verifiedSources.set(index, Buffer.from(indexBody.replace(/("scene_id"\s*:\s*)\d+/, (_, key) => key + "0")));
  assert.equal((await validateStaticSources(core, verifiedSources)).diagnostic, "invalid SceneID");
  const ready = await start();
  assert.equal(ready.ok, true);
  assert.ok(recoveryLocks.includes("reorsg-static-activation"));
  assert.equal((await ready.value.readScene("title")).ok, true);
  assert.equal((await ready.value.readScene("user/home")).diagnostic, "missing_cached_file");
  assert.deepEqual(records, [["/static-update-journal", {...record, stage:"committed"}]]);
  const validate = (bytes, name) => JSON.parse(core.validate_scene(new TextDecoder().decode(bytes), name));
  const repair = () => ready.value.repairScene("user/home", validate);
  activeVersion = "a".repeat(64);
  assert.equal((await repair()).ok, false);
  assert.equal(homeFile, undefined);
  activeVersion = version;
  homeDownload = bodies["assets/scene/user/home.json"].replace('"user/home"', '"user/swap"');
  assert.equal((await repair()).diagnostic, "hash_mismatch");
  assert.equal(homeFile, undefined);
  homeDownload = bodies["assets/scene/user/home.json"];
  assert.equal((await repair()).ok, true);
  assert.equal(storageRecords.get("asset_writer_state:owner").tickets[0].state,"drained");
  assert.equal((await ready.value.readScene("user/home")).ok, true);
  homeCache = undefined;
  const restarted = await start();
  homeDownload = bodies["assets/scene/user/home.json"];
  const invalid = await restarted.value.repairScene("user/home", () => ({ok: false, error: "invalid_scene"}));
  assert.equal(invalid.kind, "invalid_published_data");
  assert.equal((await restarted.value.readScene("user/home")).diagnostic, "invalid_scene");
  homeDownload = undefined;
  assert.equal(await restarted.value.repairScene("user/home", validate), invalid);
  assert.equal((await restarted.value.readScene("title")).ok, true);
});

test("fixed Build Scene repair requires the durable Active reference and requests its pinned URL", async t => {
  const globals = ["location", "navigator", "fetch", "caches", "reorsgClientBuildState"];
  const original = globals.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const previousBuild = selectedClientBuild();
  t.after(() => {
    selectClientBuild(previousBuild);
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  const baseUrl = new URL("https://client.test/game/");
  const version = "scene-repair-fixture";
  const id = createHash("sha256").update(version).digest().readUIntBE(0, 6);
  const path = "assets/scene/menu/home.json";
  const file = (path, kind, size_bytes = 1) => ({path:"./" + path, kind, size_bytes, sha256:"b".repeat(64)});
  const files = [
    file("LICENSE", "license"),
    file("assets/fallback_assets/character.png", "fallback_asset"),
    file("assets/scene/loading_assets.json", "scene_json"),
    file(path, "scene_json", 256),
    file("assets/scene/scene_downloading.json", "scene_json"),
    file("assets/scene/scene_index.json", "scene_index"),
    file("assets/scene/title.json", "scene_json"),
    file("bootstrap/bootstrap.js", "javascript"),
    file("bootstrap/index.html", "html"),
    file("build-state.js", "javascript"),
    file("data/bootstrap-install.js", "javascript"),
    file("data/bootstrap-quest-recovery.js", "javascript"),
    file("index.html", "html"),
    file("manifest.webmanifest", "web_app_manifest"),
    file("pkg/reorsg_client.js", "javascript"),
    file("pkg/reorsg_client_bg.wasm", "wasm"),
    file("sw.js", "service_worker"),
  ];
  const fixedManifest = JSON.stringify({schema_version:3, client_version:version, client_build_id:id,
    game_assets_commit_sha:"a".repeat(40), supported_dictionary_schema_versions:[2], files});
  const manifestHash = createHash("sha256").update(fixedManifest).digest("hex");
  const build = {id, manifestHash, cacheName:"active-build"};
  let persisted = {active:build};
  Object.defineProperty(globalThis, "reorsgClientBuildState", {configurable:true, value:async () => persisted});
  Object.defineProperty(globalThis, "location", {configurable:true,
    value:new URL(`builds/${id}/index.html`, baseUrl)});
  function directory(parts = []) {
    return {
      getDirectoryHandle:async part => directory([...parts, part]),
      getFileHandle:async name => {
        assert.ok(["game/versions", "assets/.versions"].includes(parts.slice(0, 2).join("/")));
        assert.equal(parts[2], String(id));
        if (parts.length !== 3 || name !== "static_manifest.json")
          throw new DOMException("Fixture file absent", "NotFoundError");
        return {getFile:async () => new Blob([fixedManifest])};
      },
    };
  }
  Object.defineProperty(globalThis, "navigator", {configurable:true,
    value:{locks:{request:(_name, _options, work) => work({})}, storage:{getDirectory:async () => directory()}}});
  const cached = new Map();
  Object.defineProperty(globalThis, "caches", {configurable:true, value:{open:async name => {
    assert.equal(name, build.cacheName, "Fixed startup must not read the obsolete Active pointer");
    return {
      match:async url => cached.get(String(url))?.clone(),
      put:async (url, response) => { cached.set(String(url), response.clone()); },
    };
  }}});
  const startup = await prepareDistribution({activeBuild:build, clientBuildId:String(build.id)});
  assert.equal(startup.diagnostic,"missing_cached_file", startup.error);
  assert.equal(await cached.get(new URL("static_manifest.json", baseUrl).href)?.text(), fixedManifest);
  let fetched;
  let sceneResponse = () => new Response(null, {status:404});
  Object.defineProperty(globalThis, "fetch", {configurable:true,
    value:async (url, options) => {
      fetched = {url, revision:options.headers["X-ReORSG-Update-Revision"]};
      return sceneResponse();
    }});
  selectClientBuild(build);
  const distribution = createDistributionScenes({cache:{}, baseUrl, activeBuild:build,
    manifest:{version:build.manifestHash, files:files.map(entry => ({...entry, path:entry.path.slice(2)}))}});
  distribution.setIndex(new Map([["menu/home", path], ["scene_downloading", "assets/scene/scene_downloading.json"], ["title", "assets/scene/title.json"]]));
  assert.deepEqual([...distribution.scenePaths], [path]);
  assert.equal((await distribution.repairScene("scene_downloading", () => assert.fail("Use Build recovery"))).ok, false);
  assert.equal(fetched, undefined);
  const repaired = await distribution.repairScene("menu/home", () => assert.fail("Missing Scene bytes cannot be validated"));
  assert.equal(repaired.kind, "missing");
  assert.deepEqual(fetched, {url:new URL(`builds/${id}/${path}`, baseUrl).href, revision:build.manifestHash});
  sceneResponse = () => new Response("x".repeat(257));
  const oversized = await distribution.repairScene("menu/home", () => assert.fail("Oversized Scene must not be decoded"));
  assert.equal(oversized.kind, "corrupt");
  assert.equal(oversized.path, path);
  assert.equal(oversized.diagnostic, "size_mismatch");
  assert.deepEqual(oversized.logContext, {stage:"fetch_scene", expected_size:256, actual_size:257, http_status:200});
  fetched = undefined;
  persisted = {active:{...build, id:8}};
  assert.equal((await distribution.repairScene("menu/home", () => assert.fail("Stale Build"))).ok, false);
  persisted = {active:build, pending:{}};
  assert.equal((await distribution.repairScene("menu/home", () => assert.fail("Pending update"))).ok, false);
  assert.equal(fetched, undefined);
});

test("initial distribution resumes only digest-matching staged files", async t => {
  const hash = text => createHash("sha256").update(text).digest("hex");
  const files = ["a.js", "b.js"].map(path => ({
    path, size_bytes:path.length, sha256:hash(path),
  }));
  const manifest = JSON.stringify({schema_version:2, client_build_id:7,
    files:files.map(entry => ({...entry, path:"./" + entry.path, required_for:"client"}))});
  const updatedFiles = new Map([
    ["./game_assets_manifest.json", JSON.stringify({schema_version:1, files:[{
      path:"./assets/example.bin", kind:"repository_data", size_bytes:1, sha256:hash("x"),
    }]})],
    ["./game_assets_source.json", JSON.stringify({schema_version:2, commit_sha:"a".repeat(40), release_tag:null})],
  ]);
  const updatedManifest = JSON.stringify({schema_version:2,client_build_id:8,
    files:[...updatedFiles].map(([path,body]) => ({path,size_bytes:body.length,sha256:hash(body),required_for:"client"}))});
  let servedManifest = manifest;
  const stores = new Map();
  const requests = [];
  let lastId;
  let completeDownload = false;
  const db = {close() {}, transaction() {
    const tx = {objectStore: () => ({
      get() {
        const request = {};
        queueMicrotask(() => {
          request.result = lastId;
          request.onsuccess();
          tx.oncomplete();
        });
        return request;
      },
      put: value => { lastId = value; },
    })};
    return tx;
  }};
  const globals = {
    location:new URL("https://client.invalid/"),
    navigator:{locks:{request:async (_name, _opts, callback) => callback({})}},
    indexedDB:{open() {
      const request = {result:db};
      queueMicrotask(() => request.onsuccess());
      return request;
    }},
    caches:{open:async name => {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        match:async url => entries.get(String(url))?.clone(),
        put:async (url, response) => entries.set(String(url), response.clone()),
      };
    }},
    fetch:async path => {
      requests.push(path);
      if (path === "./b.js" && !completeDownload) throw new Error("interrupted fixture");
      return new Response(path === "./static_manifest.json" ? servedManifest : updatedFiles.get(path) ?? path.slice(2));
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable:true});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  const start = () => prepareDistribution({clientBuildId:"7", validateCandidate: () => assert.fail("incomplete input")});
  assert.equal((await checkDistributionRevision({id:7, manifestHash:hash(manifest)})).ok, false);
  assert.deepEqual(requests.splice(0), ["./static_manifest.json"]);
  const sourcePath = "./game_assets_source.json";
  servedManifest = manifest;
  assert.equal(stores.size,0);
  assert.equal((await start()).path, "b.js");
  assert.deepEqual(requests.splice(0), ["./static_manifest.json", "./a.js", "./b.js"]);
  assert.equal((await start()).path, "b.js");
  assert.deepEqual(requests.splice(0), ["./static_manifest.json", "./b.js"]);
  stores.get("reorsg-staging-" + hash(manifest)).set("https://client.invalid/a.js", new Response("x.js"));
  assert.equal((await start()).path, "b.js");
  assert.deepEqual(requests, ["./static_manifest.json", "./a.js", "./b.js"]);
  assert.equal(stores.get("reorsg-active").has("https://client.invalid/active"), false);
  assert.equal(lastId, 3);
  completeDownload = true;
  const invalid = {ok: false, kind: "invalid_published_data", path: "b.js"};
  const validateCandidate = () => invalid;
  const check = () => prepareDistribution({clientBuildId: "7", networkOnly: true, validateCandidate});
  requests.length = 0;
  assert.equal(await check(), invalid);
  assert.deepEqual(requests.splice(0), ["./static_manifest.json", "./a.js", "./b.js"]);
  assert.equal(await check(), invalid);
  assert.deepEqual(requests, ["./static_manifest.json"]);
  assert.equal(stores.get("reorsg-active").has("https://client.invalid/active"), false);
  const activeUrl = "https://client.invalid/active";
  const startingCache = "reorsg-static-" + hash(manifest);
  stores.get("reorsg-active").set(activeUrl,new Response(startingCache));
  const checkStage = () => prepareDistribution({networkOnly:true,expectedRevision:hash(updatedManifest),
    validateCandidate: files => {
      assert.equal(files.size,updatedFiles.size);
      return {ok:true};
    }});
  requests.length = 0;
  assert.equal((await checkStage()).ok,false);
  assert.deepEqual(requests.splice(0),["./static_manifest.json"]);
  servedManifest = updatedManifest;
  assert.deepEqual((await checkStage()).value,{version:hash(updatedManifest),clientBuildId:8,sharedAssets:[]});
  assert.deepEqual(requests.splice(0),["./static_manifest.json","./game_assets_manifest.json",sourcePath]);
  assert.equal(await stores.get("reorsg-active").get(activeUrl).clone().text(),startingCache);
  assert.deepEqual((await checkStage()).value,{version:hash(updatedManifest),clientBuildId:8,sharedAssets:[]});
  assert.deepEqual(requests,["./static_manifest.json"]);
});

test("fixed first install adopts verified startup files with unavailable Scene and Gacha data", async () => {
  const source = await readFile(new URL("../web/sw.js", import.meta.url), "utf8");
  const scope = "https://client.test/game/";
  const titlePath = "./assets/scene/title.json";
  const homePath = "./assets/scene/menu/home.json";
  const progressPath = "./assets/scene/scene_downloading.json";
  const assetsProgressPath = "./assets/scene/loading_assets.json";
  const indexPath = "./assets/scene/scene_index.json";
  const title = '{"scene":"title"}';
  const indexBody = JSON.stringify({scenes:[["loading_assets", assetsProgressPath], ["menu/home", homePath], ["scene_downloading", progressPath], ["title", titlePath]].map(([scene_name, path]) => ({scene_name, path, scene_id:createHash("sha256").update(scene_name).digest().readUIntBE(0, 6)}))});
  const shell = [["./index.html","html"], ["./build-state.js","javascript"],
    ["./data/bootstrap-quest-recovery.js","javascript"],
    ["./pkg/reorsg_client.js","javascript"], ["./pkg/reorsg_client_bg.wasm","wasm"]];
  const version = "bootstrap-adoption-fixture";
  const id = createHash("sha256").update(version).digest().readUIntBE(0, 6);
  const makeManifest = startup => JSON.stringify({schema_version:3, client_version:version, client_build_id:id, supported_dictionary_schema_versions:[2],
    files:[...startup, [titlePath,"scene_json"], [progressPath,"scene_json"], [assetsProgressPath,"scene_json"], [indexPath,"scene_index"],
      [homePath,"scene_json"], ["./assets/quest/1.json","quest_json"],
      ["./assets/gacha/gacha_rare_0.json","gacha_json"]].map(([path, kind]) => ({
      path, kind, size_bytes:(path === indexPath ? indexBody : title).length, sha256:createHash("sha256").update(path === indexPath ? indexBody : title).digest("hex"),
    }))});
  let manifest = makeManifest(shell.slice(0, -1));
  const files = new Map();
  let afterCacheWrite;
  const cache = {put:async (url, response) => { files.set(String(url), response); afterCacheWrite?.(); },
    match:async url => files.get(String(url))?.clone()};
  const handlers = new Map();
  let state = {committed:{}};
  let abortFetch = true;
  let enteredFetch;
  const fetching = new Promise(resolve => { enteredFetch = resolve; });
  const startWorker = () => runInNewContext(source, {
    self:{location:new URL("sw.js", scope), registration:{scope},
      reorsgClientBuildState:async update => { state = update?.(state) ?? state; return state; },
      addEventListener:(type, handler) => handlers.set(type, handler)},
    URL, Response, TextDecoder, TextEncoder, Uint8Array, AbortController, crypto:webcrypto,
    caches:{open:async () => cache},
    fetch:async (_url, {signal}) => {
      if (!abortFetch) return new Response(manifest);
      enteredFetch();
      signal.throwIfAborted();
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {once:true}));
    },
  });
  startWorker();
  const message = async data => {
    let reply, completion;
    handlers.get("message")({source:{id:"bootstrap"},data,
      ports:[{postMessage:result => { reply = result; }}], waitUntil:task => { completion = task; }});
    await completion;
    return reply;
  };
  let cancelled, cancelledTask;
  const port = {postMessage:result => { cancelled = result; }};
  handlers.get("message")({source:{id:"bootstrap"}, data:{type:"bootstrap-prepare",protocol:1}, ports:[port],
    waitUntil:task => { cancelledTask = task; }});
  await fetching;
  port.onmessage({data:{type:"abort"}});
  await cancelledTask;
  assert.equal(cancelled.reason,"AbortError");
  assert.equal(files.size,0);
  abortFetch = false;
  afterCacheWrite = () => port.onmessage({data:{type:"abort"}});
  handlers.get("message")({source:{id:"bootstrap"}, data:{type:"bootstrap-prepare",protocol:1}, ports:[port],
    waitUntil:task => { cancelledTask = task; }});
  await cancelledTask;
  afterCacheWrite = undefined;
  assert.equal(cancelled.reason,"AbortError");
  assert.equal(state.initialStage.phase,"selecting");
  let prepared = await message({type:"bootstrap-prepare", protocol:1});
  assert.equal(prepared.ok,true);
  const candidate = {id,
    dictionary:{manifest_sha256:"b".repeat(64), dictionary_schema_version:2, generation_id:1},
    active_revision:1, gameAssetsHash:"c".repeat(64)};
  const adopt = () => message({type:"client-build-adopt-fixed", candidate:{...candidate,
    manifestHash:prepared.hash,cacheName:"reorsg-build-candidate-" + prepared.hash}, deadline:Date.now() + 10000});
  assert.equal((await adopt()).reason,"invalid_candidate_cache");
  await cache.put(new URL(titlePath, scope), new Response(title));
  for (const [path] of shell) await cache.put(new URL(path, scope), new Response(title));
  assert.equal((await adopt()).reason,"invalid_candidate_cache");
  assert.equal(state.active,undefined);
  const savedHash = prepared.hash;
  manifest = makeManifest(shell);
  startWorker();
  prepared = await message({type:"bootstrap-prepare", protocol:1});
  assert.equal(prepared.hash,savedHash);
  // Use an independent initial install to verify adoption of the complete fixture.
  state = {committed:{}};
  prepared = await message({type:"bootstrap-prepare", protocol:1});
  assert.equal(prepared.ok,true);
  await cache.put(new URL(homePath, scope), new Response("corrupt"));
  assert.equal((await adopt()).reason,"invalid_candidate_cache");
  files.delete(new URL(homePath, scope).href);
  assert.equal((await adopt()).ok,false);
  state.initialStage.dictionary = {hash:candidate.dictionary.manifest_sha256,
    generation_id:candidate.dictionary.generation_id};
  await cache.put(new URL(indexPath, scope), new Response(indexBody));
  const missingProgress = await adopt();
  assert.equal(missingProgress.reason,"invalid_candidate_cache");
  assert.equal(missingProgress.path,progressPath);
  assert.equal(missingProgress.logContext.diagnostic,"missing_or_invalid_cached_file");
  assert.equal(state.active,undefined);
  await cache.put(new URL(progressPath, scope), new Response(title));
  await cache.put(new URL(assetsProgressPath, scope), new Response(title));
  assert.equal((await adopt()).ok,true);
  assert.equal(state.active.id,id);
  assert.equal(state.initialStage,null);
});

test("a missing Gacha table in an active fixed Build does not fail static startup", async () => {
  const path = "assets/gacha/gacha_rare_0.json";
  const unavailable = new Map();
  const source = {
    files:[{path,kind:"gacha_json",size_bytes:12}],
    baseUrl:new URL("https://client.test/"),
    cache:{match:async () => undefined},
    reuseActive:true, fixedBuild:true, scenePaths:new Set(), unavailable, onProgress(){},
  };
  const collected = await collectDistributionFiles(source);
  assert.equal(collected.ok,true);
  assert.equal(collected.value.has(path),false);
  assert.equal(unavailable.get(path).kind,"missing");
  const strict = await collectDistributionFiles({...source, fixedBuild:false, unavailable:new Map()});
  assert.equal(strict.ok,false);
});

test("initial distribution requests the index and progress Scene before other Scenes", async () => {
  const paths = ["assets/scene/title.json", "assets/scene/user/home.json",
    "assets/scene/scene_downloading.json", "assets/scene/scene_index.json"];
  const requested = [];
  const source = {
    files:paths.map(path => ({path, kind:"scene_json", required_for:"optional", size_bytes:0})),
    baseUrl:new URL("https://client.test/"),
    cache:{match:async url => { requested.push(url.pathname.slice(1)); }},
    reuseActive:true, scenePaths:new Set(), unavailable:new Map(), onProgress(){},
  };
  assert.equal((await collectDistributionFiles({...source, initial:true})).ok,true);
  assert.deepEqual(requested, [paths[3], paths[2], paths[0], paths[1]]);
  requested.length = 0;
  assert.equal((await collectDistributionFiles(source)).ok,true);
  assert.deepEqual(requested, paths);
  requested.length = 0;
  assert.equal((await collectDistributionFiles({...source, selectedPaths:new Set([paths[0], paths[3]])})).ok,true);
  assert.deepEqual(requested, [paths[0], paths[3]]);
  const controller = new AbortController();
  const progress = [];
  const unavailable = new Map();
  await assert.rejects(collectDistributionFiles({...source, unavailable, signal:controller.signal,
    cache:{match:async () => { controller.abort(); }},
    onProgress:(_task, completed) => progress.push(completed),
  }), {name:"AbortError"});
  assert.deepEqual(progress,[0]);
  assert.equal(unavailable.size,0);
});

test("an unparseable initial progress index leaves the HTML progress available", async () => {
  const canvas = {hidden:true, getContext:() => assert.fail("Unverified progress must not render")};
  const failed = await displayInitialProgressScene(core, {
    canvas, indexBytes:new TextEncoder().encode("{"), version:"candidate", onError() {},
  });
  assert.equal(failed.ok,false);
  assert.equal(canvas.hidden,true);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await displayInitialProgressScene(core, {
    canvas, index:{scenes:[]}, version:"candidate", onError() {}, signal:controller.signal,
  });
  assert.equal(cancelled.ok,false);
  assert.equal(canvas.hidden,true);
  const diagnostics = [];
  const cleanupFailed = await displayInitialProgressScene(core, {
    canvas:{set hidden(_value) { throw new Error("preview cleanup failed"); }},
    indexBytes:new TextEncoder().encode("{"), version:"candidate",
    onError:(detail, code) => diagnostics.push([detail, code]),
  });
  assert.equal(cleanupFailed.exception.name, "SyntaxError");
  assert.deepEqual(diagnostics, [["preview cleanup failed", "INITIAL_PROGRESS_SCENE_CLOSE_FAILED"]]);
  const attributes = new Set();
  const loading = {hidden:true, setAttribute:name => attributes.add(name), removeAttribute:name => attributes.delete(name)};
  const failedLoading = await displayInitialProgressScene(core, {
    canvas:loading, sceneName:"loading_assets", indexBytes:new TextEncoder().encode("{"),
    version:"candidate", onError() {},
  });
  assert.equal(failedLoading.ok,false);
  assert.equal(loading.hidden,true);
  assert.equal(attributes.size,0);
});

test("material import progress displays separate read and placement counts", () => {
  const elements = new Map();
  const panel = {querySelector(id) {
    if (!elements.has(id)) elements.set(id, {removeAttribute(name) { delete this[name]; }});
    return elements.get(id);
  }};
  const progress = createImportProgress(panel, {}, new AbortController().signal);
  progress.setTotal(null);
  assert.equal(elements.get("#recovery-import-read").value, undefined);
  assert.equal(elements.get("#recovery-import-placed").value, undefined);
  progress.setTotal(3);
  progress.setCompleted(2, 1);
  assert.equal(elements.get("#recovery-import-read-count").textContent, "2 / 3（66%）");
  assert.equal(elements.get("#recovery-import-placed-count").textContent, "1 / 3（33%）");
});

test("material import results distinguish queued payloads from successful placements", () => {
  const source = {path:"fixture.png"};
  const staged = describeStagedImport(source, {state:"ready"});
  assert.match(importSummary([staged], 2, undefined, {previouslyProcessed:1, previouslyWaiting:1}),
    /^取り込み済み・配置待ち\n.*配置待ち 2件.*未処理 0件/);
  const placed = ["overwritten", "identical"].map(result => describeDirectImport(source, {result}));
  assert.match(importSummary(placed, 2), /^配置完了\n.*上書き 1件.*同一内容 1件/);
  assert.match(importSummary(placed, 2, undefined, {previousIssues:true}), /^確認が必要な項目があります/);
  assert.deepEqual(describeImportInterruption(new DOMException("Aborted", "AbortError"), true, 2, 2),
    {blockedRecovery:false, stopped:importPausedMessage});
  const blocked = describeImportInterruption({
    supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED", reason:"writer_stop_unconfirmed",
  }, true, 2, 2);
  assert.equal(blocked.blockedRecovery, true);
  assert.match(blocked.stopped, /終了を確認できません/);
});

test("material import result filtering resets pagination and handles empty categories", t => {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {addEventListener(event, handle) { this[event] = handle; }});
    return nodes.get(id);
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {configurable:true, value:{querySelector:node}});
  t.after(() => previous ? Object.defineProperty(globalThis, "document", previous) : delete globalThis.document);
  const screen = createAssetImportScreen({importMove:node("move")});
  screen.installActions({importCancel:node("cancel")});
  const entries = Array.from({length:26}, (_, i) =>
    ({kind:i === 0 ? "失敗" : "新規", path:`${i}.png`, description:"fixture"}));
  screen.showResults(entries, {});
  const text = node("#recovery-import-detail-list");
  node("#recovery-import-next").click();
  assert.equal(text.textContent, "25.png：fixture");
  const filter = node("#recovery-import-filter");
  filter.value = "失敗";
  filter.change();
  assert.equal(text.textContent, "0.png：fixture");
  assert.equal(node("#recovery-import-prev").disabled, true);
  assert.equal(node("#recovery-import-next").disabled, true);
  filter.value = "保留";
  filter.change();
  assert.equal(text.textContent, "該当する項目がありません。");
});

test("large material candidate scans yield to cancellation and keep exact counts", async () => {
  for (const total of [10_000, 40_000]) {
    const files = Array.from({length:total}, (_, index) => ({
      name:`${index}.${index % 2 ? "png" : "txt"}`, size:32,
      useFile() { assert.fail("Candidate enumeration must not read payloads"); },
    }));
    const controller = new AbortController();
    let cancelledCount = 0;
    setTimeout(() => controller.abort(), 0);
    await assert.rejects(selectImportCandidates(files, () => { cancelledCount++; }, controller.signal),
      {name:"AbortError"});
    assert.ok(cancelledCount > 0 && cancelledCount < total / 2);
    let excluded = 0;
    const selected = await selectImportCandidates(files, () => { excluded++; });
    assert.equal(selected.length, total / 2);
    assert.equal(excluded, total / 2);
  }
});

test("initial import checks dictionary destinations from metadata before opening candidate payloads", async () => {
  const candidates = ["unrelated", "duplicate name", "direct", "another", "shared"].map(name => ({
    name, useFile:() => assert.fail("Priority discovery must not read a payload"),
  }));
  const destinations = new Map([["duplicate name", ["first.png", "progress.png"]], ["direct", ["progress.png"]],
    ["shared", ["first.png"]]]);
  const phases = [];
  await runPlannedImportPhases(candidates, {needed:new Set(["progress.png"]),
    candidatePaths:source => destinations.get(source.name) ?? [],
    run(sources, priority) { phases.push([priority, sources.map(source => source.name)]); return true; },
    afterPriority() {},
  });
  assert.deepEqual(phases, [[true, ["duplicate name", "direct", "shared"]], [false, ["unrelated", "another"]]]);
  const controller = new AbortController();
  const checked = [];
  await assert.rejects(runPlannedImportPhases(candidates, {
    needed:new Set(["progress.png"]), signal:controller.signal,
    async candidatePaths(source) {
      checked.push(source.name);
      controller.abort();
      return [];
    },
    run() { assert.fail("Cancelled discovery must not place assets"); },
    afterPriority() { assert.fail("Cancelled discovery must not open a preview"); },
  }), {name:"AbortError"});
  assert.deepEqual(checked, ["unrelated"]);
});

test("initial import commits priority destinations before displaying progress and placing the remaining assets", async () => {
  const events = [];
  const make = name => ({name, useFile:work => work({name})});
  let attempts = 0;
  await runPlannedImportPhases([make("later.png"), make("progress.png"), make("atlas.png")], {
    needed:new Set(["progress.png"]), candidatePaths:source => [source.name],
    afterPriority() {
      if (attempts++ === 0) {
        events.push("discover atlas");
        return new Set(["atlas.png"]);
      }
      events.push("progress Scene");
    },
    run(sources) {
      const planned = sources.map(source => {
        events.push("plan " + source.name);
        return {source, result:{paths:[source.name], hash:"verified"}};
      });
      return savePlannedImports(planned, {
        skipped:new Set(), job:{controller:new AbortController()},
        importFile:async ({file}) => ({ok:true,value:{status:"dictionary_matched",file}}),
        onCandidateStart() {},
        onCandidateResult(source, result) {
          assert.equal(result.ok,true);
          events.push("place " + source.name);
          return true;
        },
      });
    },
  });
  assert.deepEqual(events, ["plan progress.png","place progress.png","discover atlas","plan atlas.png","place atlas.png",
    "progress Scene","plan later.png","place later.png"]);
});

test("Bootstrap restores a fixed Build shell from verified OPFS without network access", async () => {
  const worker = await readFile(new URL("../web/sw.js", import.meta.url), "utf8");
  const scope = "https://client.invalid/play/";
  const page = "<main>local client</main>";
  const script = "export {};";
  const sha = value => createHash("sha256").update(value).digest("hex");
  const shell = [["index.html", "html", page], ["app.js", "javascript", script],
    ["data/bootstrap-quest-recovery.js", "javascript", script],
    ["build-state.js", "javascript", script], ["pkg/reorsg_client.js", "javascript", script],
    ["pkg/reorsg_client_bg.wasm", "wasm", "test wasm"],
    ["assets/scene/title.json", "scene_json", "{}"],
    ["assets/scene/loading_assets.json", "scene_json", "{}"],
    ["assets/scene/scene_downloading.json", "scene_json", "{}"],
    ["assets/scene/scene_index.json", "scene_index", JSON.stringify({scenes:["loading_assets", "scene_downloading", "title"].map(scene_name => ({scene_name, scene_id:createHash("sha256").update(scene_name).digest().readUIntBE(0, 6), path:"./assets/scene/" + scene_name + ".json"}))})],
    ["assets/fallback_assets/character.png", "fallback_asset",
      await readFile(new URL("./test_assets/client/assets/fallback_assets/character.png", import.meta.url))]];
  const files = shell.map(([path, kind, body]) =>
    ({path:"./" + path, kind, size_bytes:Buffer.byteLength(body), sha256:sha(body)}));
  const manifest = JSON.stringify({schema_version:3, client_build_id:7, files});
  const active = {id:7, manifestHash:sha(manifest), cacheName:"reorsg-build-candidate-" + sha(manifest)};
  const stored = new Map([["static_manifest.json", manifest], ...shell.map(([path, , body]) => [path, body])]);
  const cacheFiles = new Map();
  const handlers = new Map();
  function directory(parts = []) {
    return {
      async getDirectoryHandle(part) { return directory([...parts, part]); },
      async getFileHandle(name) {
        const assets = parts[0] === "assets";
        assert.deepEqual(parts.slice(0, 3), assets ? ["assets", ".versions", "7"] : ["game", "versions", "7"]);
        const path = [...(assets ? ["assets"] : []), ...parts.slice(3), name].join("/");
        return {getFile:async () => new Blob([stored.get(path)])};
      },
    };
  }
  runInNewContext(worker, {
    self:{location:new URL("sw.js", scope), registration:{scope}, reorsgClientBuildState:async () => ({active}),
      navigator:{storage:{getDirectory:async () => directory()}},
      addEventListener:(name, handler) => handlers.set(name, handler)},
    indexedDB:{}, URL, Request, Response, TextDecoder, TextEncoder, Uint8Array, crypto:webcrypto,
    caches:{open:async () => ({
      match:async url => cacheFiles.get(String(url))?.clone(),
      put:async (url, response) => cacheFiles.set(String(url), response),
    })},
    fetch:async () => assert.fail("verified local copies must not require network access"),
  });
  const boot = () => new Promise(resolve => handlers.get("message")({
    data:{type:"bootstrap-state", protocol:1}, ports:[{postMessage:resolve}], waitUntil(){},
  }));
  const request = file => new Promise(resolve => handlers.get("fetch")({
    request:new Request(new URL("builds/7/" + file, scope)), respondWith:resolve,
  }));
  assert.equal((await boot()).fixedBuildId, 7);
  assert.equal(await (await request("index.html")).text(), page);
  cacheFiles.set(scope + "app.js", new Response("corrupt"));
  const restored = await request("app.js");
  assert.equal(restored.headers.get("content-type"), "text/javascript");
  assert.equal(await restored.text(), script);
  cacheFiles.delete(scope + "app.js");
  stored.set("app.js", "corrupt");
  assert.equal((await request("app.js")).type, "error");
  const unavailable = await boot();
  assert.equal(unavailable.ready, false);
  assert.equal(unavailable.hasActive, true);
  assert.equal(unavailable.fixedBuildId, null);
  stored.set("app.js", script);
  const incomplete = JSON.stringify({schema_version:3, client_build_id:7,
    files:files.filter(entry => entry.kind !== "wasm")});
  stored.set("static_manifest.json", incomplete);
  active.manifestHash = sha(incomplete);
  assert.equal((await boot()).ready,false);
});

test("Bootstrap checks a pinned replacement only when the active Build is no longer distributed", async () => {
  const worker = await readFile(new URL("../web/sw.js", import.meta.url), "utf8");
  const scope = "https://client.invalid/play/";
  const oldVersion = "bootstrap-old";
  const oldId = createHash("sha256").update(oldVersion).digest().readUIntBE(0, 6);
  const old = JSON.stringify({schema_version:3,client_version:oldVersion,client_build_id:oldId,files:[]});
  const latestVersion = "bootstrap-latest";
  const latestId = createHash("sha256").update(latestVersion).digest().readUIntBE(0, 6);
  const latest = JSON.stringify({schema_version:3,client_version:latestVersion,client_build_id:latestId,files:[]});
  let published = latest;
  const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
  const active = {id:oldId,manifestHash:sha256(old)};
  const requests = [];
  const cached = [];
  const cachedResponses = new Map();
  let state = {active};
  let oldStatus = 410;
  let oldBody = old;
  let latestFixed = latest;
  let latestFixedStatus = 200;
  const handlers = new Map();
  runInNewContext(worker,{
    self:{location:new URL("sw.js",scope),registration:{scope},
      reorsgClientBuildState:async () => state,
      addEventListener:(type,handler) => handlers.set(type,handler)},
    URL,Response,TextDecoder,TextEncoder,Uint8Array,AbortController,crypto:webcrypto,
    caches:{open:async name => ({
      match:async url => cachedResponses.get(name)?.get(url)?.clone(),
      async put(url,response) {
        if (!cachedResponses.has(name)) cachedResponses.set(name, new Map());
        cachedResponses.get(name).set(url, response.clone());
        cached.push([name,url,await response.text()]);
      },
    })},
    fetch:async url => {
      const path = String(url).slice(scope.length);
      requests.push(path);
      if (path === `builds/${oldId}/static_manifest.json`) return new Response(oldBody,{status:oldStatus});
      if (path === "static_manifest.json") return new Response(published);
      if (path === `builds/${latestId}/static_manifest.json`) return new Response(latestFixed,{status:latestFixedStatus});
      assert.fail(path);
    },
  });
  const prepare = async (type = "bootstrap-repair-prepare") => {
    let reply, completion;
    handlers.get("message")({
      source:{id:"bootstrap"},data:{type,protocol:1},
      ports:[{postMessage:result => { reply = result; }}],
      waitUntil:task => { completion = task; },
    });
    await completion;
    return {...reply};
  };
  assert.deepEqual(await prepare(),{ok:true,id:latestId,hash:sha256(latest),replacing:true,
    previousId:oldId,previousHash:sha256(old)});
  assert.deepEqual(requests.splice(0),[`builds/${oldId}/static_manifest.json`,"static_manifest.json",`builds/${latestId}/static_manifest.json`]);
  assert.equal(cached[0][2],latest);
  assert.deepEqual(state,{active});
  latestFixed = latest + "\n";
  const inconsistent = await prepare();
  assert.equal(inconsistent.reason,"fixed_build_manifest_conflict");
  assert.equal(inconsistent.path,`builds/${latestId}/static_manifest.json`);
  assert.equal(inconsistent.logContext.expected_sha256,sha256(latest));
  assert.equal(inconsistent.logContext.actual_sha256,sha256(latestFixed));
  latestFixedStatus = 503;
  const fixedRequest = await prepare();
  assert.equal(fixedRequest.reason,"fixed_build_manifest_request_failed");
  assert.equal(fixedRequest.path,`builds/${latestId}/static_manifest.json`);
  assert.equal(fixedRequest.httpStatus,503);
  latestFixedStatus = 200;
  latestFixed = new Uint8Array(8_000_001);
  const oversized = await prepare();
  assert.equal(oversized.reason,"json_size_limit_exceeded");
  assert.equal(oversized.path,`builds/${latestId}/static_manifest.json`);
  assert.equal(oversized.logContext.expected_size,8_000_000);
  assert.equal(oversized.logContext.actual_size,8_000_001);
  published = "{";
  requests.length = 0;
  const malformed = await prepare("bootstrap-replacement-prepare");
  assert.equal(malformed.reason,"invalid_json");
  assert.equal(malformed.path,"static_manifest.json");
  assert.equal(malformed.logContext.actual_size,1);
  published = JSON.stringify({schema_version:2,client_build_id:8,files:[]});
  assert.equal((await prepare("bootstrap-replacement-prepare")).reason,"invalid_static_manifest_identity");
  published = JSON.stringify({schema_version:3,client_build_id:2 ** 48,files:[]});
  assert.equal((await prepare("bootstrap-replacement-prepare")).reason,"invalid_static_manifest_identity");
  published = JSON.stringify({...JSON.parse(latest),client_build_id:oldId});
  const wrongVersion = await prepare("bootstrap-replacement-prepare");
  assert.equal(wrongVersion.reason,"client_build_id_mismatch");
  assert.equal(wrongVersion.logContext.expected_build_id,latestId);
  assert.equal(wrongVersion.logContext.actual_build_id,oldId);
  assert.deepEqual(requests,Array(4).fill("static_manifest.json"));
  published = latest;
  requests.length = 0;
  oldStatus = 200;
  oldBody = old + " ";
  const conflicted = await prepare();
  assert.equal(conflicted.reason,"fixed_build_manifest_conflict");
  assert.equal(conflicted.path,`builds/${oldId}/static_manifest.json`);
  assert.equal(conflicted.logContext.expected_sha256,sha256(old));
  assert.equal(conflicted.logContext.actual_sha256,sha256(oldBody));
  assert.deepEqual(requests.splice(0),[`builds/${oldId}/static_manifest.json`]);
  oldStatus = 503;
  const unavailable = await prepare();
  assert.equal(unavailable.reason,"fixed_build_manifest_request_failed");
  assert.equal(unavailable.httpStatus,503);
  assert.deepEqual(requests.splice(0),[`builds/${oldId}/static_manifest.json`]);
  oldStatus = 200;
  oldBody = old;
  assert.deepEqual(await prepare(),{ok:true,id:oldId,hash:sha256(old)});
  requests.length = 0;
  latestFixed = latest;
  assert.equal((await prepare("bootstrap-replacement-prepare")).replacing,true);
  assert.deepEqual(requests,["static_manifest.json",`builds/${latestId}/static_manifest.json`]);
  published = old;
  assert.equal((await prepare("bootstrap-replacement-prepare")).reason,"fixed_build_unavailable");
  published = oldBody = old + " ";
  assert.equal((await prepare("bootstrap-replacement-prepare")).reason,"fixed_build_manifest_conflict");
  assert.deepEqual(state,{active});
  state = {active,pending:{id:"trial"}};
  assert.equal((await prepare()).reason,"initial_install_unavailable");
});

test("Service Worker refuses a missing Active file without disabling explicit recovery", async () => {
  const worker = await readFile(new URL("../web/sw.js", import.meta.url), "utf8");
  const location = new URL("https://client.invalid/sw.js");
  const handlers = new Map();
  const html = "<main>Recovery fixture</main>";
  const wasm = "boot module";
  const rawManifest = JSON.stringify({schema_version:2, client_build_id:7, files:[
    ["./index.html",html],["./pkg/game.wasm",wasm],
  ].map(([path,body]) => ({path, required_for:"client", size_bytes:Buffer.byteLength(body),
    sha256:createHash("sha256").update(body).digest("hex")}))});
  const digest = createHash("sha256").update(rawManifest).digest("hex");
  const activeName = "reorsg-static-" + digest;
  let activePointer = activeName;
  let cachedManifest = rawManifest;
  let cachedWasm;
  let replaceJournalDuringVerification = false;
  let beforeCommitLock = () => {};
  let activeWriteFails = false;
  let commitLocked = false;
  let windows = [{id:"current"}];
  const journal = {
    stage: "verified", operation_id: 2,
    target_identity: {unit: "client", version: digest},
    base_active_revision: null,
    manifest_path: "static_manifest.json",
    manifest_sha256: digest,
  };
  const network = [];
  runInNewContext(worker, {
    self: {location, clients:{matchAll:async () => windows},
      addEventListener: (type, handler) => handlers.set(type, handler)},
    URL, Response, TextDecoder, Uint8Array, crypto:webcrypto,
    navigator:{locks:{async request(name, options, callback) {
      assert.equal(name, "reorsg-static-activation");
      assert.equal(options.mode, "exclusive");
      beforeCommitLock();
      commitLocked = true;
      try { return await callback(); } finally { commitLocked = false; }
    }}},
    caches: {has:async name => name === activeName || name === "reorsg-active", open: async name => ({
      match: async url => {
        const path = String(url);
        if (name === "reorsg-active" && path.endsWith("/active") && activePointer)
          return new Response(activePointer);
        if (name === "reorsg-active" && path.endsWith("/static-update-journal"))
          return Response.json(journal);
        if (name === activeName && path.endsWith("/static_manifest.json"))
          return new Response(cachedManifest);
        if (name === activeName && url.endsWith("/index.html"))
          return new Response(html);
        if (name === activeName && cachedWasm !== undefined && url.endsWith("/pkg/game.wasm")) {
          if (replaceJournalDuringVerification) journal.operation_id++;
          return new Response(cachedWasm);
        }
      },
      put: async (url, response) => {
        assert.equal(String(url), "https://client.invalid/active");
        assert.equal(commitLocked, true);
        if (activeWriteFails) throw new Error("synthetic Cache Storage write failure");
        activePointer = await response.text();
      },
    })},
    fetch: async (request, options) => {
      if (request.headers.get("X-ReORSG-Redownload") === "1") {
        assert.equal(options.cache, "no-store");
        assert.equal(options.mode, "same-origin");
        assert.equal(options.redirect, "error");
      }
      network.push(request.url);
      return new Response("network");
    },
  });
  const request = (path, options) => {
    let response;
    handlers.get("fetch")({
      request: new Request(new URL(path, location), options),
      respondWith: value => { response = value; },
    });
    return response;
  };
  assert.equal((await request("/pkg/game.wasm?v=1")).type, "error");
  assert.deepEqual(network, []);
  assert.equal(await (await request("/__local_assets/demo.png")).text(), "network");
  const recovery = await request("/pkg/game.wasm", {headers: {"X-ReORSG-Redownload": "1"}});
  assert.equal(await recovery.text(), "network");
  assert.equal(network.length, 2);
  cachedManifest = rawManifest + " ";
  assert.equal(await (await request("/")).text(), "<main>Recovery fixture</main>");
  assert.equal((await request("/static_manifest.json")).type, "error");
  assert.equal((await request("/pkg/game.wasm")).type, "error");
  assert.equal(network.length, 2);
  activePointer = null;
  assert.equal(await (await request("/pkg/game.wasm")).text(), "network");
  assert.equal(network.length, 3);
  cachedManifest = rawManifest;
  const activate = async (operationId, options = {}) => {
    let reply;
    let pending;
    handlers.get("message")({
      data: {type: "activate", version: digest, operationId, deadline:Date.now() + 10000, ...options},
      source:{id:"current"},
      ports: [{postMessage: result => { reply = result.ok; }}],
      waitUntil: task => { pending = task; },
    });
    await pending;
    return reply;
  };
  assert.equal(await activate(1), false);
  assert.equal(activePointer, null);
  journal.base_active_revision = "reorsg-static-" + "b".repeat(64);
  assert.equal(await activate(2), false);
  assert.equal(activePointer, null);
  journal.base_active_revision = null;
  journal.manifest_sha256 = "0".repeat(64);
  assert.equal(await activate(2), false);
  assert.equal(activePointer, null);
  journal.manifest_sha256 = digest;
  assert.equal(await activate(2), false);
  assert.equal(activePointer, null);
  cachedWasm = "BOOT MODULE";
  assert.equal(await activate(2), false);
  assert.equal(activePointer, null);
  cachedWasm = wasm;
  assert.equal(await activate(2,{deadline:undefined}), false);
  assert.equal(await activate(2,{deadline:Date.now() - 1}), false);
  assert.equal(activePointer, null);
  activeWriteFails = true;
  assert.equal(await activate(2,{deadline:Date.now() + 10000}), false);
  assert.equal(activePointer, null);
  activeWriteFails = false;
  beforeCommitLock = () => { journal.stage = "staging"; };
  assert.equal(await activate(2), false);
  assert.equal(activePointer, null);
  journal.stage = "verified";
  beforeCommitLock = () => {};
  replaceJournalDuringVerification = true;
  assert.equal(await activate(2), false);
  assert.equal(activePointer, null);
  replaceJournalDuringVerification = false;
  journal.operation_id = 2;
  journal.replacement = {created:[],replaced:[]};
  assert.equal(await activate(2), false);
  const replacement = {replacement:true,deadline:Date.now() + 10000};
  windows = [{id:"current"},{id:"other"}];
  assert.equal(await activate(2,replacement), false);
  assert.equal(activePointer, null);
  windows = [{id:"current"}];
  beforeCommitLock = () => { journal.stage = "staging"; };
  assert.equal(await activate(2,replacement), false);
  assert.equal(activePointer, null);
  beforeCommitLock = () => {};
  journal.stage = "verified";
  assert.equal(await activate(2,replacement), true);
  assert.equal(activePointer, activeName);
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

test("Scene dictionaries use the published lowercase directory and allow empty output", async () => {
  const assets = new SceneAssets({localAssetSource:true});
  const reads = [];
  assets.readFile = async parts => { reads.push(parts); return new Blob([emptyDictionaryText]); };
  assert.equal((await assets.paths("ExportJson")).size, 0);
  assert.deepEqual(reads, [["assets", "dict", "exportjson", "assets_dict.json"]]);
  await assets.prepareDictionaries();
  assert.deepEqual(reads.map(parts => parts[2]), ["exportjson", "png", "jpg", "hca", "usm", "plist", "exportjson"]);
  assets.readFile = async parts => new Blob([parts[2] === "exportjson" ? "invalid" :
    parts[2] === "png" ? dictionaryText("images", "sample.png") : emptyDictionaryText]);
  await assert.rejects(assets.prepareDictionaries(), /素材辞書の内容が不正/);
  assert.equal((await assets.paths("png")).size, 0);
  assets.readFile = async parts => {
    if (parts[1] === "dict") {
      return new Blob([parts[2] === "png" ? dictionaryText("Images", "Sample  Image.PNG") : emptyDictionaryText]);
    }
    assert.deepEqual(parts, ["assets", "Images", "Sample  Image.PNG"]);
    return new Blob(["fixture"]);
  };
  await assets.prepareDictionaries();
  const readsForScene = assets.trackAssetReads();
  const trackedPath = "./assets/Images/Sample  Image.PNG";
  const reference = {name:"sample  image.png",sha256:"a".repeat(64)};
  const scene = {version:2,scene:"title",assets:{bgm:{},se:{},animation:{},background:{main:{file:reference}},
    ui:{image:{},button:{},"toggle button":{},window:{}}},asset_order:[],critical:[],prefetch:[]};
  const projected = await projectScene(core, JSON.stringify(scene), "title", value => assets.resolveSceneReference(value));
  assert.equal(projected.ok,true,projected.error);
  assert.equal(projected.value.assets.background.main.file,trackedPath);
  assert.deepEqual(scene.assets.background.main.file,reference);
  assert.equal(await (await assets.file("./assets/Images/sample  image.png", {signal:readsForScene.signal})).text(), "fixture");
  assert.deepEqual([...readsForScene.completed], [trackedPath]);
  readsForScene.finish();
  await assert.rejects(assets.file("./assets/images/sample  image.png"), /not allowed by dictionary/);
  await assert.rejects(assets.file("./assets/Images/sample image.png"), /not allowed by dictionary/);
  assert.deepEqual(core.scene_asset_reference("./assets/Images/Sample  Image.PNG"),
    ["Images/Sample  Image.PNG", "Images/sample  image.png", "png"]);
  await assert.rejects(assets.file("./assets/Images/.scene_generated/sample.png"), /Unsafe Scene asset path/);
  await assert.rejects(assets.file("./assets/.versions/client/sample.png"), /Unsafe Scene asset path/);
  const failedRead = assets.trackAssetReads();
  assets.readFile = async () => { throw new Error("synthetic storage failure"); };
  await assert.rejects(assets.file(trackedPath, {signal:failedRead.signal}), /synthetic storage failure/);
  assert.deepEqual([...failedRead.paths], [trackedPath]);
  assert.equal(failedRead.completed.size, 0);
  failedRead.finish();
  assets.readFile = async parts => {
    if (parts[1] === "dict") return new Blob([parts[2] === "png" ? JSON.stringify({
      directories:["./assets/first","./assets/second","./assets/third"],
      files:{"sample  image.png":[0,1,2]},hash_groups:{"sample  image.png":{[reference.sha256]:[0,1],["b".repeat(64)]:[2]}},
    }) : emptyDictionaryText]);
    if (parts[1] === "first") throw new DOMException("Missing", "NotFoundError");
    assert.equal(parts[1],"second");
    return new Blob(["fixture"]);
  };
  await assets.prepareDictionaries();
  assert.equal(await assets.resolveSceneReference(reference),"./assets/second/sample  image.png");
  await assert.rejects(assets.resolveSceneReference({...reference,sha256:"c".repeat(64)}), /dictionary_scene_hash_unavailable/);
  assets.invalidateDictionaries();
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
  const queued = schedule("images/required.png", () => assert.fail("Disposed read started"));
  schedule.dispose();
  await assert.rejects(queued, {name:"AbortError"});
  await assert.rejects(schedule("images/required.png", () => assert.fail("Disposed read started")), {name:"AbortError"});
});

test("Voice lookup uses the same validated dictionary as permitted asset paths", async () => {
  const assets = new SceneAssets({localAssetSource:true});
  let reads = 0;
  const name = "vo_char_1001_013_hca.hca";
  assets.readFile = async () => {
    reads++;
    return new Blob([dictionaryText("voice", name)]);
  };
  assets.audio = async ({file}) => file;
  await assets.paths("hca");
  assert.equal(await assets.voice(name), "./assets/voice/" + name);
  await assert.rejects(assets.voice("voice/vo_char_1001_021_hca.hca"), {supportCode:"VOICE_REFERENCE_MISSING"});
  assert.equal(reads, 1);
});

test("a pending dictionary read cannot restore data after invalidation", async () => {
  const assets = new SceneAssets({localAssetSource:true});
  let finish;
  assets.readFile = () => new Promise(resolve => { finish = resolve; });
  const pending = assets.paths("png");
  assets.invalidateDictionaries();
  finish(new Blob([emptyDictionaryText]));
  await assert.rejects(pending);
  assets.readFile = async () => new Blob([dictionaryText("images", "sample.png")]);
  assert.deepEqual([...await assets.paths("png")], ["images/sample.png"]);
});

test("local test assets resolve through the submodule endpoint and retain dictionary restrictions",async()=>{
  const previous=globalThis.fetch, requests=[];
  globalThis.fetch=async path=>{
    requests.push(path);
    if(path==="./__local_assets/dict/png/assets_dict.json")return new Response(dictionaryText("images", "sample.png"));
    if(path==="./__local_assets/images/sample.png")return new Response("synthetic");
    return new Response(null,{status:404});
  };
  try {
    const assets=new SceneAssets({localAssetSource:true});
    assert.equal(await(await assets.file("./assets/images/sample.png")).text(),"synthetic");
    await assert.rejects(assets.file("./assets/images/other.png"),/not allowed by dictionary/);
    await assert.rejects(assets.paths("hca"),/Client\/assets\/dict\/hca/);
    assert.deepEqual(requests,["./__local_assets/dict/png/assets_dict.json","./__local_assets/images/sample.png","./__local_assets/dict/hca/assets_dict.json"]);
  } finally { globalThis.fetch=previous; }
});

test("published dictionaries verify all ten files before exposing the runtime snapshot", async t => {
  const assets = new SceneAssets();
  const emptyDictionary = JSON.stringify({directories:[],files:{},hash_groups:{}});
  const documents = new Map(["css","exportjson","hca","html","jpg","js","json","plist","png","usm"]
    .map(extension => [extension, emptyDictionary]));
  documents.set("json", JSON.stringify({directories:["./assets/custom"],files:{"options.json":[0]},hash_groups:{}}));
  const sha256 = text => createHash("sha256").update(text).digest("hex");
  const metadata = text => ({sha256:sha256(text),size_bytes:Buffer.byteLength(text)});
  const manifest = JSON.stringify({
    schema_version:1,dictionary_version:7,dictionary_schema_version:2,source_commit_sha:"a".repeat(40),
    files:[...documents].map(([extension,text]) => ({path:extension+"/assets_dict.json",...metadata(text)})),
  });
  const record = {
    generation_id:12,active_revision:3,commit_sha:"a".repeat(40),release_tag:null,
    validation_level:"digest_verified",dictionary_version:7,dictionary_schema_version:2,
    manifest_sha256:sha256(manifest),
    files:Object.fromEntries([...documents].filter(([extension]) => !["css","html","js","json"].includes(extension))
      .map(([extension,text]) => [extension,metadata(text)])),
  };
  let manifestText = manifest;
  assets.readFile = async parts => {
    if (parts.at(-1) === "active.json") return new Blob([JSON.stringify(record)]);
    assert.deepEqual(parts.slice(0,4),["assets","dict","generations","12"]);
    if (parts.at(-1) === "asset_dictionary_manifest.json") return new Blob([manifestText]);
    const text = documents.get(parts[4]);
    if (text === undefined) throw Object.assign(new Error("missing"),{name:"NotFoundError"});
    return new Blob([text]);
  };
  documents.delete("css");
  await assert.rejects(assets.prepareDictionaries(),{supportCode:"ASSET_DICTIONARY_MISSING",
    assetPath:"assets/dict/generations/12/css/assets_dict.json"});
  assert.equal(assets.dictionaryGenerationId,null);
  documents.set("css",emptyDictionary.replace("files", "Files"));
  await assert.rejects(assets.prepareDictionaries(),/css\/assets_dict\.json.*SHA-256/);
  documents.set("css",emptyDictionary);
  manifestText += "\n";
  await assert.rejects(assets.prepareDictionaries(),/asset_dictionary_manifest\.json.*SHA-256/);
  manifestText = manifest;
  record.files.png = metadata("[]");
  await assert.rejects(assets.prepareDictionaries(),/dictionary_generation_file_mismatch/);
  record.files.png = metadata(emptyDictionary);
  await assets.prepareDictionaries();
  assert.equal(assets.dictionaryGenerationId,12);
  assert.deepEqual([...assets.dictionaries.keys()].sort(),["exportjson","hca","jpg","plist","png","usm"]);
  assert.deepEqual([...assets.publishedDictionaryPaths()].map(([, path]) => path), ["custom/options.json"]);
  t.mock.method(SceneAssets.prototype, "forDictionaryGeneration", async () => assets);
  const version = "collision-fixture";
  const id = createHash("sha256").update(version).digest().readUIntBE(0, 6);
  const files = [
    ["LICENSE","license"], ["assets/custom/options.json","repository_data"],
    ["assets/fallback_assets/character.png","fallback_asset"],
    ["assets/scene/loading_assets.json","scene_json"], ["assets/scene/scene_downloading.json","scene_json"], ["assets/scene/scene_index.json","scene_index"],
    ["assets/scene/title.json","scene_json"], ["bootstrap/bootstrap.js","javascript"],
    ["bootstrap/index.html","html"], ["build-state.js","javascript"], ["data/bootstrap-install.js","javascript"],
    ["data/bootstrap-quest-recovery.js","javascript"], ["index.html","html"],
    ["manifest.webmanifest","web_app_manifest"], ["pkg/reorsg_client.js","javascript"],
    ["pkg/reorsg_client_bg.wasm","wasm"], ["sw.js","service_worker"],
  ].map(([path, kind]) => ({path:"./" + path, kind, ...metadata("{}")}));
  const buildManifest = () => JSON.stringify({schema_version:3,client_version:version,client_build_id:id,
    game_assets_commit_sha:"a".repeat(40),supported_dictionary_schema_versions:[2],files});
  const sceneIndex = JSON.stringify({scenes:["loading_assets", "scene_downloading", "title"].map(scene_name => ({scene_name, scene_id:createHash("sha256").update(scene_name).digest().readUIntBE(0, 6), path:"./assets/scene/" + scene_name + ".json"}))});
  Object.assign(files.find(entry => entry.path === "./assets/scene/scene_index.json"), metadata(sceneIndex));
  let titleScene;
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  t.after(() => originalCaches ? Object.defineProperty(globalThis,"caches",originalCaches) : delete globalThis.caches);
  Object.defineProperty(globalThis,"caches",{configurable:true,value:{
    open:async () => ({match:async url => new Response(
      url.pathname === "/assets/scene/title.json" ? titleScene : url.pathname === "/assets/scene/scene_index.json" ? sceneIndex : buildManifest())}),
  }});
  const collision = await verifyBuildDictionaryCompatibility({
    id, manifestHash:sha256(buildManifest()), generation:{supported_dictionary_schema_versions:[2]},
  }, "https://client.test/", record);
  assert.equal(collision.kind, "deferred");
  assert.equal(collision.path, "./assets/custom/options.json");
  assert.equal(collision.diagnostic, "dictionary_managed_path_conflict");

  const invalidPath = "./assets/.scene_generated/title.png";
  titleScene = wireSceneText({
    version:2,scene:"title",asset_order:["ui.image.panel"],critical:[],prefetch:[],
    assets:{bgm:{},se:{},background:{},animation:{},ui:{
      image:{panel:{file:invalidPath,px:0,py:0,sx:1,sy:1,rotate:0}},
      button:{},window:{},"toggle button":{},
    }},
  });
  Object.assign(files.find(entry => entry.path === "./assets/scene/title.json"), metadata(titleScene));
  const invalid = await verifyBuildDictionaryCompatibility({
    id, manifestHash:sha256(buildManifest()), generation:{supported_dictionary_schema_versions:[2]},
  }, "https://client.test/", record, {unavailableScenes:new Set(["assets/scene/scene_downloading.json", "assets/scene/loading_assets.json"])});
  assert.equal(invalid.kind, "deferred");
  assert.equal(invalid.path, "title.png");
  assert.equal(invalid.diagnostic, "dictionary_scene_path_unavailable");
  const input = {dictionary:record, dictionaryManifest:manifest,
    dictionaryFiles:new Map([...documents].map(([extension,text]) => [extension+"/assets_dict.json",new Blob([text])])),
    scenes:[["title","assets/scene/title.json",new Blob([titleScene])]], managedPaths:[], checkCritical:false};
  assert.equal((await validateCandidateDictionary(core, input)).error, "dictionary_scene_path_unavailable");
  assert.equal((await validateCandidateDictionary(core, {...input, managedPaths:["custom/options.json"]})).error,
    "dictionary_managed_path_conflict");
  assert.equal((await validateCandidateDictionary(core, {...input, scenes:[]})).ok, true);
});

test("initial dictionary resume fetches only the recorded immutable manifest and checks its digest", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const sha256 = text => createHash("sha256").update(text).digest("hex");
  const manifest = JSON.stringify({
    schema_version:1,dictionary_version:7,dictionary_schema_version:2,source_commit_sha:"a".repeat(40),
    files:["css","exportjson","hca","html","jpg","js","json","plist","png","usm"]
      .map(extension => ({path:extension+"/assets_dict.json",size_bytes:Buffer.byteLength(emptyDictionaryText),sha256:sha256(emptyDictionaryText)})),
  });
  const requested = [];
  globalThis.fetch = async url => { requested.push(String(url)); return new Response(manifest); };
  const invalidReference = await checkDictionaryRelease(undefined, {
    version:7, hash:sha256(manifest), generation_id:null,
  });
  assert.equal(invalidReference.diagnostic, "invalid_initial_dictionary_reference");
  assert.deepEqual(requested, []);
  const found = await checkDictionaryRelease(undefined, {version:7,hash:sha256(manifest)});
  assert.equal(found.ok,true);
  assert.equal(found.value.manifest.dictionary_version,7);
  const changed = await checkDictionaryRelease(undefined, {version:7,hash:"b".repeat(64)});
  assert.equal(changed.diagnostic,"dictionary_manifest_conflict");
  assert.equal(changed.path,"dictionaries/7/asset_dictionary_manifest.json");
  assert.deepEqual(changed.logContext,{stage:"verify_dictionary_manifest_hash",expected_sha256:"b".repeat(64),
    actual_sha256:sha256(manifest),expected_dictionary_version:7});
  assert.equal(requested.length,2);
  assert.ok(requested.every(path => path.endsWith("dictionaries/7/asset_dictionary_manifest.json")));
  for (const [bytes, diagnostic] of [[new Uint8Array([0xff]),"invalid_utf8"], ["{}","invalid_dictionary_manifest"]]) {
    globalThis.fetch = async () => new Response(bytes);
    const invalid = await checkDictionaryRelease(undefined,{version:7,hash:sha256(bytes)});
    assert.equal(invalid.kind,"invalid_published_data");
    assert.equal(invalid.diagnostic,diagnostic);
    assert.equal(invalid.path,"dictionaries/7/asset_dictionary_manifest.json");
    if (diagnostic === "invalid_dictionary_manifest")
      assert.equal(invalid.logContext.candidate_diagnostic, "invalid_json");
  }
});

test("initial dictionary acquisition revalidates staged files and downloads only missing or corrupt files", async t => {
  const originalFetch = globalThis.fetch;
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, "caches");
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalCaches) Object.defineProperty(globalThis, "caches", originalCaches);
    else delete globalThis.caches;
  });
  const files = new Map();
  const requests = [];
  const scope = "https://client.test/play/";
  const prefix = "dictionaries/7/";
  const cache = {
    match:async url => files.get(String(url))?.clone(),
    put:async (url, response) => files.set(String(url), response),
  };
  Object.defineProperty(globalThis, "caches", {configurable:true, value:{open:async () => cache}});
  globalThis.fetch = async url => {
    requests.push(String(url));
    return String(url).endsWith("/hca/assets_dict.json")
      ? new Response(null, {status:503}) : new Response(emptyDictionaryText);
  };
  const hash = createHash("sha256").update(emptyDictionaryText).digest("hex");
  const release = {hash, prefix, bytes:new TextEncoder().encode("{}"), manifest:{dictionary_schema_version:2,
    files:["css","exportjson","hca"].map(extension => ({
      path:extension + "/assets_dict.json", size_bytes:Buffer.byteLength(emptyDictionaryText), sha256:hash,
    })),
  }};
  const oversized = structuredClone(release);
  oversized.manifest.files.at(-1).size_bytes = Number.MAX_SAFE_INTEGER;
  const rejected = await stageDictionaryRelease(oversized, {initialScope:scope});
  assert.equal(rejected.kind,"invalid_published_data");
  assert.equal(rejected.diagnostic,"dictionary_size_limit_exceeded");
  assert.equal(rejected.path,prefix + "hca/assets_dict.json");
  assert.deepEqual(requests, []);
  assert.equal((await stageDictionaryRelease(release, {initialScope:scope})).ok,false);
  assert.equal(requests.filter(path => path.endsWith("/css/assets_dict.json")).length,1);
  files.set(scope + prefix + "exportjson/assets_dict.json", new Response("[]"));
  requests.length = 0;
  assert.equal((await stageDictionaryRelease(release, {initialScope:scope})).ok,false);
  assert.equal(requests.some(path => path.endsWith("/css/assets_dict.json")),false);
  assert.equal(requests.filter(path => path.endsWith("/exportjson/assets_dict.json")).length,1);
  assert.equal(await files.get(scope + prefix + "exportjson/assets_dict.json").text(),emptyDictionaryText);
});


test("fixed dictionary repair follows the IndexedDB Active generation and rejects a stale view", async t => {
  const originalFetch = globalThis.fetch;
  const originalBuildState = globalThis.reorsgClientBuildState;
  const originalSelection = selectedClientBuild();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {configurable:true, value:{storage:{
    async getDirectory() { throw Object.assign(new Error("missing"), {name:"NotFoundError"}); },
  }}});
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.reorsgClientBuildState = originalBuildState;
    selectClientBuild(originalSelection);
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  });
  const requestPaths = [];
  const extensions = ["css","exportjson","hca","html","jpg","js","json","plist","png","usm"];
  const latest = JSON.stringify({
    schema_version:1,dictionary_version:8,dictionary_schema_version:2,source_commit_sha:"a".repeat(40),
    files:extensions.map(extension => ({path:extension+"/assets_dict.json",size_bytes:Buffer.byteLength(emptyDictionaryText),
      sha256:createHash("sha256").update(emptyDictionaryText).digest("hex")})),
  });
  let corruptCandidate = false;
  globalThis.fetch = async url => {
    requestPaths.push(url);
    if (url.includes("/dictionaries/7/")) return new Response(null,{status:404});
    if (url.endsWith("/asset_dictionary_manifest.json")) return new Response(latest);
    if (url.endsWith("/assets_dict.json")) return new Response(corruptCandidate && url.endsWith("/css/assets_dict.json") ? emptyDictionaryText.replace("files", "Files") : emptyDictionaryText);
    return new Response(null,{status:404});
  };
  const dictionary = {
    generation_id:12,active_revision:3,commit_sha:"a".repeat(40),release_tag:null,
    validation_level:"digest_verified",dictionary_version:7,dictionary_schema_version:2,
    manifest_sha256:"b".repeat(64),
    files:Object.fromEntries(["exportjson","hca","jpg","plist","png","usm"].map(extension =>
      [extension,{sha256:"c".repeat(64),size_bytes:2}])),
  };
  const build = {manifestHash:"d".repeat(64),dictionary};
  let state = {active:build};
  globalThis.reorsgClientBuildState = async () => state;
  selectClientBuild(build);
  const unavailable = await repairSavedDictionaryRelease();
  assert.equal(unavailable.ok,false);
  assert.equal(unavailable.kind,"fixed_dictionary_unavailable");
  assert.equal(unavailable.candidateVersion,8);
  assert.equal(unavailable.candidateDiagnostic,"candidate_files_verified");
  assert.ok(requestPaths.slice(0,2).every(path => path.endsWith("/dictionaries/7/asset_dictionary_manifest.json")));
  assert.equal(requestPaths.filter(path => path.endsWith("/assets_dict.json")).length,10);
  corruptCandidate = true;
  const corrupt = await repairSavedDictionaryRelease();
  assert.equal(corrupt.ok,false);
  assert.equal(corrupt.candidateDiagnostic,"hash_mismatch");
  assert.equal(corrupt.candidatePath,"dictionaries/8/css/assets_dict.json");
  const requests = requestPaths.length;
  state = {active:build, preparing:{}};
  await assert.rejects(repairSavedDictionaryRelease(),{reason:"dictionary_generation_changed"});
  state = {active:{...build,dictionary:{...dictionary,generation_id:13}}};
  await assert.rejects(repairSavedDictionaryRelease(),{reason:"dictionary_generation_changed"});
  assert.equal(requestPaths.length,requests);
});

test("missing dictionary, invalid dictionary and missing asset report distinct locations",async()=>{
  const assets=new SceneAssets();
  assets.readFile=async()=>{throw Object.assign(new Error("missing"),{name:"NotFoundError"});};
  assert.equal(await assets.importDictionary("png"),null);
  await assert.rejects(assets.paths("png"), /OPFS.*assets\/dict\/active\.json/);
  assert.equal((await assets.paths("png",true)).size,0);
  const png = dictionaryText("images", "background.png");
  const documents = {png, jpg:emptyDictionaryText, hca:emptyDictionaryText, usm:emptyDictionaryText, plist:emptyDictionaryText, exportjson:emptyDictionaryText};
  const files = Object.fromEntries(Object.entries(documents).map(([key,text])=>[key,{
    size_bytes:Buffer.byteLength(text),sha256:createHash("sha256").update(text).digest("hex"),
  }]));
  const record = {generation_id:12, active_revision:3, commit_sha:"a".repeat(40), release_tag:"test",
    validation_level:"schema_only", files};
  let activeText = JSON.stringify(record);
  assets.readFile=async parts=>{
    if(parts.at(-1)==="active.json")return new Blob([activeText]);
    if(parts.includes("dict")){
      assert.deepEqual(parts.slice(0,4),["assets","dict","generations","12"]);
      return new Blob([documents[parts[4]]]);
    }
    throw Object.assign(new Error("missing"),{name:"NotFoundError"});
  };
  activeText = '{"generation_id":99,' + activeText.slice(1);
  await assert.rejects(assets.paths("png"), /Invalid dictionary generation JSON/);
  await assert.rejects(assets.importDictionary("png"), /Invalid dictionary generation JSON/);
  activeText = JSON.stringify(record);
  documents.exportjson=emptyDictionaryText.replace("files", "Files");
  await assert.rejects(assets.paths("png"),/exportjson.*SHA-256 mismatch/);
  assert.equal(assets.dictionaries.size,0);
  assert.equal(assets.dictionaryGenerationId,null);
  documents.exportjson=emptyDictionaryText;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const idbDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {configurable: true, value: {
    open() {
      const open = {result: {close() {}, transaction() {
        const request = result => {
          const record = {result};
          queueMicrotask(() => record.onsuccess());
          return record;
        };
        const tx = {objectStore: () => ({
          get: key => request(key === "asset-writer-store-uninitialized" ? true : undefined),
          getAll: () => request([]),
        })};
        setImmediate(() => tx.oncomplete());
        return tx;
      }}};
      queueMicrotask(() => open.onsuccess());
      return open;
    },
  }});
  let releaseWriter;
  const writer = new Promise(resolve => { releaseWriter = resolve; });
  let operation;
  const storageDirectory = {
    async getDirectoryHandle(name) {
      if (name === "asset_ops" && !operation) {
        throw Object.assign(new Error("missing"), {name:"NotFoundError"});
      }
      return storageDirectory;
    },
    async *entries() {
      yield ["1", {kind:"directory", async getFileHandle() {
        return {async getFile(){return new Blob([JSON.stringify(operation)]);}};
      }}];
    },
  };
  Object.defineProperty(globalThis, "navigator", {configurable:true,value:{storage:{
    async getDirectory(){return storageDirectory;},
  },locks:{request(name, options, work){
    assert.equal(name, "asset-storage-io");
    assert.deepEqual(options, {mode:"shared"});
    return writer.then(work);
  }}}});
  try {
    const waiting = assets.file("./assets/images/background.png");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(assets.dictionaryGenerationId,null);
    releaseWriter();
    await assert.rejects(waiting,{supportCode:"ASSET_LOCAL_MISSING",assetPath:"./assets/images/background.png"});
    operation = {schema_version:2, operation_id:1, kind:"multi_path_import", phase:"restoring", entries:[
      {destination_path:"./assets/images/background.png",new_sha256:"a".repeat(64),new_size_bytes:2,
        previous_existed:false,backup_path:null,previous_sha256:null},
    ]};
    await assert.rejects(assets.file("./assets/images/background.png"), /recovery_required.*background\.png/);
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else delete globalThis.navigator;
    if (idbDescriptor) Object.defineProperty(globalThis, "indexedDB", idbDescriptor);
    else delete globalThis.indexedDB;
  }
  assert.equal(assets.dictionaryGenerationId,12);
  assets.invalidateDictionaries();
  assert.equal(assets.dictionaryGenerationId,null);
});

test("owned card details require a continuous one-second touch", async t => {
  const list = new EventTarget();
  const document = new EventTarget();
  list.ownerDocument = document;
  const card = () => ({isConnected:true, contains(target) { return target === this; }, closest() { return this; }});
  const first = card(), second = card();
  const identities = new Map([[first,{owned_instance_id:1,character_id:1001}], [second,{owned_instance_id:2,character_id:1001}]]);
  let hit = first, time = 0, sequence = 0, current = true;
  document.elementFromPoint = () => hit;
  const pending = new Map(), selected = [];
  const dispose = installUnitCardHold(list, identities, identity => selected.push(identity), () => current, {
    now:() => time,
    schedule(callback, delay) { const id = ++sequence; pending.set(id, {callback, due:time + delay}); return id; },
    unschedule:id => pending.delete(id),
  });
  function pointer(type, target = hit, pointerType = "touch") {
    const event = new Event(type);
    for (const [key, value] of Object.entries({target,pointerType,button:0,pointerId:1,timeStamp:time,clientX:10,clientY:10}))
      Object.defineProperty(event,key,{value});
    list.dispatchEvent(event);
  }
  function advance(ms) {
    time += ms;
    for (const [id, timer] of pending) {
      if (timer.due > time) continue;
      pending.delete(id);
      timer.callback();
    }
  }
  try {
    pointer("pointerdown"); advance(999); pointer("pointerup"); advance(1);
    assert.deepEqual(selected,[]);
    hit = second;
    pointer("pointerdown"); advance(999);
    assert.deepEqual(selected,[]);
    advance(1);
    assert.deepEqual(selected,[identities.get(second)]);
    advance(1); pointer("pointerup"); pointer("click",second,"mouse");
    for (const cancellation of ["scroll", "pointercancel", "lostpointercapture"]) {
      pointer("pointerdown"); advance(999); pointer(cancellation); advance(1); pointer("pointerup");
    }
    pointer("pointerdown"); advance(500); hit = first; pointer("pointermove");
    hit = second; advance(500); pointer("pointerup");
    pointer("pointerdown"); current = false; advance(1000); pointer("pointerup");
    assert.deepEqual(selected,[identities.get(second)]);
  } finally { dispose(); }

  const frame = {ref:"ui.image.card_frame", matrix:[1,0,0,1,-500,170],
    geometry:{width:180,height:180}, clip:{x:-640,y:-260,width:1280,height:520}, image:{width:360,height:360}};
  const layout = (count, offset) => JSON.parse(core.render_geometry("characterListLayout", JSON.stringify([frame,count,offset]))).value;
  assert.deepEqual(layout(9999,0).cards.slice(0,7).map(([index,x,y]) => [index,x,y]),
    [[0,0,0],[1,180,0],[2,360,0],[3,540,0],[4,720,0],[5,900,0],[6,0,-180]]);
  assert.equal(layout(9999,1e9).cards.at(-1)[0],9998);
  assert.equal(layout(1,1e9).offset,0);

  const savedGlobal = new Map(["document","getComputedStyle"].map(name => [name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  t.after(() => { for (const [name, descriptor] of savedGlobal) {
    if (descriptor) Object.defineProperty(globalThis,name,descriptor); else delete globalThis[name];
  }});
  document.body = {};
  document.createElement = () => ({getContext:() => ({measureText:() => ({actualBoundingBoxLeft:5,actualBoundingBoxRight:5,
    actualBoundingBoxAscent:8,actualBoundingBoxDescent:2}),fillText(){}})});
  Object.defineProperty(globalThis,"document",{configurable:true,value:document});
  Object.defineProperty(globalThis,"getComputedStyle",{configurable:true,value:() => ({fontSize:"16px",color:"white"})});
  const sceneCanvas = new EventTarget();
  sceneCanvas.ownerDocument = document;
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
  let imageReads = 0, imageReleases = 0;
  const sharedPortrait = {width:128,height:128};
  const awakenedPortrait = {width:128,height:128};
  const controller = createCharacterListScene(view, {readCard:async (id, awakenings) => {
    assert.equal(id,1001);
    imageReads++; return {image:awakenings === 0 ? sharedPortrait : awakenedPortrait,release(){ imageReleases++; }};
  }, readNames:async () => ({ok:true,value:[]}),
    readFallback:async () => ({ok:true,value:null}), select:selection => sceneSelected.push(selection),
    showError:message => assert.fail(message), now:() => time,
    schedule(callback,delay) { const id = ++sequence; pending.set(id,{callback,due:time+delay}); return id; },
    unschedule:id => pending.delete(id)});
  const rows = Array.from({length:30},(_,index) => ({owned_instance_id:index+1,character_id:1001,limit_break:index % 2,
    card_marks:{leader:index === 1}}));
  controller.setRecords(rows);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(imageReads,2);
  const portraits = sceneNodes.filter(node => node.ref.endsWith("-portrait"));
  assert.equal(portraits.length,layout(rows.length,0).cards.length);
  assert.ok(portraits.every(node => node.image === (Number(node.ref.split("-")[2]) % 2 ? sharedPortrait : awakenedPortrait)));
  assert.equal(sceneNodes.filter(node => node.ref === "owned-card-2-leader").length,1);
  assert.deepEqual(sceneNodes.find(node => node.ref === "owned-card-2-leader").matrix,[1,0,0,1,-334,219]);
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
  const button = navButton();
  const runtime = new SceneRuntime(core, {assets:fixtureAssets,
    checkEntry:() => ({ok:true}), setLoading() {},
    isDistributionCurrent:ticket => ticket.generation === generation,
    isCurrent:ticket => ticket.generation === generation && (ticket.name === "user/home" || entryAllowed),
    prepare:() => ({ok:true,value:{ready:new Set()}}), dispose() {}, commit:() => ({ok:true}),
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
  runtime.gameAssets = {questRoutes:() => ({ok:true,value:{start:1}})};
  assert.equal((await runtime.transition("quest/quest_select","version",1)).ok,true);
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

test("the initial title commits before its deadline and rejects late draws", t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "performance");
  t.after(() => Object.defineProperty(globalThis, "performance", saved));
  let now = 2500;
  Object.defineProperty(globalThis, "performance", {configurable:true, value:{now:() => now}});
  for (const elapsed of [4999, 5000, 5001]) {
    const controller = new AbortController();
    const title = titlePreparation(controller, () => {});
    title.start();
    now += elapsed;
    assert.equal(title.stage.beforeDrawDeadline(), elapsed < 5000);
    if (elapsed < 5000) {
      title.stage().value.publish();
      now += 10000;
      assert.equal(title.check(), undefined);
    } else assert.equal(title.check().startupCode, "TITLE_PREPARE_TIMEOUT");
    assert.equal(controller.signal.aborted, elapsed >= 5000);
    title.stop();
  }
});

test("startup recovery stays available when storage initialization is unavailable",async()=>{
  const names=["window","document","navigator","location"];
  const previous=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const elements=new Map();let reloads=0;
  const element=id=>{
    if(!elements.has(id))elements.set(id,{hidden:true,disabled:false,textContent:"",handlers:{},
      addEventListener(name,fn){this.handlers[name]=fn;},removeAttribute(name){delete this[name];}});
    return elements.get(id);
  };
  const lockForm = element("#auto-sale-lock-settings");
  lockForm.querySelector = selector => element(`#auto-sale-lock-settings ${selector}`);
  const loadingForm = element("#loading-sprite-settings");
  loadingForm.querySelector = selector => element(`#loading-sprite-settings ${selector}`);
  const storyForm = element("#offline-story-settings");
  storyForm.querySelector = selector => element(`#offline-story-settings ${selector}`);
  storyForm.reset = () => { storyForm.querySelector("input").checked = false; };
  storyForm.querySelector("input").parentElement = element("#offline-story-settings label");
  element("#asset-settings").querySelector = selector => element(selector);
  element("#scene-asset-import").querySelector = selector => element(selector);
  element("#local-operation-session").querySelector = selector => element(`#local-operation-session ${selector}`);
  try {
    for(const [name,value] of Object.entries({window:{isSecureContext:false,addEventListener(){}},navigator:{},
      document:{querySelector:element,addEventListener(){},removeEventListener(){}},location:{reload(){reloads++;}}}))
      Object.defineProperty(globalThis,name,{value,configurable:true});
    await import("../web/app.js");await new Promise(resolve=>setImmediate(resolve));
    assert.equal(element("#recovery").hidden,false);
    assert.match(element("#message").textContent,/HTTPS/);
    assert.equal(element("#redownload").disabled,true);
    const settings = element("#asset-settings");
    settings.showModal = () => { settings.open = true; };
    element("#recovery-open-settings").handlers.click();
    assert.equal(settings.open,true);
    assert.equal(lockForm.hidden,true);
    assert.equal(storyForm.hidden,true);
    assert.equal(element("#settings-distribution-repair").disabled,true);
    const credits = element("#credits");
    credits.showModal = () => { credits.open = true; };
    element("#settings-credits").handlers.click();
    assert.equal(credits.open,true);
    await new Promise(resolve=>setImmediate(resolve));
    element("#reload").handlers.click();assert.equal(reloads,1);
  } finally {
    for(const [name,descriptor] of previous){
      if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];
    }
  }
});
